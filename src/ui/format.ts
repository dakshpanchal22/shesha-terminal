/** Formatting. Every function here is a presentation of a served value, not a new one. */

/** Price decimals by magnitude, so BTC reads 48941.15 and XRP reads 0.803205. */
export function price(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 2 : abs >= 1 ? 4 : 6;
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function bps(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(1);
}

export function latency(value: number | null): string {
  if (value === null) return '—';
  return `${Math.round(value)}`;
}

/** Milliseconds as the desk reads them: 84ms, 1.4s, 12s. */
export function age(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** UTC clock at millisecond resolution: the time a professional desk reads. */
export function utcClock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** A served timestamp as UTC HH:MM:SS.mmm. Invalid input is shown as a dash, never guessed. */
export function utcStamp(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '—';
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}

/** Full RFC3339, for the status bar where the exact stamp matters. */
export function exactStamp(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms).toISOString();
}

/** Spread in basis points from the served bid and ask. Derived here, labelled as such. */
export function spreadBps(bid: number | null, ask: number | null): number | null {
  if (bid === null || ask === null) return null;
  const mid = (bid + ask) / 2;
  if (!Number.isFinite(mid) || mid <= 0) return null;
  return ((ask - bid) / mid) * 10_000;
}

/** Age of a served stamp relative to now. Used for snapshot age, never for freshness claims of our own. */
export function ageOf(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return nowMs - ms;
}
