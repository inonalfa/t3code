import type { PolicyConfig } from "./types.ts";

export interface UsageWindow {
  readonly kind: string;
  readonly usedPercent: number | null | undefined;
  readonly resetsAt?: string | undefined;
}

/**
 * Judges recovery from a subscription usage snapshot (the windows T3 Code's Usage → Limits reads),
 * which costs nothing. Unknown or missing numbers are not recovery.
 */
export function recoveryFromUsage(
  windows: ReadonlyArray<UsageWindow> | undefined,
  config: Pick<PolicyConfig, "recoveryMaxUsedPercent">,
): { readonly verified: boolean; readonly reason: string } {
  if (!windows || windows.length === 0) return { verified: false, reason: "no_usage_windows" };
  for (const w of windows) {
    if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) {
      return { verified: false, reason: `unknown_usage:${w.kind}` };
    }
    if (w.usedPercent >= config.recoveryMaxUsedPercent) {
      return { verified: false, reason: `window_still_high:${w.kind}` };
    }
  }
  return { verified: true, reason: "all_windows_below_threshold" };
}
