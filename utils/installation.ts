import { uuid } from 'expo';
import { File, Paths } from 'expo-file-system';
import { z } from 'zod';

let cached: string | undefined;

// A random ID made once per installation. The backend files this phone's scans
// and push token under it, so it must survive restarts; a device-backup restore
// carries it to the new phone along with the inbox.
export function installationId() {
  if (cached) return cached;
  const file = new File(Paths.document, 'installation-id');
  try {
    if (file.exists) {
      const stored = z.uuid().safeParse(file.textSync().trim());
      if (stored.success) return (cached = stored.data);
    }
  } catch {
    // An unreadable ID is replaced below. Scans under the old one expire on the server.
  }
  const id = uuid.v4();
  cached = id;
  try {
    const next = new File(Paths.document, 'installation-id-next');
    next.writeSync(id);
    next.moveSync(file, { overwrite: true });
  } catch (error) {
    // Keep using the new ID for this launch. The next launch makes another one and
    // re-uploads any photo the server no longer knows under it.
    console.warn('[installation] Could not save the installation ID', error);
  }
  return id;
}
