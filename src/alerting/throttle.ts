/**
 * Collapse alert storms. During an incident (revoked key, upstream down) every job fails the same way;
 * one Telegram alert per job floods the operator, hits Telegram's own rate limit, and hides the signal.
 *
 * One alert per key per window. Alerts suppressed inside a window are counted, and the count is
 * reported on the next alert that goes out for that key, so nothing is silently hidden.
 */
export class AlertThrottle {
  private readonly last = new Map<string, { at: number; suppressed: number }>();

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Returns the text to send (with a suppressed-count suffix when applicable), or null to suppress. */
  admit(key: string, text: string): string | null {
    const t = this.now();
    const prev = this.last.get(key);
    if (prev && t - prev.at < this.windowMs) {
      prev.suppressed += 1;
      return null;
    }
    const suppressed = prev?.suppressed ?? 0;
    this.last.set(key, { at: t, suppressed: 0 });
    return suppressed > 0 ? `${text}\n(+${suppressed} similar suppressed in the last ${Math.round(this.windowMs / 60_000)} min)` : text;
  }
}
