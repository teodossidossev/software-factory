// The guard's rule on a Bash command with a bare `wait` (one without an operand) in the command's own
// shell. Claude Code's sandbox starts its two network proxies as background processes of the shell
// that runs the command, so such a `wait` waits for them too and the call ends only at its timeout. A
// `wait` for named processes, and one in a subshell or a command substitution, returns.
// The command is read as Bash reads it, as far as finding its commands needs: quotes, comments,
// heredocs, expansions, `case` patterns, function definitions and arithmetic. The rule refuses only
// what it has read: a command it cannot follow to its end passes.
// This module knows the command's text alone.

export const WAIT_REFUSAL = 'A `wait` without a process ID never returns here: the sandbox keeps two processes of its own in the same shell. '
  + 'Collect the IDs of yours (`pids="$pids $!"`) and use `wait $pids`, or put your commands and the `wait` in a subshell: `( a & b & wait )`.';

// Why a Bash call with this command is refused, or undefined when it passes, as a call without a
// command does. Never throws.
export function waitRefusal(command: unknown): string | undefined {
  if (typeof command !== 'string') {
    return undefined;
  }
  try {
    return new Scan(command).bareWait() ? WAIT_REFUSAL : undefined;
  } catch { // the scan cannot follow the command to its end: it passes
    return undefined;
  }
}

// The most constructs open inside each other, and the most `((` that turn out to be two subshells: a
// command past either is not followed.
const MAX_DEPTH = 200;
const MAX_REREADS = 100;

// The reserved words after which a command begins (-p: the option of `time`), and the ones that end
// a compound command.
const OPENERS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '{', '!', 'time', '-p']);
const CLOSERS = new Set(['fi', 'done', '}']);
// The characters that end a word outside quotes.
const META = /[ \t\n|&;()<>]/;
const ASSIGNMENT = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/;
// A redirection's operator, with the descriptor before it where it takes one (`&>` and `&>>` take none);
// `<(` and `>(` are process substitutions.
const REDIRECTION = /&>>?|(?:\d+|\{[A-Za-z_]\w*\})?(<<<|<<-?|<>|<&|>>|>&|>\||[<>](?!\())/y;
// The parts of a heredoc's delimiter that its quote removal changes, the ones that open an expansion,
// and `$$`, whose second `$` opens nothing.
const QUOTING = /\$\$|\\\n|(`|[$<>]\(|\$[{[])|\$?"((?:[^"\\]|\\[^])*)"|\$'((?:[^'\\]|\\[^])*)'|'([^']*)'|\\([^])/g;

// Where the scan stands in a list of commands. start: a command begins and reserved words count;
// prefixed: one begins, after an assignment or a redirection, and they do not count; args: inside a
// simple command; closed: after a compound command (or `for <name>`), where only a reserved word follows.
type Place = 'start' | 'prefixed' | 'args' | 'closed';

// What ends a list: the end of the text, a `)`, or the end of a `case` clause.
type End = 'text' | 'paren' | 'clause';

// The command cannot be followed to its end.
class Lost extends Error {}

// The line that ends a heredoc, from its delimiter as it is written: the quotes removed, the characters
// in them kept. Not followed: an expansion outside quotes, whose own quotes Bash may keep, and a `$'…'`
// with an escape other than a quote or a backslash.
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
    // Inside "…" a backslash quotes only these characters; before a line end it joins the lines.
    return double?.replace(/\\\n|\\([$`"\\])/g, '$1') ?? single ?? escaped ?? '';
  });
}

class Scan {
  private readonly text: string;
  private at = 0;
  private depth = 0;
  private rereads = 0;
  private found = false;
  // The heredocs whose bodies begin after the next line end.
  private heredocs: Array<{ delimiter: string; quoted: boolean; tabs: boolean }> = [];

  constructor(text: string) {
    this.text = text;
  }

  // Whether a bare wait stands in the command's own shell; throws Lost.
  bareWait(): boolean {
    this.list('text', true);
    return this.found;
  }

  // The commands up to the list's end. own: they run in the command's own shell.
  private list(end: End, own: boolean): void {
    let place: Place = 'start';
    // Whether the command read so far is a wait without an operand.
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
          // cases() reads it.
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

  // The place after a reserved word, with what belongs to it read; undefined for any other word.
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

  // The empty `()` of a function definition, when it follows the name. Any other `(` is left unread:
  // after `function <name>` it opens the body.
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

  // What follows `case`: the subject, `in`, and the clauses up to `esac`.
  private cases(own: boolean): void {
    this.skip();
    this.word();
    this.skip(true);
    if (this.word() !== 'in') {
      throw new Lost();
    }
    for (;;) {
      this.skip(true);
      // The pattern's first word is read once: reading it again would double the work of every `case`
      // nested in it.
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

  // What follows `[[`, up to the word `]]`: its parentheses, `<`, `>`, `&&` and `||` begin no command.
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

  // A `( … )` or `(( … ))`: the commands of a subshell, or an arithmetic expression.
  private parens(): void {
    if (!this.arithmetic()) {
      this.need('(');
      this.nested(() => this.list('paren', false));
    }
  }

  // A `(( … ))`, when one is here. A `((` whose parentheses do not close together opens two
  // subshells instead, as Bash reads it: the scan goes back to it.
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

  // The parentheses of a command or process substitution. A heredoc it leaves without a body has
  // that body after the next line end outside it.
  private substitution(): void {
    const outer = this.heredocs;
    this.heredocs = [];
    this.parens();
    this.heredocs = [...outer, ...this.heredocs];
  }

  // A redirection with its target, when one is here.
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

  // Blanks, joined lines and a comment; with lines, line ends too.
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

  // A line end, with the bodies of the heredocs opened before it. A heredoc without its delimiter runs
  // to the end of the text; in an unquoted one a backslash at a line's end joins the next line to it.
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

  // The word that begins here as it is written, quotes included and joined lines left out; '' when none does.
  private word(): string {
    const from = this.at;
    for (;;) {
      const char = this.text[this.at];
      if ((char === '<' || char === '>') && this.text[this.at + 1] === '(') {
        this.at += 1;
        this.substitution();
      } else if (char === '(' && this.at > from && /[?*+@!=]/.test(this.text[this.at - 1]!)) {
        // An array's values or an extended pattern.
        const values = this.text[this.at - 1] === '=';
        this.at += 1;
        this.matched(')', '(', values);
      } else if (char === undefined || META.test(char)) {
        return this.text.slice(from, this.at).replaceAll('\\\n', '');
      } else if (!this.take('$$')) { // outside quotes the second `$` of `$$` opens nothing
        this.unit();
      }
    }
  }

  // Everything up to the close that is not inside a quote, an expansion or an open … close pair.
  // values: an array's, where comments and process substitutions count.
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

  // One character, or the whole escape, quote or expansion that begins with it. quoted: inside "…".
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

  // What follows a `$`, when it opens something.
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

  // Up to the close, a backslash taking the character after it.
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
