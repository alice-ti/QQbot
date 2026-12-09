import type { AgentToolResult } from '../../interfaces/index.js';
import {
  createExecutor,
  deferred,
  flushTasks,
  toolCall,
} from './agent-tool-executor.fixture.js';

describe('AgentToolExecutorService internal failure cleanup', () => {
  it.each(['resolve', 'reject'])(
    'drains a running tool that will %s after another tool triggers an internal error',
    async (settlement) => {
      const { executor, context, cache, register, usage } = createExecutor(2);
      const started = [deferred<void>(), deferred<void>()];
      const results = [
        deferred<AgentToolResult>(),
        deferred<AgentToolResult>(),
      ];
      const starts: string[] = [];
      let sideEffects = 0;
      let settled = false;
      let committed = false;
      register(
        'reader',
        (args) => {
          const query = (args as { query: string }).query;
          starts.push(query);
          const index = query === 'first' ? 0 : 1;
          started[index].resolve();
          return results[index].promise;
        },
        () => true,
      );
      register('writer', async () => {
        sideEffects += 1;
        return { content: 'written' };
      });
      const fault = new Error('usage logger failed');
      usage.log = () => {
        throw fault;
      };
      const execution = executor
        .execute(
          [
            toolCall('first', 'reader'),
            toolCall('second', 'reader'),
            toolCall('queued', 'reader'),
            toolCall('side-effect', 'writer'),
          ],
          context,
          cache,
          0,
        )
        .then(
          (result) => {
            committed = true;
            settled = true;
            return result;
          },
          (error: unknown) => {
            settled = true;
            throw error;
          },
        );
      const rejection = expect(execution).rejects.toBe(fault);

      await Promise.all(started.map((entry) => entry.promise));
      results[0].resolve({ content: 'first result' });
      await flushTasks();
      expect(settled).toBe(false);
      expect(starts).toEqual(['first', 'second']);
      expect(sideEffects).toBe(0);
      if (settlement === 'resolve') {
        results[1].resolve({ content: 'late second result' });
      } else {
        results[1].reject(new Error('late provider failure'));
      }
      await rejection;
      expect(starts).toEqual(['first', 'second']);
      expect(sideEffects).toBe(0);
      expect(committed).toBe(false);
    },
  );
});
