import { decode } from '@msgpack/msgpack';
import type { Frame, Snapshot } from './types';

/**
 * The engine client.
 *
 * Two transports, one set of rows:
 *  - `fetchSnapshot` for HTTP JSON snapshots (`/v1/market`, `/v1/tape`, `/v1/series`)
 *  - `openStream` for the WebSocket, which speaks MessagePack
 *
 * Both are same-origin by design: the seat token is held by the desk server in
 * front of this app, never by the browser (docs/seats.md: a token belongs in a
 * server-side secret store, never in a browser or an app bundle).
 */

export class EngineError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    message: string,
  ) {
    super(message);
    this.name = 'EngineError';
  }

  /** The contract's error strings, so the screen can say which one it hit. */
  get reason(): string {
    try {
      const parsed = JSON.parse(this.body) as { error?: string; retry_after_ms?: number };
      if (parsed.error === 'rate limited' && typeof parsed.retry_after_ms === 'number') {
        return `rate limited, retry in ${parsed.retry_after_ms}ms`;
      }
      return parsed.error ?? this.body;
    } catch {
      return this.body || `HTTP ${this.status}`;
    }
  }
}

export async function fetchSnapshot(path: string, signal?: AbortSignal): Promise<Snapshot> {
  const response = await fetch(path, { signal, headers: { Accept: 'application/json' }, cache: 'no-store' });
  const body = await response.text();
  if (!response.ok) {
    throw new EngineError(response.status, body, `${response.status} ${response.statusText}`);
  }
  const parsed = JSON.parse(body) as Snapshot;
  if (typeof parsed.generated_at !== 'string' || !Array.isArray(parsed.rows)) {
    throw new EngineError(502, body, 'engine payload is not a snapshot');
  }
  return parsed;
}

export type StreamState =
  | { kind: 'connecting'; attempt: number }
  | { kind: 'live' }
  | { kind: 'reconnecting'; attempt: number; reason: string }
  | { kind: 'revoked'; reason: string }
  | { kind: 'refused'; reason: string };

export interface StreamHandlers {
  onFrame(frame: Frame, receivedAtMs: number): void;
  onState(state: StreamState): void;
}

export interface StreamHandle {
  close(): void;
}

/**
 * Open the socket for a `/v1/*` path. The gateway closes with 1008 and the
 * reason `403 seat revoked` when a seat loses its entitlement, and that is not
 * a reconnect: it is a stop, surfaced to the operator.
 */
export function openStream(path: string, handlers: StreamHandlers): StreamHandle {
  let socket: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let timer: number | null = null;

  const schedule = (reason: string): void => {
    if (closed) return;
    attempt += 1;
    const delay = Math.min(8000, 500 * 2 ** Math.min(attempt, 4));
    handlers.onState({ kind: 'reconnecting', attempt, reason });
    timer = window.setTimeout(connect, delay);
  };

  const connect = (): void => {
    if (closed) return;
    handlers.onState({ kind: 'connecting', attempt });
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}${path}`);
    ws.binaryType = 'arraybuffer';
    socket = ws;

    ws.onopen = () => {
      attempt = 0;
      handlers.onState({ kind: 'live' });
    };

    ws.onmessage = (event: MessageEvent) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const receivedAtMs = Date.now();
      try {
        const frame = decode(new Uint8Array(event.data)) as Frame;
        if (typeof frame.generated_at !== 'string' || !Array.isArray(frame.rows)) return;
        handlers.onFrame(frame, receivedAtMs);
      } catch {
        // A frame we cannot decode is not a frame we guess at. Drop it and keep
        // the last honest state on screen.
      }
    };

    ws.onclose = (event: CloseEvent) => {
      socket = null;
      if (closed) return;
      const reason = event.reason || `closed (${event.code})`;
      // 1008 is the gateway's refusal: revoked seat, unknown seat, no token.
      if (event.code === 1008) {
        closed = true;
        handlers.onState({ kind: 'revoked', reason });
        return;
      }
      schedule(reason);
    };

    ws.onerror = () => {
      // onclose always follows; the reason there is the one worth showing.
    };
  };

  connect();

  return {
    close() {
      closed = true;
      if (timer !== null) window.clearTimeout(timer);
      socket?.close(1000, 'client closed');
    },
  };
}
