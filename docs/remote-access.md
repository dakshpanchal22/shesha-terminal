# Getting the terminal off this machine

Why it is not "deployed properly", what was considered, what was chosen, and what
changes the day it needs a gate. Written 26 December 2026, the day the first
public link was handed over.

## What the stack needs

- A **long-running process**, not a request handler. The engine collects every
  second and keeps SQLite on disk: ticks, one-minute bars, seats, refusals.
- **Loopback only, by design.** The engine's read API and the seat gateway bind
  `127.0.0.1`. Nothing outside the machine can reach them, and that is the
  engine's decision, not this repo's.
- **Outbound HTTPS** to OKX, Coinbase and Kraken.
- The desk server holds the seat token and injects it, so the browser never has a
  credential. That is what makes the desk's URL sensitive: see the gate below.

## The options, honestly

**A. A tunnel from the machine that runs the stack — chosen.**
Cloudflare Quick Tunnel: free, no Cloudflare account, no domain, no card. It
publishes `http://127.0.0.1:4173` at a random `https://<words>.trycloudflare.com`
address. Everything stays real: the engine, the seat, the SQLite store and the
provenance stamps. No code change, no second host, nothing to keep in sync.
Limits, stated by Cloudflare and true in practice: the machine must stay on and
online, the address changes every time the tunnel restarts, and there is no
uptime guarantee.

**B. A free application host (Render free web service).**
Free and card-free, and it could build the Rust engine in a container. Its own
docs rule it out for this: a free service spins down after 15 minutes without
inbound traffic, its filesystem is ephemeral, and a free service cannot attach a
persistent disk. So the SQLite store is wiped on every restart, and collection
stops whenever nobody is watching. A terminal that forgets the last hour when
nobody is looking is not this product.

**C. A free always-on VM (Oracle Always Free, Google e2-micro).**
Would genuinely run 24/7 for nothing, but both require a card on file for
identity verification. That breaks the zero-cost rule as stated. It is the answer
if a card with no spending ever becomes acceptable.

**Ruled out:** Fly.io's free allowance is gone; Cloudflare Containers are paid;
static hosts (Pages, Netlify) cannot run a collector or hold SQLite. No free tier
will host a Rust process with a persistent store, card-free.

## The choice, and the reasoning on the record

The first link is a Quick Tunnel with **no gate in front of it**. The reasoning,
so that six weeks from now nobody has to reconstruct it:

- the address is random and short-lived, not a named host;
- every row served is public market data — there is no licensed feed in the stack
  yet, so nothing here is ours to leak;
- the surface is read-only: the engine accepts `GET` only and the terminal has no
  order path, no wallet and no key handling;
- the only thing exposed is the desk server on `:4173`. The engine (`:8090`) and
  the gateway (`:8091`) stay on loopback and are not reachable through the
  tunnel.

**What changes that:** the day the first licensed feed lands. A licence tag in
the feed turns the seat from a convenience into a contract term, and the desk's
URL would then be handing out a licensed feed to anyone who has it. On that day a
gate goes in front of the desk before the tag ships, not after. The gate is a
shared secret checked by the desk server before it proxies anything, plus a
decision about whether a licensed deployment is exposed publicly at all.

## The hosted option, worked out (26 December 2026)

**Render free web service, one Docker image running all three processes.** Render's
own Docker page states free container hosting with no credit card, 750 instance
hours per workspace per month. Koyeb is out: its pricing FAQ says it requires a
card and places a $29 authorisation hold. Fly.io's free allowance is gone.

One container, not three services, because the engine and the gateway bind
loopback by design. Inside one network namespace the desk reaches both on
127.0.0.1, and only the desk is exposed. **No engine change and no fork:** the
engine's loopback bind is correct for this shape, and the engine track does not
need to touch it.

The desk gained one setting for this: `SHESHA_BIND` (default `127.0.0.1`, container
sets `0.0.0.0`), and it already read `$PORT`. That is the whole code change.

### Does the ephemeral disk matter? Measured, not assumed

The claim that "the engine backfills its series on start" is **half right**. In the
engine as it stands, `serve` does *not* backfill: it reads `bars_1m` from the store
and serves what is there. The backfill lives in `capture`, which pulls real
Coinbase candles and writes them as bars.

So the container runs `capture` once at boot, then `serve`, then a seat, then the
gateway, then the desk. Measured on a cold start with an empty data directory:
**350 one-minute bars within about three seconds**, and the read API answering
with a live composite. The ephemeral disk therefore costs nothing that matters:
history is rebuilt from the venues on every boot, and the seat is reissued on
every boot because the store is empty.

### What it still cannot do

A free Render service spins down after 15 minutes without inbound traffic and
cold-starts in about a minute. That is not always-on; it is always-available with
a wake-up. For a terminal opened by a person, that is the right trade. For an
engine that must collect 24/7, no free, card-free host exists — the same
conclusion as before, now with the hosting path built and measured.

### What the deploy needs from him

- A Render account. Sign-up is email or GitHub OAuth; no card for free instances.
- Read access to the private engine repository **at build time**. The image clones
  it, so the build needs a read-only token or deploy key stored as a Render build
  secret. That is the one decision that is his, because it puts a credential in a
  third-party build system.

## Using it

```bash
./scripts/tunnel.sh
```

Starts the stack if it is not already up, opens the tunnel, waits for the address
to actually answer `200`, and prints it. Run it again and you get a new address.

To check a live link the way a phone would:

```bash
node scripts/tunnel-check.mjs https://<words>.trycloudflare.com
```

It loads the page at phone width, waits for real rows, and reports the status pill
and the frame counter twice, four seconds apart. Frames must advance: that is the
socket working over `wss` through the tunnel, not a polling fallback.

## How long a link lasts

As long as the process and the machine behind it. In practice: the sandbox that
hosts this workspace is paused and recycled, and that kills the tunnel — expect
hours, not weeks, and never treat a handed-over link as permanent. When the link
matters for more than a look, the same script runs on the laptop that owns the
engine, and the link is only as stable as that machine being on.
