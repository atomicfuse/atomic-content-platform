/** Wait `ms` (a plain timer, so tests can drive it with fake timers). Shared by the MCP modules. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * `work`, or a rejection with `onTimeout()` when it has not settled within `ms`
 * (the work itself is not cancelled). Shared by `defineTool`'s 40 s limit and
 * suggest_topics' own budget.
 */
export async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  onTimeout: () => Error = () => new Error("deadline reached"),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), Math.max(ms, 0));
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
