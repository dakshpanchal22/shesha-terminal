# shesha-terminal

The Krypto Shesha terminal: the screen that sits on top of
[`shesha-engine`](https://github.com/dakshpanchal22/shesha-engine).

This repository is the interface only. It holds no price, no venue mapping and
no entitlement rule. Every number it shows came from the engine, and the screen
is built so you can check that: each price carries the venue, the feed, the
licence tag and both timestamps behind it.

It is read only by construction. The engine API accepts `GET` only, and the
terminal has no order path, no wallet and no key handling anywhere in it.

## What is here

```
src/engine/      the wire contract as types, the HTTP + socket client
src/ui/          formatting (price, age, latency, spread)
src/main.ts      the desk screen: market strip, tape, provenance, status
src/styles.css   the theme, derived from the brand mark
server/desk.ts   the desk server: static files + seat-injecting proxy
scripts/         start the whole stack, take screenshots
public/          the mark, the serpent, the favicon
```

Stack: TypeScript on the screen (Vite), TypeScript for the local desk server.
No framework, no UI kit, no analytics, no external fonts, no network calls to
anything but the engine.

## Two rules the screen is built around

**`generated_at` is the engine's snapshot time, not the time the screen received
it.** The age in the header is measured against that stamp, so the screen can
only ever be as fresh as the engine says it is. It cannot look live because it
just rendered.

**`lagged` is surfaced, never swallowed.** When the gateway drops frames because
this seat is not reading fast enough, the next frame carries the count and the
screen puts a banner across the top saying it is behind and how many frames it
missed. The banner stays until a frame arrives with `lagged: 0`. The screen does
not replay a backlog and does not pretend the newest state is a continuous
stream.

A third rule follows from the engine's model: a row the seat is not entitled to
never reaches the browser at all. The gateway filters before serialising, so
there is nothing to hide in the client, and this code contains no licence logic.

## Run it

Prerequisites: Linux, Node 20+, and the engine built locally (Rust).

```bash
# 1. the engine, once
cd ~/projects/shesha-engine
./run.sh                      # one cycle, prints the composite and provenance
./run.sh serve --port 8090 &  # read API

# 2. a seat for this terminal
./run.sh seat issue --label desk-1 --tags public --out /tmp/shesha-seat.token

# 3. the gateway in front of the read API
./run.sh gateway --port 8091 --engine http://127.0.0.1:8090 --db data/shesha.db &

# 4. this repository
cd ~/projects/shesha-terminal
npm install
npm run build
SHESHA_SEAT_FILE=/tmp/shesha-seat.token SHESHA_ENGINE=http://127.0.0.1:8091 npm run desk
```

Then open <http://127.0.0.1:4173>.

Or start all four hops in one command, which is what `scripts/stack.sh` does:

```bash
SHESHA_ENGINE_REPO=~/projects/shesha-engine \
SHESHA_TERMINAL_REPO=~/projects/shesha-terminal \
./scripts/stack.sh
```

Ports 8090/8091 rather than the engine's default 8080/8081 because 8080 is
commonly taken on a developer machine. Override with `ENGINE_PORT`,
`GATEWAY_PORT`, `DESK_PORT`.

Check every hop without a browser:

```bash
./scripts/stack.sh --check
```

That prints a `401` when you ask the gateway directly with no seat, then the
same path through the desk server with the seat injected, then the health line.

## Why there is a desk server at all

The seat token is a bearer credential and the engine's own documentation says it
belongs in a server-side secret store, never in a browser or an app bundle. A
browser also cannot set an `Authorization` header on a WebSocket handshake. So
`server/desk.ts` holds the token, serves the built screen, proxies `GET /v1/*`
with the header attached, and proxies the socket upgrade the same way.

The token is read from `SHESHA_SEAT_FILE` (a file `seat issue` wrote, mode 0600)
or `SHESHA_SEAT_TOKEN`. It is never written into the bundle, never logged, and
never sent to the browser. If the seat is revoked, the gateway answers `403 seat
revoked`, the socket closes with code 1008, and the screen says so and stops
instead of reconnecting in a loop.

## Screens

**Desk** (this one). The market strip carries the engine's composite price per
asset, its quality, the dispersion across venues and how many venues contributed.
The tape is the live socket, newest first, one row per venue and asset, with the
venue timestamp, the venue's own symbol, bid, ask, the spread derived from them,
the raw latency and the quality flag. The provenance panel is the selected
asset's composite broken out into the stamps it was built from.

Colour means one thing each: amber is the active selection, violet is a number we
derived rather than received (composite price, dispersion, spread), teal is
secondary structure, green and red are direction only, grey is hierarchy. Nothing
is coloured for decoration.

**Keyboard**: `1`–`9` select an asset, `↑`/`↓` or `j`/`k` move the selection, `?`
shows the key list.

## The wire contract this builds against

`docs/wire.md` in the engine repository is the authority on field names, units
and error bodies. Where this code and that page disagree, this code is wrong.

The socket speaks MessagePack, decoded with `@msgpack/msgpack`; HTTP snapshots
are JSON. Both carry the same rows.

## Screenshots

```bash
node scripts/shoot.mjs http://127.0.0.1:4173 /tmp
```

Writes a desk-width and a phone-width capture after real rows have arrived.

## What is not here yet

- Chart panel (`/v1/series`), depth, and a contract page.
- A workspace layout with more than one screen.
- Anything that writes. There is nothing to write to: the engine is read only.

## Licence

Proprietary. Shesha FinTech and AI.
