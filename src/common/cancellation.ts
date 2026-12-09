export function throwIfAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

// Some integrations cannot cancel their transport. Stop awaiting their result,
// while still observing a late rejection and removing the abort listener.
export async function runWithAbort<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return operation();

  let onAbort: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => {
        throwIfAborted(signal);
        return operation();
      }),
      aborted,
    ]);
    throwIfAborted(signal);
    return result;
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}
