import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { resolveHistoryStoragePath } from './history-storage-path.js';

describe('history storage paths', () => {
  const deployment = join(tmpdir(), 'qq-history-layout');
  const moduleUrl = (runtime: string) =>
    pathToFileURL(
      join(
        deployment,
        runtime,
        'modules/history/storage/history-storage-path.js',
      ),
    ).href;

  it.each(['src', 'dist', 'qq-bot'])(
    'stores the default archive beside the %s runtime directory',
    (runtime) => {
      expect(
        resolveHistoryStoragePath('qq-bot-data/history', moduleUrl(runtime)),
      ).toBe(join(deployment, 'qq-bot-data/history'));
    },
  );

  it('anchors a relative override to the runtime parent rather than the working directory', () => {
    const expected = join(deployment, 'persistent/conversations');
    expect(
      resolveHistoryStoragePath(
        'persistent/conversations',
        moduleUrl('qq-bot'),
      ),
    ).toBe(expected);
    expect(
      resolveHistoryStoragePath(
        'persistent/conversations',
        moduleUrl('qq-bot'),
      ),
    ).not.toBe(resolve('persistent/conversations'));
  });

  it('keeps an explicitly configured absolute storage location', () => {
    const storage = join(tmpdir(), 'existing-qq-history');
    expect(resolveHistoryStoragePath(storage, moduleUrl('qq-bot'))).toBe(
      storage,
    );
  });
});
