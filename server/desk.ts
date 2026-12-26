/**
 * The desk server.
 *
 * The browser must never hold a seat token: docs/seats.md is explicit that a
 * token belongs in a server-side secret store, and the WebSocket handshake
 * cannot carry an Authorization header from a browser anyway. So this process
 * sits between the screen and the engine gateway:
 *
 *   browser  ──same origin──▶  desk  ──Authorization: Bearer──▶  gateway  ──▶ engine
 *
 * It does three things and nothing else:
 *   1. serves the built screen from dist/
 *   2. proxies GET /v1/* to the gateway with the seat token attached
 *   3. proxies the WebSocket upgrade on /v1/* with the same header
 *
 * It never parses a price, never filters a row, and never caches a response:
 * entitlement and provenance are the engine's business, not this process's.
 */
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { acceptKey, fixturePayload, streamFrame, type Scenario } from './fixture';

const PORT = Number(process.env.PORT ?? 4173);
/**
 * Loopback by default: on a laptop the tunnel or a reverse proxy reaches the desk
 * from the same machine. In a container the platform's router arrives from
 * outside, so the container sets SHESHA_BIND=0.0.0.0. Nothing else changes.
 */
const BIND = process.env.SHESHA_BIND ?? '127.0.0.1';
/** Set to `lag` or `revoked` to serve the wire contract from fixtures instead of the engine. */
const FIXTURE = (process.env.SHESHA_FIXTURE ?? '').trim() as Scenario | '';
const ENGINE = new URL(process.env.SHESHA_ENGINE ?? 'http://127.0.0.1:8081');
const DIST = resolve(process.env.DIST ?? 'dist');

function readSeat(): string {
  const inline = process.env.SHESHA_SEAT_TOKEN?.trim();
  if (inline) return inline;
  const file = process.env.SHESHA_SEAT_FILE?.trim();
  if (file) {
    if (!existsSync(file)) {
      console.error(`seat file not found: ${file}`);
      process.exit(1);
    }
    const token = readFileSync(file, 'utf8').trim();
    if (token) return token;
  }
  console.error(
    'no seat token. Set SHESHA_SEAT_FILE to the file `seat issue` wrote, or SHESHA_SEAT_TOKEN.',
  );
  process.exit(1);
}

const SEAT = FIXTURE ? 'fixture' : readSeat();

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function serveStatic(pathname: string, response: ServerResponse): void {
  const clean = decodeURIComponent(pathname.split('?')[0] ?? '/');
  const relative = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
  let file = resolve(join(DIST, relative));
  // Nothing outside dist/ is reachable, whatever the path says.
  if (!file.startsWith(DIST + sep) && file !== join(DIST, 'index.html')) {
    response.writeHead(403).end('forbidden');
    return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    // Single page app: unknown paths fall back to the shell, except asset paths.
    if (extname(file)) {
      response.writeHead(404).end('not found');
      return;
    }
    file = join(DIST, 'index.html');
  }
  const type = MIME[extname(file)] ?? 'application/octet-stream';
  response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
  response.end(readFileSync(file));
}

function fixtureHttp(request: IncomingMessage, response: ServerResponse): void {
  const body = JSON.stringify(fixturePayload(request.url ?? '/'));
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(body);
}

function proxyHttp(request: IncomingMessage, response: ServerResponse): void {
  const upstream = httpRequest(
    {
      host: ENGINE.hostname,
      port: Number(ENGINE.port || 80),
      method: request.method,
      path: request.url,
      headers: {
        authorization: `Bearer ${SEAT}`,
        accept: 'application/json',
        host: ENGINE.host,
      },
    },
    (upstreamResponse) => {
      const headers: Record<string, string | string[]> = {
        'content-type': upstreamResponse.headers['content-type'] ?? 'application/json',
        'cache-control': 'no-store',
      };
      const retryAfter = upstreamResponse.headers['retry-after'];
      if (retryAfter) headers['retry-after'] = retryAfter;
      response.writeHead(upstreamResponse.statusCode ?? 502, headers);
      upstreamResponse.pipe(response);
    },
  );
  upstream.on('error', (error) => {
    response.writeHead(502, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: `gateway unreachable: ${error.message}` }));
  });
  request.pipe(upstream);
}

/**
 * The WebSocket upgrade. The browser cannot set an Authorization header on a
 * socket, so the header is added here, on the way to the gateway. Everything
 * after the handshake is piped through untouched: frames are MessagePack built
 * by the gateway and decoded by the screen.
 */
function proxyUpgrade(request: IncomingMessage, rawSocket: import('node:stream').Duplex, head: Buffer): void {
  const clientSocket = rawSocket as import('node:net').Socket;
  const path = request.url ?? '/';
  if (!path.startsWith('/v1/')) {
    clientSocket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    return;
  }
  const upstream = connect(Number(ENGINE.port || 80), ENGINE.hostname, () => {
    const lines = [
      `GET ${path} HTTP/1.1`,
      `Host: ${ENGINE.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${request.headers['sec-websocket-key'] ?? ''}`,
      `Sec-WebSocket-Version: ${request.headers['sec-websocket-version'] ?? '13'}`,
      `Authorization: Bearer ${SEAT}`,
      '',
      '',
    ];
    upstream.write(lines.join('\r\n'));
    if (head.length > 0) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', () => {
    clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  clientSocket.on('error', () => upstream.destroy());
}

const server = createServer((request, response) => {
  const url = request.url ?? '/';
  if (url.startsWith('/v1/')) {
    if (request.method !== 'GET') {
      response.writeHead(405, { 'content-type': 'application/json' }).end('{"error":"read only"}');
      return;
    }
    if (FIXTURE) {
      fixtureHttp(request, response);
      return;
    }
    proxyHttp(request, response);
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405).end('read only');
    return;
  }
  serveStatic(url, response);
});

/**
 * The fixture socket. Same handshake and the same frame shapes the gateway sends,
 * so the screen runs its real decode path; only the data and the close are staged.
 */
function fixtureUpgrade(request: IncomingMessage, rawSocket: import('node:stream').Duplex): void {
  const socket = rawSocket as import('node:net').Socket;
  const key = String(request.headers['sec-websocket-key'] ?? '');
  const scenario = (FIXTURE || 'lag') as Scenario;
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      '',
      '',
    ].join('\r\n'),
  );
  let index = 0;
  const timer = setInterval(() => {
    const step = streamFrame(scenario, index, request.url ?? '/v1/tape');
    index += 1;
    if ('close' in step) {
      socket.write(step.close);
      clearInterval(timer);
      setTimeout(() => socket.end(), 50);
      return;
    }
    socket.write(step.frame);
  }, 700);
  socket.on('error', () => clearInterval(timer));
  socket.on('close', () => clearInterval(timer));
}

server.on('upgrade', (request, socket, head) => {
  if (FIXTURE) {
    fixtureUpgrade(request, socket);
    return;
  }
  proxyUpgrade(request, socket, head);
});

server.listen(PORT, BIND, () => {
  console.log(`shesha desk on http://${BIND}:${PORT}`);
  if (FIXTURE) {
    console.log(`  FIXTURE MODE (${FIXTURE}): synthetic frames, no engine, no seat. Not live data.`);
    return;
  }
  console.log(`  engine gateway ${ENGINE.origin}  ·  seat token held in this process, never sent to the browser`);
  console.log(`  static root ${DIST}`);
});
