/**
 * Daily limit on calls placed through MCP.
 *
 * Every call costs money and reaches a real person, and the caller here is a
 * model that can be wrong or misled. The limit bounds the damage. It counts
 * calls in the last 24 hours, in memory, across all MCP clients.
 *
 * MCP_DAILY_CALL_LIMIT sets it (default 20); 0 turns the limit off.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 20;

function configuredLimit(): number {
  const raw = process.env.MCP_DAILY_CALL_LIMIT;
  if (raw === undefined || raw.trim() === '') return DEFAULT_LIMIT;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_LIMIT;
}

class CallBudget {
  private placed: number[] = [];

  /** Reserve one call. Returns a refusal message when the limit is reached. */
  take(now = Date.now()): string | null {
    const limit = configuredLimit();
    this.placed = this.placed.filter((at) => now - at < DAY_MS);
    if (limit > 0 && this.placed.length >= limit) {
      const minutes = Math.ceil((this.placed[0] + DAY_MS - now) / 60000);
      return (
        `The daily limit of ${limit} calls has been reached. ` +
        `The next call can be placed in about ${minutes} minute${minutes === 1 ? '' : 's'}. ` +
        'Tell the user; do not retry.'
      );
    }
    this.placed.push(now);
    return null;
  }

  /** Give back the most recent reservation (the call was never started). */
  refund(): void {
    this.placed.pop();
  }

  reset(): void {
    this.placed = [];
  }
}

export const callBudget = new CallBudget();
