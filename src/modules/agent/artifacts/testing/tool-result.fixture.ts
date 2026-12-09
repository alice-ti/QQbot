import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { ToolResultStoreService } from '../tool-result-store.service.js';

export async function artifactFixture(settings: Record<string, unknown> = {}) {
  const temporary = await fs.mkdtemp(join(tmpdir(), 'qq-bot-tool-results-'));
  const directory = join(temporary, 'artifacts');
  const config = new ConfigService({
    toolResults: {
      storageDir: directory,
      inlineCharacterLimit: 40,
      previewCharacters: 12,
      ...settings,
    },
  });
  const store = new ToolResultStoreService(config);
  const context = { sessionKey: 'private-session', messageId: 'message' };
  const names = async (): Promise<string[]> => {
    try {
      return await fs.readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  };
  const cleanup = async () => {
    await store.onModuleDestroy();
    await fs.rm(temporary, { recursive: true, force: true });
  };
  return { store, context, config, directory, temporary, names, cleanup };
}

export type ArtifactFixture = Awaited<ReturnType<typeof artifactFixture>>;
