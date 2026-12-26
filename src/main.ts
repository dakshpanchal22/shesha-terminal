import './styles.css';
import { fetchSnapshot, openStream, type StreamHandle, type StreamState } from './engine/client';
import { CommandLine } from './ui/command';
import { isMarket, isTape, type Frame, type MarketRow, type SeriesRow, type TapeRow } from './engine/types';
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

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
  title?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (title !== undefined) node.title = title;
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

/**
 * Asset ids come in two forms and they are not interchangeable.
 *
 *   human   BTC-USD   what a URL, a link and a screen share use, because a
 *                     slash does not survive a path or a hash
 *   machine BTC/USD   what the engine's API takes and what every served row
 *                     carries in its `asset` field
 *
 * The URL form is lossy: a machine id that contains a dash of its own would be
 * ambiguous, so conversion is by lookup against the ids the engine has actually
 * served, never by blind substitution.
 */
function toMachineAssetId(human: string, known: readonly string[]): string {
  if (known.includes(human)) return human;
  const byUrl = known.find((id) => id.replace(/\//g, '-') === human);
  return byUrl ?? human;
}

function toHumanAssetId(machine: string): string {
  return machine.replace(/\//g, '-');
}

class Desk {
  private readonly root: HTMLElement;
  private readonly market = newFeed();
  private readonly tape = newFeed();
  private lastError: string | null = null;
  private selected = 0;
  private streams: StreamHandle[] = [];
  private tapeRows = new Map<string, HTMLElement>();
  private provRows = new Map<string, HTMLElement>();
  private health: { status: string; updated_at: string; assets: number; quotes: number } | null = null;
  private healthError: string | null = null;
  private series: { asset: string | null; rows: SeriesRow[]; error: string | null; fetchedAt: number } = {
    asset: null,
    rows: [],
    error: null,
    fetchedAt: 0,
  };
  private readonly feedBody = el('div', 'tbody');
  private readonly feedRows = new Map<string, HTMLElement>();
  private readonly chartCanvas = el('canvas', 'chart-canvas');
  private readonly chartMeta = el('span', 'right', '');

  // header
  private readonly pill = el('div', 'pill');
  private readonly pillDot = el('span', 'dot');
  private readonly pillText = el('span', undefined, 'CONNECTING');
  private readonly ageValue = el('span', 'v', '—');
  private readonly clockValue = el('span', 'v', '—');
  private readonly licenceValue = el('span', 'v dim', '—');

  // strip, tables, status
  private readonly strip = el('section', 'strip');
  private readonly stripWrap = el('div', 'strip-wrap');
  private readonly grid = el('main', 'grid');
  private contractRenderedAt = 0;
  private readonly panels: Record<string, HTMLElement> = {};
  private readonly linkChip = el('button', 'link-chip');
  private command!: CommandLine;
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
    // The layout lives in the URL, so the URL is part of the screen: a desk shares
    // a screen by pasting the link, and this is the link.
    this.linkChip.type = 'button';
    this.linkChip.title = 'this layout is the link — click to copy';
    this.linkChip.onclick = () => {
      void navigator.clipboard?.writeText(location.href);
      this.linkChip.classList.add('copied');
      window.setTimeout(() => this.linkChip.classList.remove('copied'), 900);
    };
    brand.append(this.linkChip);
    // Fixture mode exists to photograph states a healthy stack never produces.
    // The tag makes sure no capture of it can be mistaken for live data.
    if (new URLSearchParams(location.search).has('fixture')) {
      brand.append(el('span', 'fixture-tag', 'FIXTURE'));
    }

    const right = el('div', 'bar-right');
    right.append(
      this.stat('MODE', el('span', 'v dim', 'READ ONLY'), 'hide-sm'),
      this.stat('LICENCE', this.licenceValue, 'hide-sm'),
      this.stat('SNAPSHOT AGE', this.ageValue),
      this.pill,
      this.stat('UTC', this.clockValue),
    );
    bar.append(brand, right);

    const grid = this.grid;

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

    const chartPanel = el('section', 'panel chart');
    const chartHead = el('div', 'panel-head');
    chartHead.append(
      el('h2', undefined, 'SERIES'),
      el('span', 'sub', 'one-minute bars from the store'),
      this.chartMeta,
    );
    const chartBody = el('div', 'chart-body');
    chartBody.append(this.chartCanvas);
    chartPanel.append(chartHead, chartBody);

    const leftColumn = el('div', 'column');
    leftColumn.append(tapePanel, chartPanel);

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

    // Feeds: one row per venue, aggregated from the tape the gateway served.
    // Nothing here is a new number; it is a count, a last-seen stamp and the
    // worst quality flag among that venue's served rows.
    const feedPanel = el('section', 'panel feeds');
    const feedHead = el('div', 'panel-head');
    feedHead.append(
      el('h2', undefined, 'FEEDS'),
      el('span', 'sub', 'one row per venue, from the tape'),
    );
    const feedThead = el('div', 'thead feed-grid');
    feedThead.append(
      el('span', undefined, 'VENUE'),
      el('span', undefined, 'FEED'),
      el('span', 'num', 'ASSETS'),
      el('span', 'col-vts', 'LAST VENUE TS'),
      el('span', 'num', 'LAT'),
      el('span', undefined, 'QUAL'),
    );
    const feedTable = el('div', 'table');
    feedTable.append(feedThead, this.feedBody);
    feedPanel.append(feedHead, feedTable);

    const rightColumn = el('div', 'column right');
    rightColumn.append(provPanel, feedPanel);

    grid.append(leftColumn, rightColumn);
    this.panels.tape = tapePanel;
    this.panels.series = chartPanel;
    this.panels.provenance = provPanel;
    this.panels.feeds = feedPanel;

    const status = el('footer', 'statusbar');
    status.append(this.statusLeft, this.statusRight);

    this.stripWrap.append(this.strip);
    this.root.append(bar, this.lagBanner, this.stripWrap, grid, status);

    this.command = new CommandLine({
      candidates: () => this.commandCandidates(),
      submit: (text) => this.runCommand(text),
      grammar: () => 'contract BTC · quote BTC · ws tape,series provenance · desk · help',
    });
    this.command.mount(this.root);

    this.bindRoutes();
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
      ['c', 'contract page for the selected asset'],
      ['w', 'workspace form of this layout, as a link'],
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

  /* ------------------------------------------------------------------ routes */

  private bindRoutes(): void {
    window.addEventListener('hashchange', () => this.applyRoute());
    this.applyRoute();
  }

  private applyRoute(): void {
    const hash = location.hash.replace(/^#/, '');
    const match = /^\/contract\/(.+)$/.exec(hash);
    if (match && match[1]) {
      const human = decodeURIComponent(match[1]);
      void this.showContract(toMachineAssetId(human, this.marketRows().map((row) => row.asset)));
      return;
    }
    if (hash.startsWith('/ws')) {
      const query = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '';
      this.showWorkspace(new URLSearchParams(query));
      return;
    }
    this.showDesk();
  }

  private openContract(asset: string): void {
    location.hash = `/contract/${encodeURIComponent(toHumanAssetId(asset))}`;
  }

  private static readonly DEFAULT_LEFT = ['tape', 'series'];
  private static readonly DEFAULT_RIGHT = ['provenance', 'feeds'];

  private showDesk(): void {
    this.stripWrap.classList.remove('collapsed');
    this.grid.classList.remove('single');
    this.renderWorkspace(Desk.DEFAULT_LEFT, Desk.DEFAULT_RIGHT);
    this.paint();
  }

  /**
   * A layout is an ordered list of panels per column, and it lives in the URL:
   *   #/ws?left=tape&right=provenance,feeds
   * The panels are the same elements the desk uses, moved into the columns the
   * link names, so there is one implementation of each panel, not one per layout.
   */
  private renderWorkspace(left: string[], right: string[]): void {
    const build = (names: string[]): HTMLElement => {
      const column = el('div', 'column');
      for (const name of names) {
        const panel = this.panels[name];
        if (panel) column.append(panel);
      }
      return column;
    };
    const leftColumn = build(left);
    const rightColumn = build(right);
    this.grid.replaceChildren(leftColumn, rightColumn);
    if (right.length === 0) {
      leftColumn.classList.add('wide');
      this.grid.classList.add('single');
    }
  }

  private showWorkspace(params: URLSearchParams): void {
    const parse = (key: string, fallback: string[]): string[] => {
      const raw = params.get(key);
      if (raw === null) return fallback;
      return raw.split(',').map((name) => name.trim()).filter((name) => name in this.panels);
    };
    this.stripWrap.classList.remove('collapsed');
    this.grid.classList.remove('single');
    this.renderWorkspace(parse('left', Desk.DEFAULT_LEFT), parse('right', Desk.DEFAULT_RIGHT));
    this.paint();
  }

  /**
   * The contract page. Its rule is stricter than the desk's: every figure carries
   * the stamp it came from, in the same row as the figure. The only two values
   * computed here are spread (from the served bid and ask) and age, and both are
   * labelled derived. A number that cannot be traced is not on the page.
   */
  private async showContract(asset: string): Promise<void> {
    this.stripWrap.classList.add('collapsed');
    this.grid.classList.add('single');
    const market = this.marketRows().find((row) => row.asset === asset);
    const quotes = this.tapeRowsServed().filter((row) => row.asset === asset);
    // This page asks for the bars it shows. It used to render whatever the desk
    // had happened to fetch, which is empty when the page is opened from a link.
    const history = await this.fetchSeries(asset);

    const panel = el('section', 'panel contract');
    const head = el('div', 'panel-head');
    head.append(
      el('h2', undefined, 'CONTRACT'),
      el('span', 'sub', asset),
      el('span', 'right', 'every figure carries its stamp'),
    );
    panel.append(head);

    const body = el('div', 'contract-body');

    if (!market) {
      body.append(el('div', 'empty', 'no composite for this asset on the current snapshot'));
      panel.append(body);
      this.grid.replaceChildren(panel);
      return;
    }

    const summary = el('div', 'contract-summary');
    const priceLine = el('div', 'contract-price', price(market.price));
    priceLine.title = 'composite price served by the engine; this screen does not recompute it';
    summary.append(el('div', 'prov-asset', market.asset), priceLine);

    const meta = el('div', 'prov-meta');
    meta.append(this.metaItem('QUALITY', market.degraded ? 'degraded' : market.quality));
    meta.append(this.metaItem('DISPERSION', `${bps(market.dispersion_bps)} bps`, true));
    meta.append(this.metaItem('VENUES', String(market.provenance.length)));
    meta.append(this.metaItem('COMPUTED', exactStamp(market.computed_at)));
    summary.append(meta);
    if (market.degraded && market.degraded_reason) {
      summary.append(el('div', 'prov-why', market.degraded_reason));
    }
    body.append(summary);

    const quoteHead = el('div', 'panel-head sub-head');
    quoteHead.append(el('h2', undefined, 'QUOTES'), el('span', 'sub', 'bid, ask and the stamp behind them'));
    body.append(quoteHead);

    const table = el('div', 'table');
    const thead = el('div', 'thead quote-grid');
    thead.append(
      el('span', undefined, 'VENUE'),
      el('span', undefined, 'FEED · SYMBOL'),
      el('span', 'num', 'BID'),
      el('span', 'num', 'ASK'),
      el('span', 'num derived', 'SPR bps'),
      el('span', undefined, 'VENUE TS'),
      el('span', undefined, 'RECEIVED'),
      el('span', 'num', 'LAT'),
      el('span', undefined, 'LIC'),
      el('span', undefined, 'Q'),
    );
    const tbody = el('div', 'tbody');
    for (const quote of quotes) {
      const row = el('div', 'trow quote-grid');
      const stamp = quote.provenance;
      row.append(
        el('span', 'venue', quote.venue),
        el('span', 'feed', `${stamp.feed_id} · ${stamp.venue_symbol}`),
        el('span', 'num', quote.bid === null ? '—' : price(quote.bid)),
        el('span', 'num', quote.ask === null ? '—' : price(quote.ask)),
        el('span', 'num derived', bps(spreadBps(quote.bid, quote.ask))),
        el('span', 'ts', utcStamp(stamp.venue_ts), stamp.venue_ts ? 'venue timestamp' : 'venue publishes none'),
        el('span', 'ts', utcStamp(stamp.received_ts)),
        el('span', 'lat num', latency(stamp.latency_ms)),
        el('span', 'lic', stamp.licence_tag),
        el('span', `q ${stamp.quality}`, stamp.quality === 'real-time' ? 'RT' : stamp.quality === 'delayed' ? 'DLY' : 'CMP'),
      );
      tbody.append(row);
    }
    if (quotes.length === 0) {
      tbody.append(el('div', 'empty', 'no quote for this asset in the current tape'));
    }
    table.append(thead, tbody);
    body.append(table);

    const contribHead = el('div', 'panel-head sub-head');
    contribHead.append(el('h2', undefined, 'COMPOSITE STAMPS'), el('span', 'sub', 'what the price was built from'));
    body.append(contribHead);
    const contrib = el('div', 'table');
    const cHead = el('div', 'thead contrib-grid');
    cHead.append(
      el('span', undefined, 'VENUE'),
      el('span', undefined, 'FEED'),
      el('span', undefined, 'VENUE TS'),
      el('span', undefined, 'RECEIVED'),
      el('span', 'num', 'LAT'),
      el('span', undefined, 'LIC'),
      el('span', undefined, 'Q'),
    );
    const cBody = el('div', 'tbody');
    for (const stamp of market.provenance) {
      const row = el('div', 'trow contrib-grid');
      row.append(
        el('span', 'venue', stamp.venue),
        el('span', 'feed', `${stamp.feed_id} · ${stamp.venue_symbol}`),
        el('span', 'ts', utcStamp(stamp.venue_ts), stamp.venue_ts ? 'venue timestamp' : 'venue publishes none'),
        el('span', 'ts', utcStamp(stamp.received_ts)),
        el('span', 'lat num', latency(stamp.latency_ms)),
        el('span', 'lic', stamp.licence_tag),
        el('span', `q ${stamp.quality}`, stamp.quality === 'real-time' ? 'RT' : stamp.quality === 'delayed' ? 'DLY' : 'CMP'),
      );
      cBody.append(row);
    }
    contrib.append(cHead, cBody);
    body.append(contrib);

    const lastBar = history.rows.filter((bar) => bar.asset === asset).at(-1);
    const historyHead = el('div', 'panel-head sub-head');
    historyHead.append(el('h2', undefined, 'HISTORY'), el('span', 'sub', 'one-minute bars from the store'));
    body.append(historyHead);
    const historyBox = el('div', 'history');
    if (lastBar) {
      const items: Array<[string, string]> = [
        ['MINUTE', lastBar.minute.replace('T', ' ')],
        ['OPEN', price(lastBar.open)],
        ['HIGH', price(lastBar.high)],
        ['LOW', price(lastBar.low)],
        ['CLOSE', price(lastBar.close)],
        ['SAMPLES', String(lastBar.samples)],
        ['SOURCE', `${lastBar.provenance.feed_id} · ${lastBar.provenance.venue_symbol}`],
        ['QUALITY', lastBar.provenance.quality],
        ['RECEIVED', exactStamp(lastBar.provenance.received_ts)],
      ];
      for (const [key, value] of items) {
        const box = el('span');
        box.append(el('span', 'k', `${key} `), el('span', 'v', value));
        historyBox.append(box);
      }
    } else if (history.error) {
      historyBox.append(el('span', 'empty err', `history fetch failed: ${history.error}`));
    } else {
      historyBox.append(
        el(
          'span',
          'empty',
          `the store answered with zero bars for ${asset} at ${exactStamp(new Date().toISOString())}`,
        ),
      );
    }
    body.append(historyBox);

    body.append(
      el(
        'div',
        'contract-note',
        'Every figure above is served by the engine with the stamp shown beside it. Two values are computed here and labelled: ' +
          'spread, from the served bid and ask, and age. A number that could not be traced to a stamp is not on this page.',
      ),
    );

    panel.append(body);
    this.grid.replaceChildren(panel);
  }

  /* --------------------------------------------------------------- commands */

  private commandCandidates(): string[] {
    const verbs = ['help', 'desk', 'contract', 'quote', 'ws', 'select', 'clear'];
    const assets = this.assets().flatMap((asset) => [asset, asset.split('/')[0] ?? asset]);
    const panels = ['tape', 'series', 'provenance', 'feeds'];
    return [...verbs, ...assets, ...panels];
  }

  private resolveAsset(token: string | undefined): string | null {
    if (!token) return null;
    const wanted = token.toUpperCase().replace('-', '/');
    const assets = this.assets();
    return (
      assets.find((asset) => asset.toUpperCase() === wanted) ??
      assets.find((asset) => asset.toUpperCase().startsWith(`${wanted}/`)) ??
      null
    );
  }

  /**
   * Commands either navigate or print. A command that prints a number prints the
   * stamp beside it, in the same row: the command line is the easiest place in a
   * terminal to lose provenance, so it is the place it is checked hardest.
   */
  private runCommand(text: string): HTMLElement | string | null {
    const tokens = text.trim().split(/\s+/);
    const verb = (tokens[0] ?? '').toLowerCase();

    if (verb === 'help') return this.commandHelp();
    if (verb === 'clear') {
      this.command.clear();
      return null;
    }
    if (verb === 'desk') {
      location.hash = '';
      return 'desk';
    }
    if (verb === 'select') {
      const asset = this.resolveAsset(tokens[1]);
      if (!asset) return `no such asset: ${tokens[1] ?? '(none)'}`;
      this.selected = this.assets().indexOf(asset);
      this.paint();
      return `selected ${asset}`;
    }
    if (verb === 'contract') {
      const asset = this.resolveAsset(tokens[1]);
      if (!asset) return `no such asset: ${tokens[1] ?? '(none)'}`;
      this.openContract(asset);
      return `contract ${asset}`;
    }
    if (verb === 'quote') {
      const asset = this.resolveAsset(tokens[1]) ?? this.selectedAsset();
      if (!asset) return 'no asset selected';
      return this.quoteOutput(asset);
    }
    if (verb === 'ws') {
      const left = (tokens[1] ?? 'tape,series').split(',').filter((name) => name in this.panels);
      const right = (tokens[2] ?? 'provenance,feeds').split(',').filter((name) => name in this.panels);
      if (left.length === 0 && right.length === 0) return 'no known panels in that layout';
      location.hash = `/ws?left=${left.join(',')}&right=${right.join(',')}`;
      return `workspace ${left.join(',')} | ${right.join(',')}`;
    }

    // A bare asset is a jump to its contract page: the shortest thing a desk types.
    const asset = this.resolveAsset(tokens[0]);
    if (asset) {
      this.openContract(asset);
      return `contract ${asset}`;
    }
    return `unknown command: ${text.trim()} — try help`;
  }

  private commandHelp(): HTMLElement {
    const list = el('div', 'cmd-help');
    const rows: Array<[string, string]> = [
      ['BTC', 'open the contract page for BTC/USD (any asset works bare)'],
      ['contract BTC', 'the same, spelled out'],
      ['quote BTC', 'the composite and every venue quote, each with its stamp'],
      ['ws tape,series provenance', 'a layout; the columns are the link'],
      ['desk', 'back to the default desk'],
      ['select ETH', 'move the selection without changing screen'],
      ['clear', 'empty this output'],
    ];
    for (const [command, meaning] of rows) {
      const row = el('div', 'cmd-help-row');
      row.append(el('span', 'cmd-help-key', command), el('span', 'cmd-help-text', meaning));
      list.append(row);
    }
    list.append(el('div', 'cmd-help-note', 'Tab completes, ↑ ↓ walk history, Esc closes.'));
    return list;
  }

  private quoteOutput(asset: string): HTMLElement | string {
    const market = this.marketRows().find((row) => row.asset === asset);
    const quotes = this.tapeRowsServed().filter((row) => row.asset === asset);
    if (!market) return `no composite for ${asset} on the current snapshot`;

    const wrap = el('div', 'cmd-quote');
    const head = el('div', 'cmd-quote-head');
    head.append(
      el('span', 'cmd-quote-asset', market.asset),
      el('span', 'cmd-quote-price', price(market.price)),
      el('span', 'cmd-quote-meta', `composite · dispersion ${bps(market.dispersion_bps)} bps · ${market.provenance.length} venues · computed ${exactStamp(market.computed_at)}`),
    );
    wrap.append(head);

    const table = el('div', 'table');
    const thead = el('div', 'thead quote-grid');
    thead.append(
      el('span', undefined, 'VENUE'),
      el('span', undefined, 'FEED · SYMBOL'),
      el('span', 'num', 'BID'),
      el('span', 'num', 'ASK'),
      el('span', 'num derived', 'SPR bps'),
      el('span', undefined, 'VENUE TS'),
      el('span', undefined, 'RECEIVED'),
      el('span', 'num', 'LAT'),
      el('span', undefined, 'LIC'),
      el('span', undefined, 'Q'),
    );
    const tbody = el('div', 'tbody');
    for (const quote of quotes) {
      const stamp = quote.provenance;
      const row = el('div', 'trow quote-grid');
      row.append(
        el('span', 'venue', quote.venue),
        el('span', 'feed', `${stamp.feed_id} · ${stamp.venue_symbol}`),
        el('span', 'num', quote.bid === null ? '—' : price(quote.bid)),
        el('span', 'num', quote.ask === null ? '—' : price(quote.ask)),
        el('span', 'num derived', bps(spreadBps(quote.bid, quote.ask))),
        el('span', 'ts', utcStamp(stamp.venue_ts), stamp.venue_ts ? 'venue timestamp' : 'venue publishes none'),
        el('span', 'ts', utcStamp(stamp.received_ts)),
        el('span', 'lat num', latency(stamp.latency_ms)),
        el('span', 'lic', stamp.licence_tag),
        el('span', `q ${stamp.quality}`, stamp.quality === 'real-time' ? 'RT' : stamp.quality === 'delayed' ? 'DLY' : 'CMP'),
      );
      tbody.append(row);
    }
    if (quotes.length === 0) tbody.append(el('div', 'empty', 'no venue quote for this asset in the current tape'));
    table.append(thead, tbody);
    wrap.append(table);
    wrap.append(
      el('div', 'cmd-quote-note', 'Spread is derived from the served bid and ask; every other figure is served with the stamp beside it.'),
    );
    return wrap;
  }

  /* ------------------------------------------------------------------- boot */

  start(): void {
    this.bindKeys();
    this.connect();
    void this.pollHealth();
    window.setInterval(() => void this.pollHealth(), 2000);
    window.setInterval(() => this.tick(), 200);
    window.addEventListener('resize', () => this.drawChart());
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

  /**
   * One place that asks the engine for bars. It reports what happened instead of
   * collapsing failure into emptiness: a caller can tell "the store has no bars"
   * from "the request did not come back", and must say which.
   */
  private async fetchSeries(asset: string): Promise<{ rows: SeriesRow[]; error: string | null }> {
    try {
      const snapshot = await fetchSnapshot(`/v1/series?asset=${encodeURIComponent(asset)}`);
      const rows = snapshot.rows.filter((row): row is SeriesRow => row.kind === 'series');
      rows.sort((a, b) => (a.minute < b.minute ? -1 : a.minute > b.minute ? 1 : 0));
      return { rows, error: null };
    } catch (error) {
      return { rows: [], error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async loadSeries(asset: string): Promise<void> {
    const { rows, error } = await this.fetchSeries(asset);
    this.series = { asset, rows, error, fetchedAt: Date.now() };
    this.drawChart();
    this.paintChartMeta();
    this.paintFeeds();
    this.paintLink();
  }

  private drawChart(): void {
    const canvas = this.chartCanvas;
    const context = canvas.getContext('2d');
    if (!context) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width === 0 || height === 0) return;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);

    const style = getComputedStyle(document.documentElement);
    const ink = style.getPropertyValue('--ink-4').trim() || '#3d4653';
    const ink2 = style.getPropertyValue('--ink-3').trim() || '#647080';
    const up = style.getPropertyValue('--up').trim() || '#4aa878';
    const down = style.getPropertyValue('--down').trim() || '#c9635c';

    const rows = this.series.rows;
    if (rows.length === 0) {
      context.fillStyle = ink2;
      context.font = '11px ui-monospace, monospace';
      const message = this.series.error ?? 'no one-minute bars in the store for this asset yet';
      context.fillText(message, 12, 24);
      return;
    }

    const padLeft = 8;
    const padRight = 64;
    const padTop = 10;
    const padBottom = 18;
    const plotWidth = width - padLeft - padRight;
    const plotHeight = height - padTop - padBottom;

    let low = Infinity;
    let high = -Infinity;
    for (const bar of rows) {
      low = Math.min(low, bar.low);
      high = Math.max(high, bar.high);
    }
    const span = high - low || Math.max(high * 0.001, 0.000001);
    const y = (value: number): number => padTop + plotHeight - ((value - low) / span) * plotHeight;

    context.strokeStyle = ink;
    context.lineWidth = 1;
    context.font = '9px ui-monospace, monospace';
    context.fillStyle = ink2;
    for (let i = 0; i <= 4; i += 1) {
      const value = low + (span * i) / 4;
      const py = Math.round(y(value)) + 0.5;
      context.beginPath();
      context.moveTo(padLeft, py);
      context.lineTo(padLeft + plotWidth, py);
      context.stroke();
      context.fillText(price(value), padLeft + plotWidth + 6, py + 3);
    }

    const slot = plotWidth / rows.length;
    const bodyWidth = Math.max(1, Math.min(9, slot * 0.62));
    rows.forEach((bar, index) => {
      const cx = padLeft + slot * (index + 0.5);
      const rising = bar.close >= bar.open;
      context.strokeStyle = rising ? up : down;
      context.fillStyle = rising ? up : down;
      context.beginPath();
      context.moveTo(Math.round(cx) + 0.5, y(bar.high));
      context.lineTo(Math.round(cx) + 0.5, y(bar.low));
      context.stroke();
      const top = y(Math.max(bar.open, bar.close));
      const bottom = y(Math.min(bar.open, bar.close));
      context.fillRect(cx - bodyWidth / 2, top, bodyWidth, Math.max(1, bottom - top));
    });

    context.fillStyle = ink2;
    const first = rows[0];
    const last = rows[rows.length - 1];
    if (first && last) {
      context.fillText(first.minute.replace('T', ' '), padLeft, height - 5);
      const label = last.minute.replace('T', ' ');
      const widthOfLabel = context.measureText(label).width;
      context.fillText(label, padLeft + plotWidth - widthOfLabel, height - 5);
    }
  }

  private paintChartMeta(): void {
    const rows = this.series.rows;
    if (rows.length === 0) {
      this.chartMeta.textContent = this.series.error ? 'series unavailable' : 'no bars yet';
      return;
    }
    const stamp = rows[rows.length - 1]?.provenance;
    const source = stamp ? `${stamp.feed_id} · ${stamp.quality}` : 'unknown source';
    this.chartMeta.textContent = `${this.series.asset ?? ''} · ${rows.length} bars · ${source}`;
    this.chartMeta.title = stamp
      ? `history from ${stamp.venue} ${stamp.venue_symbol}, quality ${stamp.quality}; series rows carry a receipt stamp, not a venue timestamp`
      : '';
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
    // Delivered order is the contract's order: the engine sorts on each venue's
    // exchange timestamp where it publishes one, and on receipt time otherwise.
    // Only the engine can do that, because only it holds the venue clock, so the
    // screen does not re-sort. Freshness is read from the quality field, never
    // inferred from a row's position.
    return (this.tape.frame?.rows ?? []).filter(isTape);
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

  /**
   * /v1/health is a pass-through, not a row, so it carries no provenance. Its
   * updated_at is the engine's own last cycle: that is how the screen tells an
   * engine that has stopped refreshing from a socket of ours that dropped.
   */
  private async pollHealth(): Promise<void> {
    try {
      const response = await fetch('/v1/health', { cache: 'no-store', headers: { Accept: 'application/json' } });
      const body = await response.text();
      if (!response.ok) throw new Error(`${response.status} ${body}`);
      const parsed = JSON.parse(body) as { status?: string; updated_at?: string; assets?: number; quotes?: number };
      if (typeof parsed.updated_at !== 'string') throw new Error('health payload has no updated_at');
      this.health = {
        status: parsed.status ?? 'unknown',
        updated_at: parsed.updated_at,
        assets: parsed.assets ?? 0,
        quotes: parsed.quotes ?? 0,
      };
      this.healthError = null;
    } catch (error) {
      this.health = null;
      this.healthError = String(error);
    }
  }

  private ensureSeries(): void {
    const asset = this.selectedAsset();
    if (!asset) return;
    if (this.series.asset !== asset || Date.now() - this.series.fetchedAt > 60_000) {
      void this.loadSeries(asset);
    }
  }

  private tick(): void {
    this.ensureSeries();
    // The contract page is a snapshot of live state, so it refreshes itself; the
    // scroll position is kept so a reader is not thrown to the top every 2s.
    if (location.hash.startsWith('#/contract/') && Date.now() - this.contractRenderedAt > 2000) {
      const scroller = this.grid.querySelector('.contract-body');
      const top = scroller?.scrollTop ?? 0;
      this.applyRoute();
      const next = this.grid.querySelector('.contract-body');
      if (next) next.scrollTop = top;
      this.contractRenderedAt = Date.now();
    }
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
    this.paintChartMeta();
    this.paintFeeds();
    this.paintLink();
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
    } else if (this.healthError) {
      cls = 'bad';
      label = 'ENGINE DOWN';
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
        void this.loadSeries(row.asset);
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

  private paintFeeds(): void {
    const byVenue = new Map<string, TapeRow[]>();
    for (const row of this.tapeRowsServed()) {
      const list = byVenue.get(row.venue) ?? [];
      list.push(row);
      byVenue.set(row.venue, list);
    }

    if (byVenue.size === 0) {
      if (this.feedRows.size === 0) {
        this.feedBody.replaceChildren(el('div', 'empty', 'no venue has reported yet'));
      }
      return;
    }
    for (const stale of Array.from(this.feedBody.querySelectorAll('.empty'))) stale.remove();

    const seen = new Set<string>();
    let previous: HTMLElement | null = null;
    for (const [venue, rows] of byVenue) {
      seen.add(venue);
      let node = this.feedRows.get(venue);
      if (!node) {
        node = el('div', 'trow feed-grid');
        node.append(
          el('span', 'venue'),
          el('span', 'feed'),
          el('span', 'num'),
          el('span', 'ts col-vts'),
          el('span', 'num'),
          el('span', 'q'),
        );
        this.feedRows.set(venue, node);
      }

      const newest = rows.reduce((best, row) =>
        Date.parse(row.provenance.received_ts) > Date.parse(best.provenance.received_ts) ? row : best,
      );
      const delayed = rows.some((row) => row.provenance.quality !== 'real-time');
      const cells = node.children;
      const set = (index: number, value: string, title?: string): void => {
        const cell = cells[index] as HTMLElement;
        if (cell.textContent !== value) cell.textContent = value;
        if (title !== undefined) cell.title = title;
      };
      set(0, venue);
      set(1, newest.provenance.feed_id);
      set(2, String(new Set(rows.map((row) => row.asset)).size));
      set(3, utcStamp(newest.provenance.venue_ts), newest.provenance.venue_ts ? 'venue timestamp' : 'venue publishes none');
      set(4, latency(newest.provenance.latency_ms));
      const quality = delayed ? 'delayed' : 'real-time';
      const label = delayed ? 'DLY' : 'RT';
      const cell = cells[5] as HTMLElement;
      if (cell.textContent !== label) {
        cell.textContent = label;
        cell.className = `q ${quality}`;
      }

      const target: Node | null = previous ? previous.nextSibling : this.feedBody.firstChild;
      if (node !== target) this.feedBody.insertBefore(node, target);
      previous = node;
    }
    for (const [venue, node] of this.feedRows) {
      if (!seen.has(venue)) {
        node.remove();
        this.feedRows.delete(venue);
      }
    }
  }

  private paintLink(): void {
    const hash = location.hash || '#/desk';
    if (this.linkChip.textContent !== hash) this.linkChip.textContent = hash;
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
    if (this.health) {
      const engineAge = ageOf(this.health.updated_at, now);
      const stale = engineAge !== null && engineAge > 5000;
      engine.append(
        el('span', 'k', 'ENGINE '),
        el('span', 'v', `${this.health.status} · ${this.health.assets} assets · ${this.health.quotes} quotes · updated `),
        el('span', stale ? 'err' : 'v', age(engineAge)),
      );
    } else {
      engine.append(el('span', 'k', 'ENGINE '), el('span', 'err', this.healthError ?? 'unknown'));
    }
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
        if (location.hash) location.hash = '';
        return;
      }
      if ((event.key === 'k' && (event.metaKey || event.ctrlKey)) || event.key === '/') {
        event.preventDefault();
        this.command.open();
        return;
      }
      // A terminal takes typing from anywhere: a printable character opens the
      // command line with that character already there.
      const target = event.target as HTMLElement | null;
      const typingElsewhere = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
      if (!typingElsewhere && event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        this.command.open(event.key);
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
