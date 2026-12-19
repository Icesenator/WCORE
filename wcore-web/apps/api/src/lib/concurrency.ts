/**
 * Maps items with at most `limit` calls in flight, keeping the input order in the result.
 * On the first failure no new item starts; the calls already running are awaited, then that
 * first error is thrown. Nothing keeps running after the promise settles.
 * A limit below 1 (or not a number) runs one call at a time.
 */
export async function mapWithConcurrencyLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(Math.max(1, limit | 0), items.length) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw firstError;
  return out;
}
