/**
 * The wire contract, as types.
 *
 * Field names and units are fixed by the engine's docs/wire.md. Nothing here
 * invents a value: every field is either served by the engine or derived by an
 * arithmetic step that is named where it happens (spread, age).
 */

export type Quality = 'real-time' | 'delayed' | 'composite';

export interface Provenance {
  /** `<venue>.<contract>`, e.g. `okx.spot`. The unit a licence attaches to. */
  feed_id: string;
  /** `public`, `professional`, `institutional`. */
  licence_tag: string;
  venue: string;
  venue_symbol: string;
  /** The venue's own timestamp. Null only when the venue publishes none. */
  venue_ts: string | null;
  /** When the engine received it. Always present. */
  received_ts: string;
  /** received_ts - venue_ts. Negative means the venue clock is ahead. Shown raw. */
  latency_ms: number | null;
  quality: Quality;
}

export interface MarketRow {
  kind: 'market';
  asset: string;
  price: number;
  quality: Quality;
  degraded: boolean;
  degraded_reason: string | null;
  dispersion_bps: number | null;
  computed_at: string;
  provenance: Provenance[];
}

export interface TapeRow {
  kind: 'tape';
  asset: string;
  venue: string;
  bid: number | null;
  ask: number | null;
  provenance: Provenance;
}

export interface SeriesRow {
  kind: 'series';
  asset: string;
  minute: string;
  open: number;
  high: number;
  low: number;
  close: number;
  samples: number;
  provenance: Provenance;
}

export type Row = MarketRow | TapeRow | SeriesRow;

/** HTTP snapshot envelope. `generated_at` is the engine's snapshot time. */
export interface Snapshot {
  generated_at: string;
  rows: Row[];
}

/** WebSocket frame (MessagePack). Same rows, plus the lag counter. */
export interface Frame {
  generated_at: string;
  lagged: number;
  rows: Row[];
}

export function isMarket(row: Row): row is MarketRow {
  return row.kind === 'market';
}
export function isTape(row: Row): row is TapeRow {
  return row.kind === 'tape';
}

/** The most restrictive licence among a row's stamps, as the gateway ranks it. */
const LICENCE_RANK: Record<string, number> = { public: 0, professional: 1, institutional: 2 };

export function rowLicence(row: Row): string {
  const stamps = Array.isArray(row.provenance) ? row.provenance : [row.provenance];
  let worst = '';
  let worstRank = -1;
  for (const stamp of stamps) {
    const rank = LICENCE_RANK[stamp.licence_tag] ?? 3;
    if (rank > worstRank) {
      worstRank = rank;
      worst = stamp.licence_tag;
    }
  }
  return worst;
}
