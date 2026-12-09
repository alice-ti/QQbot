import { jest } from '@jest/globals';
import { promises as fs } from 'node:fs';
import { artifactFixture } from './tool-result.fixture.js';
import type { ArtifactFixture } from './tool-result.fixture.js';

describe('ToolResultStoreService session clearing', () => {
  let fixture: ArtifactFixture;
  beforeEach(async () => {
    fixture = await artifactFixture();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await fixture.cleanup();
  });

  it('clears only the current session artifacts', async () => {
    const own = JSON.parse(
      (
        await fixture.store.retain(
          'reader',
          { content: 'own evidence'.repeat(20) },
          fixture.context,
        )
      ).content,
    ).result_id;
    const other = JSON.parse(
      (
        await fixture.store.retain(
          'reader',
          { content: 'other evidence'.repeat(20) },
          { ...fixture.context, sessionKey: 'other-session' },
        )
      ).content,
    ).result_id;
    await fixture.store.clear(fixture.context.sessionKey);
    expect(
      await fixture.store.read(fixture.context.sessionKey, own),
    ).toBeUndefined();
    expect(await fixture.store.read('other-session', other)).toBeDefined();
    expect(await fixture.names()).toHaveLength(1);
  });

  it('invalidates in-flight and queued retains without reviving cleared records', async () => {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rename = fs.rename;
    jest.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      markStarted();
      await gate;
      await rename(source, destination);
    });
    const firstResult = { content: 'first evidence'.repeat(20) };
    const queuedResult = { content: 'queued evidence'.repeat(20) };
    const first = fixture.store.retain('reader', firstResult, fixture.context);
    await started;
    const queued = fixture.store.retain(
      'reader',
      queuedResult,
      fixture.context,
    );
    const clearing = fixture.store.clear(fixture.context.sessionKey);
    release();
    const [firstRetained, queuedRetained] = await Promise.all([
      first,
      queued,
      clearing,
    ]);
    expect(firstRetained).toBe(firstResult);
    expect(queuedRetained).toBe(queuedResult);
    expect(await fixture.names()).toEqual([]);

    const fresh = await fixture.store.retain(
      'reader',
      { content: 'new evidence'.repeat(20) },
      fixture.context,
    );
    const id = JSON.parse(fresh.content).result_id;
    expect(id).toBeDefined();
    expect(
      await fixture.store.read(fixture.context.sessionKey, id),
    ).toBeDefined();
  });
});
