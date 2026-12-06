import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import { File, Paths, setupInboxFiles } from './support/inbox-files';

jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);

// Each launch loads the module afresh and finds the ID only on disk.
function launch(failWrites = false): typeof import('@/utils/installation') {
  let module: typeof import('@/utils/installation') | undefined;
  jest.isolateModules(() => {
    const files = jest.requireMock<typeof import('./support/inbox-files')>('expo-file-system');
    // The fresh file-system mock must use this test's directory, never the working directory.
    files.Paths.document = Paths.document;
    if (failWrites) {
      jest.spyOn(files.File.prototype, 'writeSync').mockImplementation(() => {
        throw new Error('Disk full');
      });
    }
    module = jest.requireActual<typeof import('@/utils/installation')>('@/utils/installation');
  });
  return module!;
}

setupInboxFiles();
beforeEach(() => jest.spyOn(uuid, 'v4').mockImplementation(randomUUID));
afterEach(() => jest.restoreAllMocks());

test('an installation keeps one ID across launches', () => {
  const first = launch().installationId();
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(launch().installationId()).toBe(first);
  expect(new File(Paths.document, 'installation-id').textSync()).toBe(first);
  expect(uuid.v4).toHaveBeenCalledTimes(1);
});

test('an unreadable ID is replaced once', () => {
  new File(Paths.document, 'installation-id').writeSync('../not-a-uuid');
  const { installationId } = launch();
  const replaced = installationId();
  expect(replaced).toMatch(/^[0-9a-f-]{36}$/);
  expect(installationId()).toBe(replaced);
  expect(launch().installationId()).toBe(replaced);
});

test('an ID that cannot be saved still names this launch', () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const { installationId } = launch(true);
  const id = installationId();
  expect(installationId()).toBe(id);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(new File(Paths.document, 'installation-id').exists).toBe(false);
});
