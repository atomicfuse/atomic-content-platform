/** What `withTimeout` rejects with when the timer wins. */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

/**
 * Race `work` against a timer. Rejects with `<label> timed out after <ms> ms`
 * when the timer wins. The timer is always cleared, so nothing leaks and a
 * fast answer leaves no pending timeout behind. A late rejection of `work`
 * after the timeout is still handled (by the race), so it never surfaces as
 * an unhandled rejection.
 */
export async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${label} timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
