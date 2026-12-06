import { Paths } from 'expo-file-system';
import { z } from 'zod';
import { readSnapshot, writeSnapshot } from '@/utils/snapshot';

// Scans the backend should forget: their result is saved, or their receipt was
// submitted, discarded or retaken. A delete that cannot reach the server waits
// here for the next sync. Unclaimed scans expire on the server after 7 days, so
// a list that keeps failing only holds the most recent ones.
const limit = 100;
const ids = z.array(z.uuid());
const files = {
  current: 'scan-deletes.json',
  previous: 'scan-deletes-previous.json',
  next: 'scan-deletes-next.json',
};

const read = () => readSnapshot(Paths.document, files, (stored) => ids.parse(stored)) ?? [];
const write = (list: string[]) => writeSnapshot(Paths.document, files, list);

export function queueScanDelete(id: string) {
  const list = read().filter((queued) => queued !== id);
  write([...list, z.uuid().parse(id)].slice(-limit));
}

export function pendingScanDeletes() {
  return read();
}

export function settleScanDelete(id: string) {
  const list = read();
  if (list.includes(id)) write(list.filter((queued) => queued !== id));
}
