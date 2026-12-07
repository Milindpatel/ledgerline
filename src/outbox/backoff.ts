/**
 * Exponential backoff with "full jitter" (AWS architecture blog):
 * delay = random(0, min(cap, base * 2^attempt)). Spreads retries out so a
 * recovering receiver is not hit by a synchronized thundering herd.
 */
export function backoffDelayMs(
  attempt: number,
  { baseMs = 2_000, capMs = 60 * 60 * 1000, random = Math.random } = {},
): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  // Never schedule sooner than one base interval.
  return Math.max(baseMs, Math.floor(random() * exp));
}
