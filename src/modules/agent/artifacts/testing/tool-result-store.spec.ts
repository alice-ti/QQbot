import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { ToolResultStoreService } from '../tool-result-store.service.js';
import { toolErrorResult } from '../../tools/tool-error-result.js';
import { artifactFixture } from './tool-result.fixture.js';
import type { ArtifactFixture } from './tool-result.fixture.js';

describe('ToolResultStoreService persistence and paging', () => {
  let fixture: ArtifactFixture;
  beforeEach(async () => {
    fixture = await artifactFixture();
  });
  afterEach(async () => {
    await fixture.cleanup();
  });

  it('saves full evidence unchanged and can reload it after a service restart', async () => {
    const content = '😀中 "\\\n'.repeat(80) + 'needle: the final source';
    const result = { content };
    const retained = await fixture.store.retain(
      'web_search',
      result,
      fixture.context,
    );
    const preview = JSON.parse(retained.content);
    expect(preview).toMatchObject({
      truncated: true,
      read_tool: 'read_tool_result',
      total_characters: Array.from(content).length,
    });
    expect(preview.preview).toBe(Array.from(content).slice(0, 12).join(''));
    expect(result.content).toBe(content);
    const files = await fixture.names();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}\.[a-f0-9-]{36}\.json$/u);
    expect(files[0]).not.toContain(fixture.context.sessionKey);
    expect(
      JSON.parse(await fs.readFile(join(fixture.directory, files[0]), 'utf8'))
        .result.content,
    ).toBe(content);

    const reloaded = new ToolResultStoreService(fixture.config);
    try {
      let text = '';
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const page = await reloaded.read(
          fixture.context.sessionKey,
          preview.result_id,
          { offset, limit: 17 },
        );
        text += page!.content;
        offset = page!.nextOffset;
      }
      expect(text).toBe(content);
      const located = await reloaded.read(
        fixture.context.sessionKey,
        preview.result_id,
        { query: 'needle', limit: 7 },
      );
      expect(located).toMatchObject({ content: 'needle:', queryMatched: true });
      expect(located!.offset).toBe(
        Array.from(content.slice(0, content.indexOf('needle'))).length,
      );
    } finally {
      await reloaded.onModuleDestroy();
    }
  });

  it('keeps small results, errors, and read_tool_result responses inline', async () => {
    const small = { content: 'short' };
    const error = toolErrorResult('UPSTREAM_ERROR', 'failure'.repeat(100), {
      retryable: true,
    });
    const read = { content: 'read page'.repeat(100) };
    expect(
      await fixture.store.retain('web_search', small, fixture.context),
    ).toBe(small);
    expect(
      await fixture.store.retain('web_search', error, fixture.context),
    ).toBe(error);
    expect(
      await fixture.store.retain('read_tool_result', read, fixture.context),
    ).toBe(read);
    expect(await fixture.names()).toEqual([]);
  });

  it('preserves inline evidence when storage is unavailable', async () => {
    await fs.writeFile(fixture.directory, 'not a directory');
    const result = { content: 'full evidence '.repeat(100) };
    expect(
      await fixture.store.retain('web_search', result, fixture.context),
    ).toBe(result);
  });

  it('does not persist results exceeding the configured storage byte limit', async () => {
    await fixture.cleanup();
    fixture = await artifactFixture({ maxResultBytes: 100 });
    const result = { content: 'evidence'.repeat(100) };
    expect(
      await fixture.store.retain('web_search', result, fixture.context),
    ).toBe(result);
    expect(await fixture.names()).toEqual([]);
  });

  it('evicts the oldest artifact before exceeding the capacity', async () => {
    await fixture.cleanup();
    fixture = await artifactFixture({ maxArtifacts: 2 });
    const first = JSON.parse(
      (
        await fixture.store.retain(
          'reader',
          { content: 'first'.repeat(50) },
          fixture.context,
        )
      ).content,
    ).result_id;
    const file = join(fixture.directory, (await fixture.names())[0]);
    await fs.utimes(
      file,
      new Date(Date.now() - 1_000),
      new Date(Date.now() - 1_000),
    );
    await fixture.store.retain(
      'reader',
      { content: 'second'.repeat(50) },
      fixture.context,
    );
    const last = JSON.parse(
      (
        await fixture.store.retain(
          'reader',
          { content: 'third'.repeat(50) },
          fixture.context,
        )
      ).content,
    ).result_id;
    expect(await fixture.names()).toHaveLength(2);
    expect(
      await fixture.store.read(fixture.context.sessionKey, first),
    ).toBeUndefined();
    expect(
      await fixture.store.read(fixture.context.sessionKey, last),
    ).toBeDefined();
  });
});
