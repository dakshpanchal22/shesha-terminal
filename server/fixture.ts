/**
 * Fixture mode.
 *
 * The desk server can serve the wire contract with synthetic data instead of the
 * engine, so states that a healthy loopback stack never produces can be seen and
 * photographed: a frame the gateway marked as lagged, and a socket closed because
 * the seat was revoked.
 *
 * Two rules keep this honest:
 *  1. The rows are shaped exactly like the engine's rows, stamps included, so the
 *     screen code under test is the real code, not a special path.
 *  2. The page shows a FIXTURE tag whenever it is being served this way, so no
 *     capture of it can be mistaken for live market data.
 */
import { encode } from '@msgpack/msgpack';
import { createHash } from 'node:crypto';

export type Scenario = 'lag' | 'revoked';

const now = (offsetMs = 0): string => new Date(Date.now() + offsetMs).toISOString();

interface Stamp {
  feed_id: string;
  licence_tag: string;
  venue: string;
  venue_symbol: string;
  venue_ts: string | null;
  received_ts: string;
  latency_ms: number | null;
  quality: string;
}

function stamp(venue: string, symbol: string, latency: number | null, quality = 'real-time'): Stamp {
  return {
    feed_id: `${venue}.spot`,
    licence_tag: 'public',
    venue,
    venue_symbol: symbol,
    venue_ts: quality === 'delayed' ? null : now(-latency!),
    received_ts: now(),
    latency_ms: quality === 'delayed' ? null : latency,
    quality,
  };
}

const ASSETS: Array<{ asset: string; price: number; venues: Array<[string, string, number | null, string]> }> = [
  {
    asset: 'BTC/USD',
    price: 48950.0,
    venues: [
      ['okx', 'BTC-USDT', 412, 'real-time'],
      ['coinbase', 'BTC-USD', 780, 'real-time'],
      ['kraken', 'XBTUSD', null, 'delayed'],
    ],
  },
  {
    asset: 'ETH/USD',
    price: 1558.4,
    venues: [
      ['okx', 'ETH-USDT', 430, 'real-time'],
      ['coinbase', 'ETH-USD', 802, 'real-time'],
      ['kraken', 'ETHUSD', null, 'delayed'],
    ],
  },
  {
    asset: 'SOL/USD',
    price: 59.79,
    venues: [
      ['okx', 'SOL-USDT', 455, 'real-time'],
      ['coinbase', 'SOL-USD', 811, 'real-time'],
      ['kraken', 'SOLUSD', null, 'delayed'],
    ],
  },
];

export function fixtureMarket(): unknown {
  return {
    generated_at: now(),
    rows: ASSETS.map((entry) => ({
      kind: 'market',
      asset: entry.asset,
      price: entry.price,
      quality: 'composite',
      degraded: false,
      degraded_reason: null,
      dispersion_bps: 0.7,
      computed_at: now(-120),
      provenance: entry.venues.map(([venue, symbol, latency, quality]) => stamp(venue, symbol, latency, quality)),
    })),
  };
}

export function fixtureTape(limit = 20): unknown {
  const rows = ASSETS.flatMap((entry) =>
    entry.venues.map(([venue, symbol, latency, quality]) => {
      const offset = entry.price * (venue === 'okx' ? 0.0001 : venue === 'coinbase' ? -0.00005 : -0.0002);
      return {
        kind: 'tape',
        asset: entry.asset,
        venue,
        bid: entry.price + offset,
        ask: entry.price + offset + entry.price * 0.00002,
        provenance: stamp(venue, symbol, latency, quality),
      };
    }),
  );
  return { generated_at: now(), rows: rows.slice(0, limit) };
}

export function fixtureSeries(): unknown {
  const rows = [];
  for (let i = 0; i < 40; i += 1) {
    const minute = new Date(Date.now() - (40 - i) * 60_000).toISOString().slice(0, 16);
    const open = 48800 + Math.sin(i / 5) * 60 + i;
    const close = open + (i % 3 === 0 ? 12 : -9);
    rows.push({
      kind: 'series',
      asset: 'BTC/USD',
      minute,
      open,
      high: Math.max(open, close) + 8,
      low: Math.min(open, close) - 8,
      close,
      samples: 60,
      provenance: {
        feed_id: 'coinbase.spot',
        licence_tag: 'public',
        venue: 'coinbase',
        venue_symbol: 'BTC-USD',
        venue_ts: null,
        received_ts: now(),
        latency_ms: null,
        quality: 'delayed',
      },
    });
  }
  return { generated_at: now(), rows };
}

export function fixtureHealth(): unknown {
  return { status: 'fixture', updated_at: now(), assets: ASSETS.length, quotes: ASSETS.length * 3 };
}

export function fixturePayload(path: string): unknown {
  if (path.startsWith('/v1/market')) return fixtureMarket();
  if (path.startsWith('/v1/tape')) return fixtureTape();
  if (path.startsWith('/v1/series')) return fixtureSeries();
  if (path.startsWith('/v1/health')) return fixtureHealth();
  return { generated_at: now(), rows: [] };
}

/* ---------------------------------------------------------------- the socket */

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function acceptKey(key: string): string {
  return createHash('sha1').update(key + GUID).digest('base64');
}

export function frame(payload: Uint8Array): Buffer {
  const header: number[] = [0x82];
  const length = payload.length;
  if (length < 126) {
    header.push(length);
  } else if (length < 65536) {
    header.push(126, (length >> 8) & 0xff, length & 0xff);
  } else {
    header.push(127, 0, 0, 0, 0, (length >>> 24) & 0xff, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff);
  }
  return Buffer.concat([Buffer.from(header), Buffer.from(payload)]);
}

export function closeFrame(code: number, reason: string): Buffer {
  const body = Buffer.concat([Buffer.from([(code >> 8) & 0xff, code & 0xff]), Buffer.from(reason)]);
  return Buffer.concat([Buffer.from([0x88, body.length]), body]);
}

/**
 * The scenario the harness is asked to prove.
 *  - lag:      normal frames, then frames whose `lagged` count is non-zero and stays
 *              non-zero, which is what the banner is supposed to hold on to.
 *  - revoked:  normal frames, then the gateway's own refusal: close code 1008 with
 *              the reason the engine uses, which the screen must show and not retry.
 */
export function streamFrame(scenario: Scenario, index: number, path = '/v1/tape'): { frame: Buffer } | { close: Buffer } {
  const lagged = scenario === 'lag' && index >= 3 ? index - 2 : 0;
  if (scenario === 'revoked' && index >= 4) {
    return { close: closeFrame(1008, '403 seat revoked') };
  }
  const source = path.startsWith('/v1/market') ? fixtureMarket() : fixtureTape();
  const payload = encode({ generated_at: now(), lagged, rows: (source as { rows: unknown[] }).rows });
  return { frame: frame(payload) };
}
