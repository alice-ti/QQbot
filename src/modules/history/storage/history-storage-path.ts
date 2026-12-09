import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Resolve relative storage beside the runtime directory, independent of cwd. */
export function resolveHistoryStoragePath(
  directory: string,
  moduleUrl: string = import.meta.url,
): string {
  // This module lives in <runtime>/modules/history/storage in both source and builds.
  // The runtime can be src, dist, or a renamed deployment directory such as
  // qq-bot. Its parent remains the base for persistent data.
  const runtimeParent = fileURLToPath(new URL('../../../../', moduleUrl));
  return resolve(runtimeParent, directory);
}
