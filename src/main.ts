import './styles.css';
import { openStream, type StreamHandle, type StreamState } from './engine/client';
import { isMarket, isTape, type Frame, type MarketRow, type TapeRow } from './engine/types';
import { age, ageOf, bps, exactStamp, latency, price, spreadBps, utcClock, utcStamp } from './ui/format';

/**
 * The desk screen.
 *
 * Two rules from the wire contract shape everything here:
 *  1. `generated_at` is the engine's snapshot time, not our receive time. Age is
 *     measured against that stamp, so the screen can only be as fresh as the
 *     engine says it is.
 *  2. `lagged` is surfaced. A non-zero counter means frames were dropped for
 *     this seat; the screen says it is behind and keeps saying it until a frame
 *     arrives with `lagged: 0`.
 *
 * Every price on screen is served. The only arithmetic done here is spread and
 * age, both labelled as derived.
 */

const TAPE_PATH = '/v1/tape?limit=20';
const MARKET_PATH = '/v1/market';

interface FeedState {
  frame: Frame | null;
  receivedAtMs: number | null;
  lagged: number;
  frames: number;
  dropped: number;
  stream: StreamState;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const newFeed = (): FeedState => ({
  frame: null,
  receivedAtMs: null,
  lagged: 0,
  frames: 0,
  dropped: 0,
  stream: { kind: 'connecting', attempt: 0 },
});

class Desk {
  private readonly root: HTMLElement;
  private readonly market = newFeed();
  private readonly tape = newFeed();
  private lastError: string | null = null;
  private selected = 0;
  private streams: StreamHandle[] = [];
  private tapeRows = new Map<string, HTMLElement>();
  private provRows = new Map<string, HTMLElement>();

  // header
  private readonly pill = el('div', 'pill');
  private readonly pillDot = el('span', 'dot');
  private readonly pillText = el('span', undefined, 'CONNECTING');
  private readonly ageValue = el('span', 'v', '—');
  private readonly clockValue = el('span', 'v', '—');
  private readonly licenceValue = el('span', 'v dim', '—');

  // strip, tables, status
  private readonly strip = el('section', 'strip');
  private readonly tapeBody = el('div', 'tbody');
  private readonly provHead = el('div', 'prov-head');
  private readonly provBody = el('div', 'tbody');
  private readonly lagBanner = el('div', 'lagbanner hidden');
  private readonly statusLeft = el('div', 'grow');
  private readonly statusRight = el('div', 'grow');
  private readonly help = el('div', 'help');

  constructor(root: HTMLElement) {
    this.root = root;
    this.build();
  }

  /* ------------------------------------------------------------------ build */

  private build(): void {
    this.pill.append(this.pillDot, this.pillText);

    const bar = el('header', 'bar');
    const brand = el('div', 'brand');
    const mark = el('img');
    mark.src = '/mark.svg';
    mark.alt = '';
    brand.append(mark, el('span', 'word', 'KRYPTO SHESHA'), el('span', 'tag', 'A digital assets terminal'));

    const right = el('div', 'bar-right');
    right.append(
      this.stat('MODE', el('span', 'v dim', 'READ ONLY'), 'hide-sm'),
      this.stat('LICENCE', this.licenceValue, 'hide-sm'),
      this.stat('SNAPSHOT AGE', this.ageValue),
      this.pill,
      this.stat('UTC', this.clockValue),
    );
    bar.append(brand, right);

    const grid = el('main', 'grid');

    const tapePanel = el('section', 'panel tape');
    const tapeHead = el('div', 'panel-head');
    tapeHead.append(
      el('h2', undefined, 'TAPE'),
      el('span', 'sub', `${TAPE_PATH} · live socket`),
      el('span', 'right', 'bid / ask per venue, newest first'),
    );
    const tapeThead = el('div', 'thead tape-grid');
    tapeThead.append(
      el('span', 'asset', 'ASSET'),
      el('span', 'ts', 'VENUE TS'),
      el('span', undefined, 'VENUE'),
      el('span', 'col-feed', 'FEED'),
      el('span', 'num', 'BID'),
      el('span', 'num', 'ASK'),
      el('span', 'num derived col-spr', 'SPR bps'),
      el('span', 'col-lat num', 'LAT ms'),
      el('span', undefined, 'Q'),
    );
    const tapeTable = el('div', 'table');
    tapeTable.append(tapeThead, this.tapeBody);
    tapePanel.append(tapeHead, tapeTable);

    const provPanel = el('section', 'panel prov');
    const provHeadBar = el('div', 'panel-head');
    provHeadBar.append(
      el('h2', undefined, 'PROVENANCE'),
      el('span', 'sub', 'where the composite came from'),
    );
    const provTable = el('div', 'table');
    const provThead = el('div', 'thead prov-grid');
    provThead.append(
      el('span', undefined, 'VENUE'),
      el('span', undefined, 'SYMBOL'),
      el('span', 'col-vts', 'VENUE TS'),
      el('span', undefined, 'RECEIVED'),
      el('span', 'col-lat num', 'LAT'),
      el('span', undefined, 'QUAL'),
    );
    provTable.append(this.provHead, provThead, this.provBody);
    provPanel.append(provHeadBar, provTable);

    grid.append(tapePanel, provPanel);

    const status = el('footer', 'statusbar');
    status.append(this.statusLeft, this.statusRight);

    this.root.append(bar, this.lagBanner, this.strip, grid, status);
    this.buildHelp();
    this.root.append(this.help);
  }

  private stat(key: string, value: HTMLElement, extra = ''): HTMLElement {
    const box = el('div', `stat ${extra}`.trim());
    box.append(el('span', 'k', key), value);
    return box;
  }

  private buildHelp(): void {
    const card = el('div', 'help-card');
    card.append(el('h3', undefined, 'KEYS'));
    const dl = el('dl');
    const rows: Array<[string, string]> = [
      ['1 … 9', 'select asset by position'],
      ['↑ / ↓  j / k', 'move the selection'],
      ['?', 'this panel'],
      ['Esc', 'close'],
    ];
    for (const [key, meaning] of rows) {
      dl.append(el('dt', undefined, key), el('dd', undefined, meaning));
    }
    card.append(dl);
    card.append(
      el(
        'p',
        undefined,
        'Read only by construction: the engine API accepts GET only and the terminal has no order path. ' +
          'Snapshot age is measured from the engine\'s generated_at, not from when this screen received it. ' +
          'When the tape reports lag, the screen says it is behind rather than replaying a backlog.',
      ),
    );
    this.help.append(card);
    this.help.hidden = true;
  }

  /* ------------------------------------------------------------------- boot */

  start(): void {
    this.bindKeys();
    this.connect();
    window.setInterval(() => this.tick(), 200);
    window.setInterval(() => this.paint(), 500);
  }

  private connect(): void {
    this.streams.forEach((s) => s.close());
    this.streams = [
      openStream(MARKET_PATH, {
        onFrame: (frame, at) => this.onFrame(this.market, frame, at),
        onState: (state) => this.onStreamState(this.market, state),
      }),
      openStream(TAPE_PATH, {
        onFrame: (frame, at) => this.onFrame(this.tape, frame, at),
        onState: (state) => this.onStreamState(this.tape, state),
      }),
    ];
  }

  private onStreamState(feed: FeedState, state: StreamState): void {
    feed.stream = state;
    if (state.kind === 'revoked') {
      this.lastError = `seat refused: ${state.reason}`;
    }
    this.paint();
  }

  private onFrame(feed: FeedState, frame: Frame, at: number): void {
    feed.frame = frame;
    feed.receivedAtMs = at;
    feed.frames += 1;
    if (frame.lagged > 0) {
      feed.lagged = frame.lagged;
      feed.dropped += frame.lagged;
    } else {
      feed.lagged = 0;
    }
    if (feed === this.market) this.reconcileSelection();
    this.paint();
  }

  /* --------------------------------------------------------------- derived */

  private marketRows(): MarketRow[] {
    const rows = this.market.frame?.rows ?? [];
    return rows.filter(isMarket);
  }

  private tapeRowsServed(): TapeRow[] {
    const rows = (this.tape.frame?.rows ?? []).filter(isTape);
    return rows.slice().sort((a, b) => {
      const left = Date.parse(a.provenance.received_ts);
      const right = Date.parse(b.provenance.received_ts);
      if (Number.isNaN(left) || Number.isNaN(right)) return 0;
      return right - left;
    });
  }

  private assets(): string[] {
    return this.marketRows().map((r) => r.asset);
  }

  private selectedAsset(): string | null {
    const assets = this.assets();
    if (assets.length === 0) return null;
    return assets[Math.min(this.selected, assets.length - 1)] ?? null;
  }

  private reconcileSelection(): void {
    const assets = this.assets();
    if (this.selected >= assets.length) this.selected = Math.max(0, assets.length - 1);
  }

  /** The stalest of the two snapshots: the age that actually bounds what the screen shows. */
  private snapshotAgeMs(nowMs: number): number | null {
    const ages = [this.market, this.tape]
      .map((feed) => ageOf(feed.frame?.generated_at ?? null, nowMs))
      .filter((value): value is number => value !== null);
    if (ages.length === 0) return null;
    return Math.max(...ages);
  }

  private totalLagged(): number {
    return this.market.lagged + this.tape.lagged;
  }

  private licences(): string[] {
    const tags = new Set<string>();
    for (const row of [...this.marketRows(), ...this.tapeRowsServed()]) {
      const stamps = Array.isArray(row.provenance) ? row.provenance : [row.provenance];
      for (const stamp of stamps) tags.add(stamp.licence_tag);
    }
    return [...tags].sort();
  }

  /* --------------------------------------------------------------- painting */

  private tick(): void {
    const now = Date.now();
    this.clockValue.textContent = utcClock(now);
    const ageMs = this.snapshotAgeMs(now);
    this.ageValue.textContent = age(ageMs);
    this.ageValue.className = `v${ageMs !== null && ageMs > 5000 ? ' ' : ' dim'}`;
  }

  private paint(): void {
    this.paintStatus();
    this.paintStrip();
    this.paintTape();
    this.paintProvenance();
    this.paintStatusBar();
  }

  private paintStatus(): void {
    const now = Date.now();
    const ageMs = this.snapshotAgeMs(now);
    const lagged = this.totalLagged();
    const revoked = [this.market.stream, this.tape.stream].find((s) => s.kind === 'revoked');
    const live = this.market.stream.kind === 'live' && this.tape.stream.kind === 'live';

    let cls = '';
    let label = 'CONNECTING';
    if (revoked) {
      cls = 'bad';
      label = 'SEAT REFUSED';
    } else if (this.lastError) {
      cls = 'bad';
      label = 'ENGINE ERROR';
    } else if (lagged > 0) {
      cls = 'warn';
      label = 'BEHIND';
    } else if (ageMs !== null && ageMs > 5000) {
      cls = 'warn';
      label = 'STALE';
    } else if (live && ageMs !== null) {
      cls = 'live';
      label = 'LIVE';
    } else if (!live) {
      cls = 'warn';
      label = 'RECONNECTING';
    }
    this.pill.className = `pill ${cls}`.trim();
    this.pillText.textContent = label;

    if (lagged > 0) {
      this.lagBanner.className = 'lagbanner';
      this.lagBanner.replaceChildren(
        el('strong', undefined, 'TAPE BEHIND'),
        el('span', undefined, `${lagged} frame${lagged === 1 ? '' : 's'} dropped for this seat — the newest state is on screen, no backlog is being replayed`),
        el('span', 'sub', 'clears on the next frame with lag 0'),
      );
    } else {
      this.lagBanner.className = 'lagbanner hidden';
      this.lagBanner.replaceChildren();
    }
  }

  private paintStrip(): void {
    const rows = this.marketRows();
    const selected = this.selectedAsset();
    const fragment = document.createDocumentFragment();

    if (rows.length === 0) {
      const empty = el('div', 'empty', this.lastError ?? 'waiting for the engine to publish a composite');
      empty.style.padding = '12px 14px';
      fragment.append(empty);
    }

    for (const row of rows) {
      const card = el('div', 'mkt');
      card.setAttribute('role', 'button');
      card.tabIndex = 0;
      card.setAttribute('aria-selected', row.asset === selected ? 'true' : 'false');
      card.onclick = () => {
        this.selected = this.assets().indexOf(row.asset);
        this.paint();
      };

      card.append(el('span', 'sym', row.asset));
      const quality = el('span', `q ${row.degraded ? 'degraded' : row.quality}`, row.degraded ? 'DEGRADED' : row.quality.toUpperCase());
      card.append(quality);
      card.append(el('span', 'px', price(row.price)));

      const meta = el('div', 'meta');
      const disp = el('span');
      disp.append(el('span', 'k', 'DISP '), el('span', 'v derived', `${bps(row.dispersion_bps)} bps`));
      const venues = el('span');
      venues.append(el('span', 'k', 'VENUES '), el('span', 'v', String(row.provenance.length)));
      const computed = el('span', 'snap');
      computed.append(el('span', 'k', 'SNAP '), el('span', 'v', utcStamp(row.computed_at)));
      meta.append(disp, venues, computed);
      card.append(meta);

      if (row.degraded && row.degraded_reason) {
        const why = el('div', 'why', row.degraded_reason);
        why.title = row.degraded_reason;
        card.append(why);
      }
      fragment.append(card);
    }
    this.strip.replaceChildren(fragment);
  }

  private paintTape(): void {
    const rows = this.tapeRowsServed();
    const selected = this.selectedAsset();

    if (rows.length === 0) {
      if (this.tapeRows.size === 0) {
        this.tapeBody.replaceChildren(el('div', 'empty', 'no tape rows yet — the socket carries the newest state only'));
      }
      return;
    }

    for (const stale of Array.from(this.tapeBody.querySelectorAll('.empty'))) stale.remove();

    const seen = new Set<string>();
    let previous: HTMLElement | null = null;

    for (const row of rows) {
      const key = `${row.asset}|${row.venue}`;
      seen.add(key);
      let node = this.tapeRows.get(key);
      if (!node) {
        node = this.buildTapeRow();
        this.tapeRows.set(key, node);
      }
      this.updateTapeRow(node, row);
      node.classList.toggle('sel', row.asset === selected);

      // Keep served order (newest first) without rebuilding the list.
      const target: Node | null = previous ? previous.nextSibling : this.tapeBody.firstChild;
      if (node !== target) this.tapeBody.insertBefore(node, target);
      previous = node;
    }

    for (const [key, node] of this.tapeRows) {
      if (!seen.has(key)) {
        node.remove();
        this.tapeRows.delete(key);
      }
    }
  }

  private buildTapeRow(): HTMLElement {
    const row = el('div', 'trow tape-grid');
    row.append(
      el('span', 'asset'),
      el('span', 'ts'),
      el('span', 'venue'),
      el('span', 'feed col-feed'),
      el('span', 'num bid'),
      el('span', 'num ask'),
      el('span', 'num derived spr col-spr'),
      el('span', 'lat num col-lat'),
      el('span', 'q'),
    );
    return row;
  }

  private updateTapeRow(node: HTMLElement, row: TapeRow): void {
    const stamp = row.provenance.venue_ts ?? row.provenance.received_ts;
    const cells = node.children;
    const set = (index: number, value: string, title?: string): void => {
      const cell = cells[index] as HTMLElement;
      if (cell.textContent !== value) cell.textContent = value;
      if (title !== undefined) cell.title = title;
    };
    set(0, row.asset);
    set(1, utcStamp(stamp), row.provenance.venue_ts ? 'venue timestamp' : 'venue publishes no timestamp: received_ts shown');
    set(2, row.venue);
    set(3, row.provenance.feed_id, `licence ${row.provenance.licence_tag}`);
    set(4, row.bid === null ? '—' : price(row.bid));
    set(5, row.ask === null ? '—' : price(row.ask));
    set(6, bps(spreadBps(row.bid, row.ask)), 'derived from the served bid and ask');
    set(7, latency(row.provenance.latency_ms), 'received_ts - venue_ts, raw (negative means the venue clock is ahead)');
    const q = cells[8] as HTMLElement;
    const label = row.provenance.quality === 'real-time' ? 'RT' : row.provenance.quality === 'delayed' ? 'DLY' : 'CMP';
    if (q.textContent !== label) {
      q.textContent = label;
      q.className = `q ${row.provenance.quality}`;
    }
    q.title = row.provenance.quality === 'delayed' ? 'delayed: not to be read as live' : row.provenance.quality;
  }

  private paintProvenance(): void {
    const asset = this.selectedAsset();
    const row = this.marketRows().find((r) => r.asset === asset);

    if (!row) {
      this.provHead.replaceChildren(el('div', 'empty', 'no composite selected'));
      this.provBody.replaceChildren();
      this.provRows.clear();
      return;
    }

    const head = document.createDocumentFragment();
    head.append(el('div', 'prov-asset', row.asset));

    const priceLine = el('div', 'prov-price', price(row.price));
    priceLine.title = 'composite price served by the engine, not recomputed here';
    head.append(priceLine);

    const meta = el('div', 'prov-meta');
    meta.append(this.metaItem('QUALITY', row.degraded ? 'degraded' : row.quality));
    meta.append(this.metaItem('DISPERSION', `${bps(row.dispersion_bps)} bps`, true));
    meta.append(this.metaItem('VENUES', String(row.provenance.length)));
    meta.append(this.metaItem('COMPUTED', exactStamp(row.computed_at)));
    head.append(meta);

    if (row.degraded && row.degraded_reason) {
      head.append(el('div', 'prov-why', row.degraded_reason));
    }
    this.provHead.replaceChildren(head);

    const seen = new Set<string>();
    let previous: HTMLElement | null = null;
    for (const stamp of row.provenance) {
      const key = `${stamp.venue}|${stamp.venue_symbol}`;
      seen.add(key);
      let node = this.provRows.get(key);
      if (!node) {
        node = this.buildProvRow();
        this.provRows.set(key, node);
      }
      this.updateProvRow(node, stamp);
      const target: Node | null = previous ? previous.nextSibling : this.provBody.firstChild;
      if (node !== target) this.provBody.insertBefore(node, target);
      previous = node;
    }
    for (const [key, node] of this.provRows) {
      if (!seen.has(key)) {
        node.remove();
        this.provRows.delete(key);
      }
    }
  }

  private metaItem(key: string, value: string, derived = false): HTMLElement {
    const box = el('span');
    box.append(el('span', 'k', `${key} `), el('span', `v${derived ? ' derived' : ''}`, value));
    return box;
  }

  private buildProvRow(): HTMLElement {
    const row = el('div', 'trow prov-grid');
    row.append(
      el('span', 'venue'),
      el('span', 'feed'),
      el('span', 'ts col-vts'),
      el('span', 'ts'),
      el('span', 'lat num col-lat'),
      el('span', 'q'),
    );
    return row;
  }

  private updateProvRow(node: HTMLElement, stamp: MarketRow['provenance'][number]): void {
    const cells = node.children;
    const set = (index: number, value: string, title?: string): void => {
      const cell = cells[index] as HTMLElement;
      if (cell.textContent !== value) cell.textContent = value;
      if (title !== undefined) cell.title = title;
    };
    set(0, stamp.venue);
    set(1, stamp.venue_symbol, `${stamp.feed_id} · licence ${stamp.licence_tag}`);
    set(2, utcStamp(stamp.venue_ts), stamp.venue_ts ? 'venue timestamp' : 'venue publishes no timestamp');
    set(3, utcStamp(stamp.received_ts), 'received by the engine');
    set(4, latency(stamp.latency_ms), 'received_ts - venue_ts, raw');
    const q = cells[5] as HTMLElement;
    const label = stamp.quality === 'real-time' ? 'RT' : stamp.quality === 'delayed' ? 'DLY' : 'CMP';
    if (q.textContent !== label) {
      q.textContent = label;
      q.className = `q ${stamp.quality}`;
    }
    q.title = stamp.quality;
  }

  private paintStatusBar(): void {
    const now = Date.now();
    const marketAge = ageOf(this.market.frame?.generated_at ?? null, now);
    const tapeAge = ageOf(this.tape.frame?.generated_at ?? null, now);

    const left = document.createDocumentFragment();
    const add = (key: string, value: string, cls = 'v'): void => {
      const box = el('span');
      box.append(el('span', 'k', `${key} `), el('span', cls, value));
      left.append(box);
    };
    add('GENERATED', exactStamp(this.tape.frame?.generated_at ?? this.market.frame?.generated_at ?? null));
    add('MKT AGE', age(marketAge));
    add('TAPE AGE', age(tapeAge));
    const counts = el('span', 'hide-sm');
    counts.append(el('span', 'k', 'FRAMES '), el('span', 'v', `${this.market.frames}/${this.tape.frames}`), el('span', 'k', ' DROPPED '), el('span', 'v', String(this.market.dropped + this.tape.dropped)));
    left.append(counts);
    this.statusLeft.replaceChildren(left);

    const right = document.createDocumentFragment();
    const addR = (key: string, value: string, cls = 'v'): void => {
      const box = el('span');
      box.append(el('span', 'k', `${key} `), el('span', cls, value));
      right.append(box);
    };
    const engine = el('span', 'hide-sm');
    engine.append(el('span', 'k', 'ENGINE '), el('span', 'v', `${this.marketRows().length} composites · ${this.tapeRowsServed().length} quotes served`));
    right.append(engine);
    if (this.lastError) addR('LAST ERROR', this.lastError, 'err');
    const keys = el('span', 'keys');
    keys.append(el('span', 'k', 'KEYS '), el('span', 'v', '? for help'));
    right.append(keys);
    this.statusRight.replaceChildren(right);

    this.licenceValue.textContent = this.licences().join(', ') || '—';
  }

  /* ------------------------------------------------------------------ input */

  private bindKeys(): void {
    window.addEventListener('keydown', (event) => {
      if (event.key === '?' || (event.key === '/' && event.shiftKey)) {
        this.help.hidden = !this.help.hidden;
        event.preventDefault();
        return;
      }
      if (event.key === 'Escape') {
        this.help.hidden = true;
        return;
      }
      const assets = this.assets();
      if (assets.length === 0) return;
      if (event.key === 'ArrowDown' || event.key === 'j') {
        this.selected = (this.selected + 1) % assets.length;
        this.paint();
      } else if (event.key === 'ArrowUp' || event.key === 'k') {
        this.selected = (this.selected - 1 + assets.length) % assets.length;
        this.paint();
      } else if (/^[1-9]$/.test(event.key)) {
        const index = Number(event.key) - 1;
        if (index < assets.length) {
          this.selected = index;
          this.paint();
        }
      }
    });
  }

  /** Called once the first honest frame is on screen. */
  firstFrameReady(): boolean {
    return this.market.frame !== null || this.tape.frame !== null;
  }
}

const desk = new Desk(document.getElementById('app') as HTMLElement);
desk.start();

const boot = document.getElementById('boot') as HTMLElement;
const bootStatus = document.getElementById('boot-status') as HTMLElement;
const app = document.getElementById('app') as HTMLElement;

const reveal = (): void => {
  boot.classList.add('gone');
  app.hidden = false;
};

const waiter = window.setInterval(() => {
  if (desk.firstFrameReady()) {
    window.clearInterval(waiter);
    reveal();
  }
}, 120);

// If the engine is not answering, the screen still appears and says so rather
// than sitting on a splash pretending to load.
window.setTimeout(() => {
  if (app.hidden) {
    window.clearInterval(waiter);
    bootStatus.textContent = 'engine not answering — showing the desk anyway';
    window.setTimeout(reveal, 700);
  }
}, 4000);

// Keep the boot copy honest about what it is waiting for.
window.setInterval(() => {
  if (!app.hidden) return;
  bootStatus.textContent = 'connecting to engine · reading composite and tape';
}, 1500);
