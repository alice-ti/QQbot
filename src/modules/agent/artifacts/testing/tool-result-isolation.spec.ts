import { jest } from '@jest/globals';
import { promises as fs } from 'node:fs';
import { ConfigService } from '@nestjs/config';
import { resolveHistoryStoragePath } from '../../../history/storage/history-storage-path.js';
import { ToolResultStoreService } from '../tool-result-store.service.js';
import { artifactFixture } from './tool-result.fixture.js';
import type { ArtifactFixture } from './tool-result.fixture.js';

describe('ToolResultStoreService privacy and cancellation', () => {
  let fixture: ArtifactFixture;
  beforeEach(async () => {
    fixture = await artifactFixture();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await fixture.cleanup();
  });

  it('does not distinguish another session, missing ids, or expired ids', async () => {
    const retained = await fixture.store.retain(
      'reader',
      { content: 'secret evidence'.repeat(20) },
      fixture.context,
    );
    const id = JSON.parse(retained.content).result_id;
    expect(await fixture.store.read('different-session', id)).toBeUndefined();
    expect(
      await fixture.store.read(
        fixture.context.sessionKey,
        '00000000-0000-4000-8000-000000000000',
      ),
    ).toBeUndefined();
    expect(
      await fixture.store.read(fixture.context.sessionKey, '../'.repeat(12)),
    ).toBeUndefined();
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
    expect(
      await fixture.store.read(fixture.context.sessionKey, id),
    ).toBeUndefined();
    expect(await fixture.names()).toEqual([]);
  });

  it('rolls back a completed atomic rename when cancellation arrives before publication', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Stopped', 'AbortError');
    const rename = fs.rename;
    jest.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      await rename(source, destination);
      controller.abort(reason);
    });
    await expect(
      fixture.store.retain(
        'reader',
        { content: 'complete evidence'.repeat(20) },
        { ...fixture.context, signal: controller.signal },
      ),
    ).rejects.toBe(reason);
    expect(await fixture.names()).toEqual([]);
  });

  it('does not write after initial cancellation and preserves the reason for cancelled reads', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Timed out', 'TimeoutError');
    controller.abort(reason);
    await expect(
      fixture.store.retain(
        'reader',
        { content: 'secret'.repeat(20) },
        { ...fixture.context, signal: controller.signal },
      ),
    ).rejects.toBe(reason);
    await expect(
      fixture.store.read(
        fixture.context.sessionKey,
        '00000000-0000-4000-8000-000000000000',
        {},
        controller.signal,
      ),
    ).rejects.toBe(reason);
    expect(await fixture.names()).toEqual([]);
  });

  it.each([
    'uploads/private',
    'qq-bot-data/history',
    'qq-bot-data/group-history',
    'qq-bot-data/memory',
    'qq-bot-data',
  ])('rejects overlap with protected storage: %s', (directory) => {
    expect(
      () =>
        new ToolResultStoreService(
          new ConfigService({
            toolResults: { storageDir: resolveHistoryStoragePath(directory) },
          }),
        ),
    ).toThrow('must not overlap');
  });

  it.each([
    { ttlMs: 0 },
    { maxArtifacts: 0 },
    { maxReadCharacters: 8001 },
    { maxResultBytes: -1 },
    { previewCharacters: 0 },
  ])('rejects invalid limits %j', (settings) => {
    expect(
      () =>
        new ToolResultStoreService(
          new ConfigService({
            toolResults: { storageDir: fixture.directory, ...settings },
          }),
        ),
    ).toThrow();
  });
});
