// Scan for waits without operands in the command's shell. Claude Code runs its sandbox proxies
// there, so a bare wait can hang until timeout. Refuse only after the scan reaches the end.

export const WAIT_REFUSAL = 'A `wait` without a process ID never returns here: the sandbox keeps two processes of its own in the same shell. '
  + 'Collect the IDs of yours (`pids="$pids $!"`) and use `wait $pids`, or put your commands and the `wait` in a subshell: `( a & b & wait )`.';

// Never throws.
export function waitRefusal(command: unknown): string | undefined {
  if (typeof command !== 'string') {
    return undefined;
  }
  try {
    return new Scan(command).bareWait() ? WAIT_REFUSAL : undefined;
  } catch { // An incomplete scan lets the command pass.
    return undefined;
  }
}

// Cap nesting throughout the scan and retries when arithmetic falls back to two subshells.
const MAX_DEPTH = 200;
const MAX_REREADS = 100;

// Treat -p as an opener for `time -p`.
const OPENERS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '{', '!', 'time', '-p']);
const CLOSERS = new Set(['fi', 'done', '}']);
const META = /[ \t\n|&;()<>]/;
const ASSIGNMENT = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/;
// Match optional descriptors but leave process substitutions for the word scanner.
const REDIRECTION = /&>>?|(?:\d+|\{[A-Za-z_]\w*\})?(<<<|<<-?|<>|<&|>>|>&|>\||[<>](?!\())/y;
const QUOTING = /\$\$|\\\n|(`|[$<>]\(|\$[{[])|\$?"((?:[^"\\]|\\[^])*)"|\$'((?:[^'\\]|\\[^])*)'|'([^']*)'|\\([^])/g;

// A leading assignment or redirection makes the command name lose its reserved meaning.
type Place = 'start' | 'prefixed' | 'args' | 'closed';

type End = 'text' | 'paren' | 'clause';

class Lost extends Error {}

// Give up on unquoted expansions in the delimiter. Bash may keep their inner quotes.
// Unsupported ANSI-C escapes also stop the scan.
function unquoted(delimiter: string): string {
  return delimiter.replace(QUOTING, (part: string, opens?: string, double?: string, ansi?: string, single?: string, escaped?: string) => {
    if (part === '$$') {
      return part;
    }
    if (opens !== undefined || (ansi !== undefined && /\\[^'"\\]/.test(ansi.replace(/\\\\/g, '')))) {
      throw new Lost();
    }
    if (ansi !== undefined) {
      return ansi.replace(/\\([^])/g, '$1');
    }
    return double?.replace(/\\\n|\\([$`"\\])/g, '$1') ?? single ?? escaped ?? '';
  });
}

class Scan {
  private readonly text: string;
  private at = 0;
  private depth = 0;
  private rereads = 0;
  private found = false;
  private heredocs: Array<{ delimiter: string; quoted: boolean; tabs: boolean }> = [];

  constructor(text: string) {
    this.text = text;
  }

  bareWait(): boolean {
    this.list('text', true);
    return this.found;
  }

  // The own flag lets bare waits count only in the shell that runs the sandbox proxies.
  private list(end: End, own: boolean): void {
    let place: Place = 'start';
    let bare = false;
    for (;;) {
      this.skip();
      if (this.redirection()) {
        place = place === 'start' ? 'prefixed' : place;
        continue;
      }
      const char = this.text[this.at];
      if (char === undefined || /[\n;&|)]/.test(char)) {
        this.found ||= bare && own;
        bare = false;
        place = 'start';
        const ends: End | undefined = char === undefined ? 'text' : char === ')' ? 'paren' : /^;[;&]/.test(this.text.slice(this.at, this.at + 2)) ? 'clause' : undefined;
        if (char === '\n') {
          this.lineEnd();
        } else {
          this.at += ends === 'clause' ? (this.text.startsWith(';;&', this.at) ? 3 : 2) : 1;
        }
        if (ends === end) {
          return;
        }
        if (ends !== undefined) {
          throw new Lost();
        }
      } else if (char === '(') {
        if (place !== 'start') {
          throw new Lost();
        }
        this.parens();
        place = 'closed';
      } else {
        const begins: boolean = place === 'start' || place === 'prefixed';
        const reserves: boolean = place === 'start' || place === 'closed';
        const from = this.at;
        const word = this.word();
        if (reserves && word === 'esac') {
          if (end !== 'clause') {
            throw new Lost();
          }
          // Leave esac for cases() when the last clause has no terminator.
          this.at = from;
          return;
        }
        const next: Place | undefined = reserves ? this.reserved(word, own) : undefined;
        if (next !== undefined) {
          place = next;
        } else if (begins && ASSIGNMENT.test(word)) {
          place = 'prefixed';
        } else if (begins && this.parameterless()) {
          place = 'start';
        } else {
          bare = begins && word === 'wait';
          place = 'args';
        }
      }
    }
  }

  private reserved(word: string, own: boolean): Place | undefined {
    if (OPENERS.has(word)) {
      return 'start';
    }
    if (CLOSERS.has(word)) {
      return 'closed';
    }
    switch (word) {
      case 'for':
      case 'select':
        this.skip();
        if (!this.arithmetic()) {
          this.word();
        }
        return 'closed';
      case 'function':
        this.skip();
        this.word();
        this.parameterless();
        return 'start';
      case 'case':
        this.nested(() => this.cases(own));
        return 'closed';
      case '[[':
        this.condition();
        return 'closed';
      default:
        return undefined;
    }
  }

  // Only consume empty (). The ( after function <name> can start a subshell body.
  private parameterless(): boolean {
    const from = this.at;
    this.skip();
    if (this.take('(')) {
      this.skip();
      if (this.take(')')) {
        return true;
      }
    }
    this.at = from;
    return false;
  }

  private cases(own: boolean): void {
    this.skip();
    this.word();
    this.skip(true);
    if (this.word() !== 'in') {
      throw new Lost();
    }
    for (;;) {
      this.skip(true);
      // Rereading the first pattern word would double the work at each nested case.
      const first = this.word();
      if (first === 'esac') {
        return;
      }
      if (first === '') {
        this.take('(');
      }
      this.matched(')', '(');
      this.list('clause', own);
    }
  }

  // Operators inside [[ ]] belong to the condition.
  private condition(): void {
    for (;;) {
      this.skip(true);
      const from = this.at;
      if (this.word() === ']]') {
        return;
      }
      if (this.at === from) {
        this.unit();
      }
    }
  }

  private parens(): void {
    if (!this.arithmetic()) {
      this.need('(');
      this.nested(() => this.list('paren', false));
    }
  }

  // If arithmetic parsing fails, rewind to try (( as two subshells.
  private arithmetic(): boolean {
    const { at, depth, heredocs } = this;
    if (!this.take('((')) {
      return false;
    }
    this.heredocs = [];
    try {
      this.matched(')', '(');
      this.need(')');
      this.heredocs = heredocs;
      return true;
    } catch (error) {
      this.rereads += 1;
      if (this.rereads > MAX_REREADS) {
        throw error;
      }
      Object.assign(this, { at, depth, heredocs });
      return false;
    }
  }

  // Keep the outer heredocs separate. Carry any unread inner bodies to the next outer newline.
  private substitution(): void {
    const outer = this.heredocs;
    this.heredocs = [];
    this.parens();
    this.heredocs = [...outer, ...this.heredocs];
  }

  private redirection(): boolean {
    REDIRECTION.lastIndex = this.at;
    const operator = REDIRECTION.exec(this.text);
    if (operator === null) {
      return false;
    }
    this.at = REDIRECTION.lastIndex;
    this.skip();
    const from = this.at;
    const target = this.word();
    if (target === '') {
      throw new Lost();
    }
    if (operator[1] === '<<' || operator[1] === '<<-') {
      this.heredocs.push({ delimiter: unquoted(this.text.slice(from, this.at)), quoted: /['"\\]/.test(target), tabs: operator[1] === '<<-' });
    }
    return true;
  }

  private skip(lines = false): void {
    for (;;) {
      const char = this.text[this.at];
      if (char === ' ' || char === '\t') {
        this.at += 1;
      } else if (char === '#') {
        this.toLineEnd();
      } else if (lines && char === '\n') {
        this.lineEnd();
      } else if (!this.take('\\\n')) {
        return;
      }
    }
  }

  private toLineEnd(): void {
    const end = this.text.indexOf('\n', this.at);
    this.at = end < 0 ? this.text.length : end;
  }

  // Consume pending heredocs at a newline. With an unquoted delimiter, join escaped newlines.
  // A missing closing delimiter makes the rest of the text part of the heredoc.
  private lineEnd(): void {
    this.at += 1;
    for (const { delimiter, quoted, tabs } of this.heredocs.splice(0)) {
      for (let line = '', ended = false; !ended && this.at < this.text.length;) {
        const from = this.at;
        this.toLineEnd();
        const part = this.text.slice(from, this.at);
        this.at += 1;
        let slashes = 0;
        while (part.at(-1 - slashes) === '\\') {
          slashes += 1;
        }
        if (!quoted && slashes % 2 === 1) {
          line += part.slice(0, -1);
        } else {
          line += part;
          ended = (tabs ? line.replace(/^\t+/, '') : line) === delimiter;
          line = '';
        }
      }
    }
  }

  // Keep quotes so the scan can distinguish reserved words from quoted words.
  private word(): string {
    const from = this.at;
    for (;;) {
      const char = this.text[this.at];
      if ((char === '<' || char === '>') && this.text[this.at + 1] === '(') {
        this.at += 1;
        this.substitution();
      } else if (char === '(' && this.at > from && /[?*+@!=]/.test(this.text[this.at - 1]!)) {
        // Recognize array values and extended patterns.
        const values = this.text[this.at - 1] === '=';
        this.at += 1;
        this.matched(')', '(', values);
      } else if (char === undefined || META.test(char)) {
        return this.text.slice(from, this.at).replaceAll('\\\n', '');
      } else if (!this.take('$$')) { // The second dollar in $$ cannot start an expansion.
        this.unit();
      }
    }
  }

  // Inside array values, recognize comments and process substitutions.
  private matched(close: string, open?: string, values = false): void {
    this.nested(() => {
      for (let inside = 0; ;) {
        const char = this.text[this.at];
        if (char === close) {
          this.at += 1;
          if (inside === 0) {
            return;
          }
          inside -= 1;
        } else if (char === open && char !== undefined) {
          this.at += 1;
          inside += 1;
        } else if (values && char === '#' && META.test(this.text[this.at - 1]!)) {
          this.toLineEnd();
        } else if (values && (char === '<' || char === '>') && this.text[this.at + 1] === '(') {
          this.at += 1;
          this.substitution();
        } else {
          this.unit();
        }
      }
    });
  }

  private unit(quoted = false): void {
    const char = this.text[this.at];
    if (char === undefined) {
      throw new Lost();
    }
    this.at += char === '\\' ? 2 : 1;
    if (char === '$') {
      this.expansion(quoted);
    } else if (char === '`') {
      this.escaped('`');
    } else if (char === "'" && !quoted) {
      const end = this.text.indexOf("'", this.at);
      if (end < 0) {
        throw new Lost();
      }
      this.at = end + 1;
    } else if (char === '"') {
      this.nested(() => {
        while (!this.take('"')) {
          this.unit(true);
        }
      });
    }
  }

  private expansion(quoted: boolean): void {
    if (this.text[this.at] === '(') {
      this.substitution();
    } else if (this.take('{')) {
      this.matched('}');
    } else if (this.take('[')) {
      this.matched(']', '[');
    } else if (!quoted && this.take("'")) {
      this.escaped("'");
    }
  }

  private escaped(close: string): void {
    while (!this.take(close)) {
      if (this.at >= this.text.length) {
        throw new Lost();
      }
      this.at += this.text[this.at] === '\\' ? 2 : 1;
    }
  }

  private nested(read: () => void): void {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) {
      throw new Lost();
    }
    read();
    this.depth -= 1;
  }

  private take(token: string): boolean {
    const here = this.text.startsWith(token, this.at);
    this.at += here ? token.length : 0;
    return here;
  }

  private need(token: string): void {
    if (!this.take(token)) {
      throw new Lost();
    }
  }
}
