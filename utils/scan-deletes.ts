import { File, Paths } from 'expo-file-system';
import { z } from 'zod';

// Scans the backend should forget: their result is saved, or their receipt was
// submitted, discarded or retaken. A delete that cannot reach the server waits
// here for the next sync. Unclaimed scans expire on the server after 7 days, so
// a list that keeps failing only holds the most recent ones.
const limit = 100;
const ids = z.array(z.uuid());
const file = () => new File(Paths.document, 'scan-deletes.json');

function read(): string[] {
  const current = file();
  if (!current.exists) return [];
  try {
    return ids.parse(JSON.parse(current.textSync()));
  } catch {
    return [];
  }
}

function write(list: string[]) {
  const next = new File(Paths.document, 'scan-deletes-next.json');
  next.writeSync(JSON.stringify(list));
  next.moveSync(file(), { overwrite: true });
}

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
