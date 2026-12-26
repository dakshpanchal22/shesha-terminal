/**
 * The command line.
 *
 * The bar is set by what a terminal is for: you type where you want to go and
 * what you want to see, it completes what you started, it remembers what you
 * typed, and it never makes you guess the grammar — the accepted forms are on
 * screen before you finish typing.
 *
 * It is deliberately not a search box: nothing here matches fuzzy text against a
 * document. A command either names a thing the terminal knows (an asset, a
 * screen, a layout) or it is refused, with the reason.
 */

export interface CommandLineOptions {
  /** Everything the current snapshot can be asked about, for completion. */
  candidates: () => string[];
  /** Run a command. Return a node to print, a string to print as text, or null. */
  submit: (text: string) => HTMLElement | string | null;
  /** The grammar, shown under the input so a new reader is never guessing. */
  grammar: () => string;
}

const HISTORY_KEY = 'shesha.command.history';
const HISTORY_MAX = 50;

export class CommandLine {
  private readonly root: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly output: HTMLElement;
  private readonly ghost: HTMLElement;
  private readonly grammarLine: HTMLElement;
  private history: string[] = [];
  private cursor = -1;
  private draft = '';

  constructor(private readonly options: CommandLineOptions) {
    this.root = document.createElement('div');
    this.root.className = 'cmd hidden';

    this.output = document.createElement('div');
    this.output.className = 'cmd-output';

    const bar = document.createElement('div');
    bar.className = 'cmd-bar';
    const prompt = document.createElement('span');
    prompt.className = 'cmd-prompt';
    prompt.textContent = '›';
    this.input = document.createElement('input');
    this.input.className = 'cmd-input';
    this.input.type = 'text';
    this.input.spellcheck = false;
    this.input.autocomplete = 'off';
    this.input.setAttribute('aria-label', 'command line');
    this.input.placeholder = 'type a command — help for the list';
    bar.append(prompt, this.input);

    this.ghost = document.createElement('div');
    this.ghost.className = 'cmd-ghost';

    this.grammarLine = document.createElement('div');
    this.grammarLine.className = 'cmd-grammar';

    this.root.append(this.output, this.ghost, bar, this.grammarLine);

    this.history = this.loadHistory();
    this.bind();
  }

  mount(parent: HTMLElement): void {
    parent.append(this.root);
  }

  isOpen(): boolean {
    return !this.root.classList.contains('hidden');
  }

  open(prefill = ''): void {
    this.root.classList.remove('hidden');
    this.input.value = prefill;
    this.input.focus();
    this.cursor = this.history.length;
    this.draft = prefill;
    this.updateGhost();
    this.input.setSelectionRange(prefill.length, prefill.length);
  }

  close(): void {
    this.root.classList.add('hidden');
    this.input.blur();
  }

  clear(): void {
    this.output.replaceChildren();
  }

  print(node: HTMLElement | string): void {
    const item = document.createElement('div');
    item.className = 'cmd-line';
    if (typeof node === 'string') item.textContent = node;
    else item.append(node);
    this.output.append(item);
    this.output.scrollTop = this.output.scrollHeight;
  }

  /* ------------------------------------------------------------------ input */

  private bind(): void {
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.run();
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        this.complete();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        this.walk(-1);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.walk(1);
        return;
      }
    });
    this.input.addEventListener('input', () => this.updateGhost());
  }

  private run(): void {
    const text = this.input.value.trim();
    if (text === '') {
      this.close();
      return;
    }
    this.remember(text);
    this.print(`› ${text}`);
    const result = this.options.submit(text);
    if (result !== null) this.print(result);
    this.input.value = '';
    this.updateGhost();
    this.cursor = this.history.length;
  }

  /**
   * Tab completes the token under the cursor from what the snapshot actually
   * holds, and cycles when there is more than one match, so Tab never invents a
   * name the terminal cannot resolve.
   */
  private complete(): void {
    const value = this.input.value;
    const start = value.lastIndexOf(' ', this.input.selectionStart ?? value.length) + 1;
    const end = value.indexOf(' ', start);
    const head = value.slice(0, start);
    const token = value.slice(start, end === -1 ? value.length : end);
    const tail = end === -1 ? '' : value.slice(end);

    const pool = this.options.candidates();
    const matches = token === '' ? pool : pool.filter((item) => item.toLowerCase().startsWith(token.toLowerCase()));
    if (matches.length === 0) {
      this.ghost.textContent = token === '' ? 'nothing to complete here' : `no completion for “${token}”`;
      return;
    }
    const index = matches.indexOf(token);
    const next = matches[(index + 1) % matches.length] as string;
    const completed = `${head}${next}${tail}`;
    this.input.value = completed;
    this.input.setSelectionRange(head.length + next.length, head.length + next.length);
    this.ghost.textContent = matches.length > 1 ? `${matches.length} matches — Tab again to cycle` : '';
  }

  private walk(direction: number): void {
    if (this.history.length === 0) return;
    if (this.cursor === this.history.length) this.draft = this.input.value;
    const next = this.cursor + direction;
    if (next < 0) {
      this.cursor = 0;
    } else if (next >= this.history.length) {
      this.cursor = this.history.length;
      this.input.value = this.draft;
      this.updateGhost();
      return;
    } else {
      this.cursor = next;
    }
    this.input.value = this.history[this.cursor] ?? '';
    this.input.setSelectionRange(this.input.value.length, this.input.value.length);
    this.updateGhost();
  }

  private updateGhost(): void {
    const value = this.input.value;
    const token = value.slice(value.lastIndexOf(' ') + 1);
    const pool = this.options.candidates();
    const matches = token === '' ? [] : pool.filter((item) => item.toLowerCase().startsWith(token.toLowerCase()));
    const exact = matches.length === 1 && matches[0] === token;
    if (matches.length > 0 && !exact) {
      const first = matches[0] as string;
      this.ghost.textContent = `${first.slice(token.length)}${matches.length > 1 ? `   (${matches.length} matches, Tab)` : '   (Tab)'}`;
    } else {
      this.ghost.textContent = '';
    }
    this.grammarLine.textContent = this.options.grammar();
  }

  private remember(text: string): void {
    if (this.history[this.history.length - 1] !== text) this.history.push(text);
    if (this.history.length > HISTORY_MAX) this.history = this.history.slice(-HISTORY_MAX);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(this.history));
    } catch {
      // history is a convenience; losing it is not an error worth surfacing
    }
  }

  private loadHistory(): string[] {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }
}
