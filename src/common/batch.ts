/**
 * Runs `fn` over `items` in small batches with a pause between them, so a big run of provider calls
 * is spread out instead of hitting every API at once. Errors are the caller's to handle inside `fn`.
 */
export async function inBatches<T>(items: T[], size: number, pauseMs: number, fn: (item: T) => Promise<unknown>) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
    if (i + size < items.length && pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
  }
}
