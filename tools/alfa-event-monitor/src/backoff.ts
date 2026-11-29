export interface BackoffOptions {
  readonly baseMs: number;
  readonly maxMs: number;
}

/** Doubles from `baseMs` to `maxMs`; half of each wait is jitter so restarts do not align. */
export const backoffDelay = (
  failures: number,
  options: BackoffOptions,
  random: () => number,
): number => {
  const ceiling = Math.min(options.maxMs, options.baseMs * 2 ** Math.max(0, failures - 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random());
};
