import { File, type Directory } from 'expo-file-system';

// A small JSON file that is replaced whole, and must outlive an app stopped while
// it is being replaced.
//
// Neither way of replacing a file in place is safe here. Writing over it can leave a
// truncated copy, and a move over it is two steps in expo-file-system on iOS and on
// Android: the old file is deleted, then the new one is moved in, with nothing under
// the name in between. So the last complete version is moved aside as `previous`
// before the new one takes its place, and a read falls back to it. Stopped at any
// point, the app finds the version from before the write or the one after it.
export type SnapshotNames = { current: string; previous: string; next: string };

export function writeSnapshot(directory: Directory, names: SnapshotNames, value: unknown) {
  const next = new File(directory, names.next);
  next.writeSync(JSON.stringify(value));
  const current = new File(directory, names.current);
  if (current.exists) current.moveSync(new File(directory, names.previous), { overwrite: true });
  next.rename(names.current);
}

// The newest version that `parse` accepts, or null when there is none.
export function readSnapshot<T>(
  directory: Directory,
  names: SnapshotNames,
  parse: (stored: unknown) => T,
): T | null {
  for (const name of [names.current, names.previous]) {
    const file = new File(directory, name);
    if (file.exists) {
      try {
        return parse(JSON.parse(file.textSync()));
      } catch {
        // An unreadable newest version falls back to the complete one before it.
      }
    }
  }
  return null;
}
