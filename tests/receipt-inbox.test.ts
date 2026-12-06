import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  createPhotoDraft,
  draftPhotoUri,
  draftStatus,
  listDrafts,
  localTimestamp,
  newDraftScan,
  readDraft,
  removeDraft,
  replaceDraftPhoto,
  saveDraft,
  subscribeToInbox,
  type ReceiptDraft,
} from '@/utils/receipt-inbox';
import type { ReceiptAllocation } from '@/utils/receipt';
import { pendingScanDeletes, queueScanDelete, settleScanDelete } from '@/utils/scan-deletes';
import { Directory, File, Paths, disk, samplePhoto, setupInboxFiles } from './support/inbox-files';

jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
setupInboxFiles();
beforeEach(() => jest.spyOn(uuid, 'v4').mockImplementation(randomUUID));
afterEach(() => jest.restoreAllMocks());

test('each capture owns a durable photo and removing one leaves the other draft and its source alone', async () => {
  const source = samplePhoto();
  const first = await createPhotoDraft(source.uri);
  const second = await createPhotoDraft(source.uri);
  expect(listDrafts().map((draft) => draft.id)).toEqual(
    expect.arrayContaining([first.id, second.id]),
  );
  removeDraft(first.id);
  expect(source.exists).toBe(true);
  source.delete();
  expect(new File(draftPhotoUri(second)).textSync()).toBe('receipt photo');
  expect(new File(draftPhotoUri(first)).exists).toBe(false);
  expect(listDrafts()).toEqual([second]);
  expect(() => saveDraft(first)).toThrow();
});

test('an interrupted snapshot replacement reopens the last complete draft', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  saveDraft({
    ...draft,
    edits: {
      costs: {},
      tax: '10',
      date: new Date().toISOString(),
      group: null,
      members: [],
      payer: '',
      assignments: {},
    },
  });
  const file = new File(Paths.document, 'receipt-inbox', draft.id, 'draft.json');
  file.rename('unfinished.json');
  expect(readDraft(draft.id)).toEqual(draft);
  expect(readDraft('../outside')).toBeNull();
});

test('failed imports leave no visible draft', async () => {
  await expect(createPhotoDraft(new File(Paths.document, 'missing.jpg').uri)).rejects.toThrow();
  expect(listDrafts()).toEqual([]);
});

test('revisiting the inbox finishes an interrupted discard and removes unfinished photo copies', async () => {
  const inbox = new Directory(Paths.document, 'receipt-inbox');
  const draft = await createPhotoDraft(samplePhoto().uri);
  const discarded = new Directory(inbox, draft.id);
  discarded.rename('removed-' + draft.id);
  const interrupted = new Directory(inbox, 'import-' + randomUUID());
  interrupted.create();
  new File(interrupted, 'photo.jpg').writeSync('partial photo');
  const unrelated = new Directory(inbox, 'import-other');
  unrelated.create();

  expect(listDrafts()).toEqual([]);
  expect(discarded.exists).toBe(false);
  expect(interrupted.exists).toBe(false);
  expect(unrelated.exists).toBe(true);
});

test('a staged receipt with a committed snapshot is recovered after restart', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  new Directory(Paths.document, 'receipt-inbox', draft.id).rename('import-' + draft.id);
  expect(listDrafts()).toEqual([draft]);
  expect(new File(draftPhotoUri(draft)).textSync()).toBe('receipt photo');
  expect(listDrafts()).toEqual([draft]);
});

test('opening the inbox during an active import leaves its photo copy alone', async () => {
  const pending = createPhotoDraft(samplePhoto().uri);
  expect(listDrafts()).toEqual([]);
  const draft = await pending;
  expect(listDrafts()).toEqual([draft]);
});

const scannedReceipt = {
  receipt_items: [],
  en_shop_name: 'Market',
  jp_shop_name: '',
  tax_percentage: 0,
  total_amount: 0,
  receipt_date: new Date('2026-11-16T00:00:00Z'),
};

test('a new photo starts its scan with the capture time in the phone’s own offset', async () => {
  jest.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-540);
  const draft = await createPhotoDraft(samplePhoto().uri);
  expect(draft.scan?.id).toMatch(/^[0-9a-f-]{36}$/);
  expect(draft.scan?.capturedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+09:00$/);
  expect(draft.scan?.status).toBe('uploading');
  expect(readDraft(draft.id)).toEqual(draft);
  const held = await createPhotoDraft(samplePhoto().uri, { scan: false });
  expect(readDraft(held.id)?.scan).toBeUndefined();
});

test.each([
  [-540, '2026-11-28T23:05:09+09:00'],
  [0, '2026-11-28T14:05:09+00:00'],
  [345, '2026-11-28T08:20:09-05:45'],
])('local timestamps keep the UTC offset %i', (offset, expected) => {
  jest.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(offset);
  const utc = Date.UTC(2026, 10, 28, 14, 5, 9);
  // Read the local fields the way the device would at that offset.
  const shifted = new Date(utc - offset * 60_000);
  for (const field of ['FullYear', 'Month', 'Date', 'Hours', 'Minutes', 'Seconds'] as const) {
    jest.spyOn(Date.prototype, `get${field}`).mockImplementation(() => shifted[`getUTC${field}`]());
  }
  expect(localTimestamp(utc)).toBe(expected);
});

test('drafts saved before background scans still open', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const { scan, ...legacy } = draft;
  expect(scan).toBeDefined();
  new File(Paths.document, 'receipt-inbox', draft.id, 'draft.json').writeSync(
    JSON.stringify({ ...legacy, receipt: { ...scannedReceipt, receipt_date: '2026-11-16' } }),
  );
  const reopened = readDraft(draft.id);
  expect(reopened?.scan).toBeUndefined();
  expect(reopened?.photoName).toBe('photo.jpg');
  expect(reopened && draftStatus(reopened)).toBe('ready');
});

test('a retake replaces the photo and scan of the same draft and clears its old result', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const retaken = new File(Paths.document, 'retake.png');
  retaken.writeSync('second photo');
  const scan = newDraftScan('2026-11-28T14:05:09+09:00');

  const next = await replaceDraftPhoto(draft.id, retaken.uri, scan);

  expect(next).toEqual({ ...draft, photoName: `photo-${scan.id}.png`, scan });
  expect(readDraft(draft.id)).toEqual(next);
  expect(new File(draftPhotoUri(next!)).textSync()).toBe('second photo');
  expect(new File(draftPhotoUri(draft)).exists).toBe(false);
  expect(listDrafts()).toEqual([next]);
});

// Bundles from before background scans name the photo only `photo.<ext>`. A rollback
// republishes one, and it must never list a draft whose photo is gone.
const legacyPhotoName = /^photo\.[a-z0-9]{1,10}$/;

test('a retaken draft stays hidden from an older bundle after a rollback, never shown without its photo', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const dir = new Directory(Paths.document, 'receipt-inbox', draft.id);
  const snapshots = () =>
    ['draft.json', 'previous.json']
      .map((name) => new File(dir, name))
      .filter((file) => file.exists)
      .map((file) => JSON.parse(file.textSync()) as ReceiptDraft);
  saveDraft({ ...draft, scan: { ...draft.scan!, status: 'unreadable' } });
  // An older bundle still reads every snapshot of a draft that was never retaken.
  expect(snapshots().map(({ photoName }) => legacyPhotoName.test(photoName))).toEqual([true, true]);

  const next = await replaceDraftPhoto(
    draft.id,
    samplePhoto().uri,
    newDraftScan(localTimestamp(0)),
  );
  const retaken = snapshots();
  expect(retaken).toHaveLength(2);
  for (const snapshot of retaken) {
    expect(snapshot.photoName).toBe(next?.photoName);
    expect(new File(dir, snapshot.photoName).exists).toBe(true);
    // The older bundle rejects the new name, so it skips the draft until the app rolls forward.
    expect(legacyPhotoName.test(snapshot.photoName)).toBe(false);
  }
  expect(readDraft(draft.id)).toEqual(next);
});

// The same older bundle knows no `scan`: it reads the rest of a draft whatever its scan says.
const legacyPhotoDraft = z.object({
  createdAt: z.number(),
  morningDate: z.iso.date().optional(),
  photoName: z.string().regex(legacyPhotoName),
  receipt: z.null(),
  edits: z.null(),
});

test('a draft whose photo the backend rejected still opens in an older bundle after a rollback', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const dir = new Directory(Paths.document, 'receipt-inbox', draft.id);
  const rejected = { ...draft, scan: { ...draft.scan!, status: 'rejected' as const } };
  saveDraft(rejected);
  expect(readDraft(draft.id)).toEqual(rejected);

  // The newest snapshot carries the status only this bundle knows.
  const stored: unknown = JSON.parse(new File(dir, 'draft.json').textSync());
  expect(stored).toMatchObject({ scan: { status: 'rejected' } });
  // The older bundle reads it as the photo it is, there to be scanned its own way.
  const { id, scan, ...photoOnly } = rejected;
  expect(legacyPhotoDraft.parse(stored)).toEqual(photoOnly);
  expect(new File(dir, photoOnly.photoName).textSync()).toBe('receipt photo');
});

test('a retake never brings back a draft removed while its photo was copying', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const scan = newDraftScan('2026-11-28T14:05:09+09:00');
  const copying = replaceDraftPhoto(draft.id, samplePhoto().uri, scan);
  removeDraft(draft.id);
  // The copy either fails with its folder gone or lands in the removed folder.
  expect(await copying.catch(() => null)).toBeNull();
  expect(await replaceDraftPhoto(draft.id, samplePhoto().uri, scan)).toBeNull();
  expect(listDrafts()).toEqual([]);
  expect(new Directory(Paths.document, 'receipt-inbox', draft.id).exists).toBe(false);
});

test('removing a draft asks the server to forget its scan', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const held = await createPhotoDraft(samplePhoto().uri, { scan: false });
  removeDraft(held.id);
  expect(pendingScanDeletes()).toEqual([]);
  removeDraft(draft.id);
  expect(pendingScanDeletes()).toEqual([draft.scan?.id]);
});

test('each draft reports where its scan stands', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const scan = draft.scan!;
  const edits = {
    costs: {},
    tax: '0',
    date: new Date().toISOString(),
    group: null,
    members: [],
    payer: '',
    assignments: {},
  };
  const review = { ...scannedReceipt, reconciliation: { status: 'needs_review', difference: 0 } };
  const allocation: ReceiptAllocation = {
    receipt_items: [],
    adjustments: [],
    reconciliation: { status: 'reconciled', difference: 0 },
    tax_percentage: 0,
    total_amount: 0,
  };
  const cases: [Partial<ReceiptDraft>, string][] = [
    [{ scan: undefined }, 'uploading'],
    [{ scan: { ...scan, status: 'uploading' } }, 'uploading'],
    [{ scan: { ...scan, status: 'queued' } }, 'reading'],
    [{ scan: { ...scan, status: 'processing' } }, 'reading'],
    [{ scan: { ...scan, status: 'unreadable' } }, 'unreadable'],
    [{ scan: { ...scan, status: 'failed' } }, 'failed'],
    [{ scan: { ...scan, status: 'rejected' } }, 'rejected'],
    [{ receipt: scannedReceipt }, 'ready'],
    [
      { receipt: { ...review, reconciliation: { status: 'needs_review', difference: 0 } } },
      'needs_review',
    ],
    [{ receipt: { ...review, reconciliation: { status: 'reconciled', difference: 0 } } }, 'ready'],
    [
      {
        receipt: { ...review, reconciliation: { status: 'needs_review', difference: 0 } },
        edits: { ...edits, adjustments: [], allocation },
      },
      'ready',
    ],
    [{ receipt: scannedReceipt, edits: { ...edits, adjustments: [] } }, 'needs_review'],
  ];
  for (const [change, status] of cases) {
    expect([change, draftStatus({ ...draft, ...change })]).toEqual([change, status]);
  }
});

test('pending scan deletes are kept once each, newest last, and survive a corrupt list', () => {
  const [first, second] = [randomUUID(), randomUUID()];
  queueScanDelete(first);
  queueScanDelete(second);
  queueScanDelete(first);
  expect(pendingScanDeletes()).toEqual([second, first]);
  settleScanDelete(second);
  settleScanDelete(randomUUID());
  expect(pendingScanDeletes()).toEqual([first]);
  for (let index = 0; index < 120; index++) queueScanDelete(randomUUID());
  expect(pendingScanDeletes()).toHaveLength(100);
  expect(pendingScanDeletes()).not.toContain(first);
  // An unreadable list falls back to the complete one before it.
  const [oldest, ...rest] = pendingScanDeletes();
  queueScanDelete(oldest);
  new File(Paths.document, 'scan-deletes.json').writeSync('not json');
  expect(pendingScanDeletes()).toEqual([oldest, ...rest]);
  new File(Paths.document, 'scan-deletes-previous.json').writeSync('["not-a-uuid"]');
  expect(pendingScanDeletes()).toEqual([]);
  expect(() => queueScanDelete('../outside')).toThrow();
});

// Stops the app before its n-th change to the disk, as a kill would, and says whether it did.
function stopAtChange(n: number, write: () => void) {
  let changes = 0;
  const stop = jest.spyOn(disk, 'beforeChange').mockImplementation(() => {
    if (++changes === n) throw new Error('The app was stopped');
  });
  try {
    write();
    return false;
  } catch {
    return true;
  } finally {
    stop.mockRestore();
  }
}

// Stops the app before each change to the disk that replacing `file` takes, one launch
// per change, and returns which of those stops left nothing under the file's own name.
// `change` makes up the next write: what the app reads before it, and the write itself.
// Every stop starts from what a completed write leaves on the disk, the last version
// and the one before it. A stop leaves other files than that, and a write that starts
// from them takes fewer changes, so stops made one after another never reach the last.
function stopAtEachChange<Stored>(
  file: File,
  read: () => Stored,
  change: () => { before: Stored; write: () => void },
) {
  const leftNothing: boolean[] = [];
  for (;;) {
    const { before, write } = change();
    if (!stopAtChange(leftNothing.length + 1, write)) return leftNothing;
    leftNothing.push(!file.exists);
    // The next launch finds what the app had before the write: never nothing.
    expect([leftNothing.length, read()]).toEqual([leftNothing.length, before]);
    // That launch makes the write again, and this time all of it.
    write();
  }
}
// Replacing a file that has a version before it takes four changes: the new version is
// written, the one before last is deleted, the last one is moved aside in its place and
// the new one is moved in. Before that last change no file has the name the app reads,
// and the last version is found under the name it was moved aside to.
const replacing = [false, false, false, true];

test('stopped at any point while the pending scan deletes are saved, the app keeps the list', () => {
  let list = [randomUUID(), randomUUID()];
  list.forEach(queueScanDelete);
  const file = new File(Paths.document, 'scan-deletes.json');
  const adding = stopAtEachChange(file, pendingScanDeletes, () => {
    const added = randomUUID();
    const before = list;
    list = [...before, added];
    return { before, write: () => queueScanDelete(added) };
  });
  expect(adding).toEqual(replacing);
  expect(pendingScanDeletes()).toEqual(list);

  // A delete that reached the server is taken off the same way.
  const settling = stopAtEachChange(file, pendingScanDeletes, () => {
    const before = list;
    const [settled, ...rest] = before;
    list = rest;
    return { before, write: () => settleScanDelete(settled) };
  });
  expect(settling).toEqual(replacing);
  expect(pendingScanDeletes()).toEqual(list);
});

test('stopped at any point while a draft is saved, the app reopens it as it was before or after', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const scanned = (status: 'queued' | 'failed'): ReceiptDraft => ({
    ...draft,
    scan: { ...draft.scan!, status },
  });
  let saved = scanned('queued');
  saveDraft(saved);
  const file = new File(Paths.document, 'receipt-inbox', draft.id, 'draft.json');
  const saving = stopAtEachChange(
    file,
    () => readDraft(draft.id),
    () => {
      const before = saved;
      saved = scanned(before.scan?.status === 'queued' ? 'failed' : 'queued');
      const next = saved;
      return { before, write: () => saveDraft(next) };
    },
  );
  expect(saving).toEqual(replacing);
  expect(readDraft(draft.id)).toEqual(saved);
});

test('removing a draft while the inbox listens and lists drafts still succeeds', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const seen: string[][] = [];
  const unsubscribe = subscribeToInbox(() => seen.push(listDrafts().map(({ id }) => id)));
  try {
    expect(() => removeDraft(draft.id)).not.toThrow();
  } finally {
    unsubscribe();
  }
  expect(seen).toEqual([[]]);
  expect(new Directory(Paths.document, 'receipt-inbox').list()).toEqual([]);
});
