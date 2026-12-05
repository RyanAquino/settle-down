import { uuid } from 'expo';
import { Directory, File, Paths } from 'expo-file-system';
import { z } from 'zod';
import { nextMorningDate } from '@/utils/receipt-morning';
import {
  adjustmentSchema,
  allocationSchema,
  applyAllocation,
  groupSchema,
  groupUserSchema,
  itemAssignmentSchema,
  needsReview,
  receiptSchema,
} from '@/utils/receipt';
import { queueScanDelete } from '@/utils/scan-deletes';
import { readSnapshot, writeSnapshot } from '@/utils/snapshot';

const editorSchema = z.object({
  costs: z.record(z.string(), z.string()),
  tax: z.string(),
  date: z.iso.datetime(),
  group: groupSchema.nullable(),
  members: z.array(groupUserSchema),
  payer: z.string(),
  assignments: z.record(z.string(), itemAssignmentSchema),
  // The deductions as a person corrected them, and the recalculation of the
  // receipt with exactly those deductions (absent while it is pending).
  adjustments: z.array(adjustmentSchema).optional(),
  allocation: allocationSchema.optional(),
});
export type ReceiptEdits = z.output<typeof editorSchema>;

// The background scan of the draft's photo. A ready or needs_review result is
// saved as the draft's receipt instead, so it never appears as a status here.
// A retake or a retry is a new scan with a new ID.
// `uploading` and `rejected` are the phone's own, for a photo the backend has no scan of:
// one it has not accepted yet, and one it answered with a 413, so no upload of that photo
// gets through. Only another photo, under a new scan, moves a rejected draft on.
// Bundles from before background scans read no `scan` at all, so after a rollback to
// one a draft opens there whatever its status.
const scanSchema = z.object({
  id: z.uuid(),
  // When the receipt was first photographed, in the phone's own UTC offset. A retake
  // keeps it. The backend names it in pushes and dates a receipt with no printed date by it.
  capturedAt: z.iso.datetime({ offset: true }),
  status: z.enum(['uploading', 'queued', 'processing', 'unreadable', 'failed', 'rejected']),
});
export type DraftScan = z.output<typeof scanSchema>;

const storedDraft = z.object({
  createdAt: z.number(),
  morningDate: z.iso.date().optional(),
  // A retake is saved under a new name, so screens never show the cached old photo.
  // Bundles from before background scans accept only `photo.<ext>`, so after a
  // rollback to one they skip retaken drafts, without deleting them, until the app rolls forward.
  photoName: z.string().regex(/^photo(?:-[0-9a-f-]{36})?\.[a-z0-9]{1,10}$/),
  receipt: receiptSchema.nullable(),
  edits: editorSchema.nullable(),
  // Absent from drafts saved before background scans; they get one on their first sync.
  scan: scanSchema.optional(),
});
export type ReceiptDraft = z.output<typeof storedDraft> & { id: string };

const pad = (value: number) => String(value).padStart(2, '0');

// ISO 8601 in the phone's local time with its UTC offset, e.g. 2026-11-28T14:03:12+09:00.
export function localTimestamp(ms: number) {
  const date = new Date(ms);
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const zone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${zone}`
  );
}

export function newDraftScan(capturedAt: string): DraftScan {
  return { id: uuid.v4(), capturedAt, status: 'uploading' };
}

function photoExtension(source: File) {
  const extension = source.extension.toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '.jpg';
}

const activeImports = new Set<string>();
const root = () => new Directory(Paths.document, 'receipt-inbox');
const directory = (id: string) => new Directory(root(), z.uuid().parse(id));
export const draftPhotoUri = (draft: ReceiptDraft) =>
  new File(directory(draft.id), draft.photoName).uri;

const listeners = new Set<() => void>();

export function subscribeToInbox(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function inboxChanged() {
  for (const listener of listeners) listener();
}

// A draft's snapshots in its directory: the newest, and the complete one before it.
const snapshot = { current: 'draft.json', previous: 'previous.json', next: 'next.json' };

// Verification builds pass `scan: false` to keep a simulated offline photo in the
// inbox until it is opened; every other photo starts its background scan at once.
export async function createPhotoDraft(
  uri: string,
  { scan = true }: { scan?: boolean } = {},
): Promise<ReceiptDraft> {
  const id = uuid.v4();
  const dir = new Directory(root(), 'import-' + id);
  dir.create({ intermediates: true });
  activeImports.add(id);
  try {
    const source = new File(uri);
    const photoName = 'photo' + photoExtension(source);
    const createdAt = Date.now();
    const draft: ReceiptDraft = {
      id,
      photoName,
      createdAt,
      morningDate: nextMorningDate(createdAt),
      receipt: null,
      edits: null,
      ...(scan && { scan: newDraftScan(localTimestamp(createdAt)) }),
    };
    await source.copy(new File(dir, photoName));
    writeSnapshot(dir, snapshot, draft);
    dir.rename(id);
    inboxChanged();
    return draft;
  } catch (error) {
    if (dir.exists) dir.delete();
    throw error;
  } finally {
    activeImports.delete(id);
  }
}

export function readDraft(id: string): ReceiptDraft | null {
  if (!z.uuid().safeParse(id).success) return null;
  // The preceding committed edit, if the newest snapshot is missing or unreadable.
  const stored = readSnapshot(directory(id), snapshot, (value) => storedDraft.parse(value));
  return stored && { ...stored, id };
}

function readInboxEntry(dir: Directory) {
  const staged = /^(import|removed)-(.+)$/.exec(dir.name);
  if (!staged) return readDraft(dir.name);
  const [, operation, id] = staged;
  if (!z.uuid().safeParse(id).success || activeImports.has(id)) return null;

  // A stopped app can leave a photo behind either side of the final rename.
  // draft.json is committed only after the asynchronous copy has completed.
  try {
    if (operation === 'import' && new File(dir, snapshot.current).exists && !directory(id).exists) {
      dir.rename(id);
      return readDraft(id);
    }
    dir.delete();
  } catch {
    // A later visit retries cleanup without blocking access to other receipts.
  }
  return null;
}

export function listDrafts() {
  const inbox = root();
  if (!inbox.exists) return [];
  return inbox
    .list()
    .filter((entry) => entry instanceof Directory)
    .map(readInboxEntry)
    .filter((draft) => draft !== null)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function saveDraft(draft: ReceiptDraft) {
  // Never recreate a discarded or submitted draft from a late callback.
  writeSnapshot(directory(draft.id), snapshot, draft);
  inboxChanged();
}

// Puts a retaken photo in the same draft under its new scan. Returns null, and
// keeps nothing, if the draft was discarded or submitted meanwhile.
export async function replaceDraftPhoto(
  id: string,
  uri: string,
  scan: DraftScan,
): Promise<ReceiptDraft | null> {
  if (!readDraft(id)) return null;
  const dir = directory(id);
  const photoName = `photo-${scan.id}${photoExtension(new File(uri))}`;
  const photo = new File(dir, photoName);
  await new File(uri).copy(photo);
  const draft = readDraft(id);
  if (!draft) {
    if (photo.exists) photo.delete();
    return null;
  }
  const next: ReceiptDraft = { ...draft, photoName, scan, receipt: null, edits: null };
  writeSnapshot(dir, snapshot, next);
  // The snapshot before this one names the photo deleted below. Replace it too, so
  // neither this bundle nor an older one after a rollback (which rejects the new
  // name and skips the draft) can open the draft without its photo.
  writeSnapshot(dir, snapshot, next);
  inboxChanged();
  const previous = new File(dir, draft.photoName);
  try {
    if (draft.photoName !== photoName && previous.exists) previous.delete();
  } catch {
    // The old photo is only wasted space now; it goes with the draft.
  }
  return next;
}

export function removeDraft(id: string) {
  const dir = directory(id);
  if (!dir.exists) return;
  const scanId = readDraft(id)?.scan?.id;
  // Remove from the inbox before deleting the large photo and the snapshots.
  dir.rename('removed-' + id);
  if (scanId) {
    try {
      // The server forgets the scan, and does not notify about it, once this reaches it.
      queueScanDelete(scanId);
    } catch (error) {
      console.warn('[receipt-inbox] Could not queue the scan delete', error);
    }
  }
  inboxChanged();
  // A listener that lists the inbox may already have finished the removal.
  if (dir.exists) dir.delete();
}

export type DraftStatus =
  'uploading' | 'reading' | 'ready' | 'needs_review' | 'unreadable' | 'failed' | 'rejected';

// Where a draft stands, as the inbox shows it.
export function draftStatus(draft: ReceiptDraft): DraftStatus {
  if (draft.receipt) {
    const { edits } = draft;
    // Deductions corrected but not recalculated yet still need the person.
    if (edits?.adjustments && !edits.allocation) return 'needs_review';
    const current = edits?.allocation
      ? applyAllocation(draft.receipt, edits.allocation)
      : draft.receipt;
    return needsReview(current) ? 'needs_review' : 'ready';
  }
  switch (draft.scan?.status) {
    case undefined:
    case 'uploading':
      return 'uploading';
    case 'queued':
    case 'processing':
      return 'reading';
    case 'unreadable':
      return 'unreadable';
    case 'failed':
      return 'failed';
    case 'rejected':
      return 'rejected';
  }
}
