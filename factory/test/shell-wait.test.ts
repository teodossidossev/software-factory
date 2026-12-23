// The guard's rule on a bare `wait` in a Bash command's own shell (src/shell-wait.ts): the forms it
// refuses, the forms that pass, and the commands it cannot follow, which pass too. Every command here
// is also given to Bash itself, with a `wait` that tells where it ran, so the table holds what Bash does.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { WAIT_REFUSAL, waitRefusal } from '../src/shell-wait.js';

// The commands of the tables, each doing nothing, and a wait that writes its shell's depth and the
// number of its operands to descriptor 9.
const PRELUDE = `exec 9>&1 >/dev/null 2>/dev/null </dev/null
pids='1 2'
a() { :; }; b() { :; }; x() { :; }; cat() { :; }; node() { :; }; grep() { :; }
wait() { echo "$BASH_SUBSHELL:$#" >&9; }
`;

// Whether Bash runs a wait without an operand in the command's own shell; undefined for a syntax error.
function bareInBash(command: string): boolean | undefined {
  if (spawnSync('bash', ['-O', 'extglob', '-n', '-c', command], { cwd: tmpdir() }).status !== 0) {
    return undefined;
  }
  const run = spawnSync('bash', ['-O', 'extglob', '-c', PRELUDE + command], { cwd: tmpdir(), encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.error, undefined, command);
  return run.stdout.split('\n').includes('0:0');
}

const REFUSED = [
  'a & b & wait',
  'for i in 1 2; do a & done; wait; cat log',
  'a & wait 2>/dev/null',
  '{ a & wait; }',
  'if x; then a & wait; fi',
  'a &\nwait',
  'a &\nwait\ncat log',
  'wait',
  '  wait  ',
  'a & wait # for both',
  'a & wait \\\n',
  'a & wait >/dev/null 2>&1',
  'a & wait &>/dev/null',
  'a & wait > >(cat)',
  'a & wait <<< x',
  'a & 2>/dev/null wait',
  'X=1 wait',
  'a & wait && cat log',
  'a & wait || cat log',
  'a && wait',
  '! wait',
  'time wait',
  'time -p wait',
  'if wait; then a; fi',
  'if ! x; then a; else wait; fi',
  'if ! x; then a; elif wait; then a; fi',
  'while wait; do break; done',
  'until wait; do a; done',
  'for i in a\ndo wait; done',
  'for i\nin a b\ndo\n  wait\ndone',
  'for ((i = 0; i < 1; i++)); do a & wait; done',
  'for ((i = 0; i < 1; i++)) { wait; }',
  'f() { a & wait; }; f',
  'f() { a & wait; }\nf',
  'f ()\n{\n  wait\n}\nf',
  'function f { wait; }; f',
  'function f() { wait; }; f',
  // Parentheses that open no subshell, or one that has ended.
  'case x in x) a & wait;; esac',
  'case x in (x) a & wait ;; esac',
  'case x in\n  y|z) a ;;\n  x) a ;;\nesac\nwait',
  'case x in x) case y in y) a;; esac;; esac; wait',
  'case x in x) wait\nesac',
  'case x in @(x|y)) a ;; esac; wait',
  'case x in y) ;; x) a ;& z) wait ;;& w) ;; esac',
  'f() { a; }; f; wait',
  'f() ( wait ); f; wait',
  // After `function <name>` an empty `()` may stand, or the body itself in parentheses.
  'function f ( : ); f & wait',
  'function f(a); f; wait',
  'function f (\n  a\n); f; wait',
  'function f ( # it\'s\n a ) >/dev/null; f; wait',
  'function f\n( a ); f; wait',
  'function f ( wait ); f; wait',
  'function f ( function g ( a & wait ); g ); f; wait',
  'function f () ( wait ); f; wait',
  'function f ( \\\n ) { wait; }; f',
  'function f (( 1 )); f & wait',
  'function f(( (1 + 2) << 1 )); f; wait',
  'function f () (( 1 )); f; wait',
  'function f ((a); a); f; wait',
  'x=$(function f ( a ); f); wait',
  '(( 1 + (2 * 3) )); wait',
  '(( 1 << 2 )); wait',
  'x=$(( (1 + 2) << 1 )); wait',
  'x=$((16#ff)); wait',
  'x=$[1 << 2]; wait',
  '( a & wait ); wait',
  '((a); a); wait',
  '((a) # it\'s\n); wait',
  'x=$((a); a); wait',
  'x=$(case x in x) a;; esac); wait',
  'x=(a ")" b); wait',
  'x=(a # it\'s\n b); wait',
  'x=(<(case x in x) a;; esac) b); wait',
  '[[ x == x && ( a == a ) ]] && wait',
  '[[ ax =~ ^(a|b)x$ ]]; wait',
  'cat <(a) >(cat); wait',
  // Quotes, comments and heredocs that have ended.
  'a "it\'s" & wait',
  'a \'"\' & wait',
  'a \\" & wait',
  'a \\\' & wait',
  'a $\'it\\\'s\' & wait',
  'a "\\"" & wait',
  'a "${x:-")"}" & wait',
  'a "${x#\'}\'}" & wait',
  'a `a \'b\'` & wait',
  'a `a \\`b\\`` & wait',
  'a "$(a "$(a ")")")" & wait',
  'a ${#x} $# & wait',
  'a # it\'s\nwait',
  'a#b & wait',
  'cat <<EOF\nit\'s\nEOF\nwait',
  'cat <<\'EOF\'\nit\'s $(\nEOF\nwait',
  'cat <<"EOF"; a\n`\nEOF\nwait',
  'cat <<-EOF\n\tit\'s\n\tEOF\nwait',
  'cat <<A <<B\nit\'s\nA\n"\nB\nwait',
  '(cat <<EOF)\nit\'s\nEOF\nwait',
  'a "$(cat <<\'EOF\'\nit\'s ) here\nEOF\n)"; wait',
  'cat <<\'EOF\'\na \\\nEOF\nwait',
  // A heredoc's delimiter as Bash reads it: its quotes removed, the quoted characters kept.
  'cat <<\'END"\'\nEND\nEND"\nwait',
  'cat <<"it\'s"\nit\'s\nwait',
  'cat <<E\\\'F\nE\'F\nwait',
  'cat <<"a\\b\\"c"\na\\b"c\nwait',
  'cat <<$\'EOF\'\ntext\nEOF\nwait',
  'cat <<$\'it\\\'s\'\nit\'s\nwait',
  'cat <<$"EOF"\nEOF\nwait',
  'cat <<E"O"\'F\'\nEOF\nwait',
  'cat <<"$\'EOF\'"\n$\'EOF\'\nwait',
  'cat <<$$\'EOF\'\n$$EOF\nwait',
  'cat <<"EO\\\nF"\nEOF\nwait',
  'cat <<\'\'\ntext\n\nwait',
  'cat <<EOF\ntext\nE\\\nOF\nwait',
  'a $$\'it\\\'; wait',
  'a "$$(a)"; wait',
  // A descriptor before the operators that take one.
  'a & wait &>>/dev/null',
  'a & wait 2>>/dev/null 3<>/dev/null 4>|/dev/null 5<&0 {fd}>/dev/null',
  `${nestedCases('echo x')}; wait`,
];

// Patterns that each hold a command substitution with the next `case`, 40 deep.
function nestedCases(innermost: string): string {
  let command = innermost;
  for (let depth = 0; depth < 40; depth += 1) {
    command = `case x in $(${command})) echo x;; esac`;
  }
  return command;
}

const PASSED = [
  'wait $pids',
  'a & wait "$!"',
  'wait -n',
  'wait %2',
  'wait ""',
  'wait --',
  'wait 2 >/dev/null',
  'wait 2>/dev/null $pids',
  'wait \\\n  $pids',
  'wait <(a)',
  '( a & b & wait )',
  '(a & wait) && cat log',
  '(\n  a &\n  wait\n)',
  'x=$(a & wait)',
  'x="$(a & wait)"',
  'x=`a & wait`',
  'cat <(a & wait)',
  'f() ( a & wait ); f',
  'function f ( a & wait ); f',
  'function f(wait); f',
  'function f () ( a & wait ); f',
  'function f ((a & wait); wait); f',
  'function f (( wait )); f',
  '((a & wait); a)',
  '( { a & wait; } )',
  '( case x in x) wait;; esac; wait )',
  '( if x; then wait; fi )',
  'echo "a & wait"',
  'echo \'a & wait\'',
  'echo "\n wait\n"',
  'echo a \\& wait',
  'ls # wait',
  '# a & wait',
  'grep wait file',
  'node x.js --wait',
  'wait-for x',
  'await',
  'wait=5',
  'x=wait',
  'x=(a\nwait\n)',
  'for wait in a; do a; done',
  'for i in wait; do a; done',
  'case wait in\n  wait) a ;;\n  a|wait) a ;;\nesac',
  'case x in (wait) a ;; esac',
  '[[ -n x && wait ]]',
  '(( wait )); a',
  'wait() { a; }; a',
  'cat <<EOF\na &\nwait\nEOF',
  'cat <<\'EOF\'\nwait\nEOF\na',
  'cat <<-EOF\n\twait\n\tEOF',
  'cat <<A <<B\nwait\nA\nwait\nB',
  'cat <<EOF\na \\\nEOF\nwait\nEOF',
  'cat <<EOF\nwait',
  'a "$(cat <<\'EOF\'\nwait\nEOF\n)"',
  'cat <<\'END"\'\nEND\nwait\nEND"',
  'cat <<\'"END"\'\nEND\nwait\n"END"',
  'cat <<"it\'s"\nits\nwait\nit\'s',
  'cat <<"a\\b"\nab\nwait\na\\b',
  'cat <<$\'EOF\'\n$EOF\nwait\nEOF',
  'cat <<\'EO\\\nF\'\nEOF\nwait',
  // Bash keeps the quotes inside the backticks: no line here ends the heredoc.
  'cat <<`a\\"b`\n`a"b`\nwait',
  'wait 123&>/dev/null',
  'wait 123&>>/dev/null',
  nestedCases('wait'),
  '',
  ' \n',
];

// Commands Bash refuses: the scan does not follow them, or finds no bare wait in them.
const BROKEN = [
  'a & wait; echo "open',
  'a & wait; echo \'open',
  'a & wait; echo `open',
  'a & wait; echo $(open',
  'a & wait; echo ${open',
  'a & wait; (a',
  'a & wait; ((1 + 2)',
  'a & wait; a)',
  'a & wait; a ;;',
  'a & wait; echo a(b)',
  'a & wait; a (b)',
  'a & wait; wait (b)',
  'a & wait; function f (a) (b)',
  'a & wait; function f (a',
  'a & wait; case x in x',
  'a & wait; case x in x) a',
  'a & wait; case x of',
  'a & wait; [[ x',
  'a & wait; a >',
  'a & wait; esac',
];

test('a bare wait in the command\'s own shell is refused with the text that says what to write', () => {
  assert.equal(WAIT_REFUSAL, 'A `wait` without a process ID never returns here: the sandbox keeps two processes of its own in the same shell. Collect the IDs of yours (`pids="$pids $!"`) and use `wait $pids`, or put your commands and the `wait` in a subshell: `( a & b & wait )`.');
  for (const command of REFUSED) {
    assert.equal(waitRefusal(command), WAIT_REFUSAL, JSON.stringify(command));
    assert.equal(bareInBash(command), true, `Bash: ${JSON.stringify(command)}`);
  }
});

test('a wait with an operand, in a shell of its own or that is no command passes', () => {
  for (const command of PASSED) {
    assert.equal(waitRefusal(command), undefined, JSON.stringify(command));
    assert.equal(bareInBash(command), false, `Bash: ${JSON.stringify(command)}`);
  }
});

test('a bare wait in a group in the background or in a pipeline is refused too: the scan does not tell their shells apart', () => {
  for (const command of ['{ a & wait; } &', 'a | wait', 'wait | a', 'wait &']) {
    assert.equal(waitRefusal(command), WAIT_REFUSAL, command);
  }
});

test('a command the scan cannot follow to its end passes, whatever comes before', () => {
  for (const command of BROKEN) {
    assert.equal(waitRefusal(command), undefined, JSON.stringify(command));
    assert.equal(bareInBash(command), undefined, `Bash: ${JSON.stringify(command)}`);
  }
});

test('the rule never throws: no command, another type, every cut of a long command, and nesting past its limits', () => {
  for (const command of [undefined, null, 5, {}, ['wait']]) {
    assert.equal(waitRefusal(command), undefined);
  }
  const all = [...REFUSED, ...PASSED, ...BROKEN].join('\n');
  for (let end = 0; end <= all.length; end += 1) {
    assert.doesNotThrow(() => waitRefusal(all.slice(0, end)));
  }
  // A scan that reads a construct again at every level never ends here.
  for (const open of ['(', '((', '$((', '$(', '${', '"$(', 'case x in x) ', 'case x in $(', '{ ', '`', '[[ ', 'x=(', '<(', 'a <<E ', 'function f ( ']) {
    // An odd number, so the last backtick stays open.
    assert.equal(waitRefusal(`wait; ${open.repeat(50_001)}`), open === '{ ' || open === 'a <<E ' ? WAIT_REFUSAL : undefined, open);
  }
});
