#!/usr/bin/env node
// activity.mjs <from> [<to>] [--json]: the user's local work signals per day, in the local time
// zone, from <from> to <to> (YYYY-MM-DD, both included; <to> defaults to <from>). It only reads:
//   - the factory's jobs: the state changes in <state dir>/jobs/<workspace>/<job>/events.jsonl;
//   - Git: the user's own commits (author e-mail = the checkout's user.email) on every ref, and
//     the HEAD reflog, of each checkout registered in <config dir>/workspaces.json;
//   - Claude Code chats: what the user typed in interactive sessions (entrypoint "cli"), from
//     ${CLAUDE_CONFIG_DIR:-~/.claude}/projects/**/*.jsonl.
// The state and config dirs are the factory's: SF_STATE_DIR, else
// ${XDG_STATE_HOME:-~/.local/state}/software-factory; SF_CONFIG_DIR, else
// ${XDG_CONFIG_HOME:-~/.config}/software-factory. A signal counts for each ticket key found in its
// branch name, commit message, job or message; the rules file's front matter (projects) limits the
// prefixes. A commit gets the keys of every branch it was made on, also once merged, local or
// remote (branchKeys). Weight = 3 × own commits + 1 × typed messages + 1 × job state changes +
// 0.5 × reflog entries. With --json it prints {from, to, tz, days: [{date, first, last, tickets: [{key, weight,
// signals: {commits, messages, jobs, reflog}}]}]}; without, one line per day.
//
// It is also the library of propose.sh and learn.sh (runScript): the rules file and its front
// matter, the claude -p call with its fixed tool lists, and the checks of the model's answer.
// propose.sh also gives the model what each ticket's signals say (collectWork), for the comments.
// Plain Node 20+, an ES module without dependencies.
import { constants } from 'node:buffer';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const RULES_FILE = 'worklog-rules.md';

// An error whose message is the one line the user is shown.
export class WorklogError extends Error {}

// ---------------------------------------------------------------------------------------------
// The factory's directories, resolved as the factory resolves them.

export function configDir(env = process.env) {
  return env.SF_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'software-factory');
}

export function stateDir(env = process.env) {
  return env.SF_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'software-factory');
}

function worktreeRoot(env) {
  return env.SF_WORKTREE_ROOT || join(stateDir(env), 'worktrees');
}

function claudeConfigDir(env) {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

// ---------------------------------------------------------------------------------------------
// The rules file's front matter: optional `key: value` lines between two `---` lines at the top.

export const DEFAULT_SETTINGS = Object.freeze({
  atlassian_server: 'atlassian',
  calendar_tool: 'mcp__claude_ai_Google_Calendar__list_events',
  projects: null,
});

const PROJECT_PREFIX = /^[A-Z][A-Z0-9_]{0,19}$/;

// The calendar tool is allowed in a session that may write nothing, so its name after
// mcp__<server>__ must say it reads (one read word) and must not say it writes (no write word, and
// no and, or or then, which name a tool that does two things). The check reads the name only: the
// session's exact allow list, with no other tool of the calendar's server, is the real boundary.
const READ_WORDS = new Set(['list', 'search', 'get', 'find', 'fetch', 'read', 'query', 'lookup', 'view', 'show']);
const WRITE_WORDS = new Set([
  'create', 'add', 'insert', 'new', 'update', 'edit', 'patch', 'modify', 'change', 'set', 'put', 'post', 'upsert', 'save',
  'write', 'delete', 'remove', 'purge', 'clear', 'cancel', 'respond', 'reply', 'accept', 'decline', 'rsvp', 'send',
  'invite', 'forward', 'share', 'move', 'copy', 'import', 'book', 'schedule', 'subscribe', 'unsubscribe', 'mark',
  'execute', 'run', 'quick',
  'and', 'or', 'then',
]);

// The lower-case words of a tool name: split at _, at every letter-digit boundary, at lower→Upper
// and at Upper→Upper-lower (getDELETEEvent is get, delete, event); digit-only words are dropped.
function toolWords(tool) {
  return tool
    .split('_')
    .flatMap((part) => part.split(/(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .filter((word) => word !== '' && !/^[0-9]+$/.test(word))
    .map((word) => word.toLowerCase());
}

// Whether a tool name (after mcp__<server>__) says it reads and does not say it writes.
function isReadToolName(tool) {
  const words = toolWords(tool);
  return words.some((word) => READ_WORDS.has(word)) && !words.some((word) => WRITE_WORDS.has(word));
}

// The server part of an mcp__<server>__<tool> name: between mcp__ and the last __.
const toolServer = (tool) => tool.slice('mcp__'.length, tool.lastIndexOf('__'));

// Each key's check: the value it stands for, or a WorklogError naming the key and the form.
const FRONT_MATTER = {
  atlassian_server(value) {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) {
      throw new WorklogError('atlassian_server must be the name of the Atlassian MCP server: letters, digits, _ and -, such as atlassian.');
    }
    return value;
  },
  calendar_tool(value) {
    const match = /^mcp__[A-Za-z0-9_-]+__([A-Za-z0-9_]+)$/.exec(value);
    if (match === null) {
      throw new WorklogError('calendar_tool must be the full name of the calendar\'s list tool, mcp__<server>__<tool>, such as mcp__claude_ai_Google_Calendar__list_events.');
    }
    // The tool is allowed in a session that may write nothing: only a name that says it reads.
    if (!isReadToolName(match[1])) {
      throw new WorklogError(`calendar_tool must be a tool that only reads: after mcp__<server>__ a word such as list, search, get or read, and no write word such as create, update, delete or respond; got ${value}.`);
    }
    return value;
  },
  projects(value) {
    const list = /^\[(.*)\]$/.exec(value);
    const items = list === null ? [] : list[1].split(',').map((item) => item.trim());
    if (list === null || items.length === 0 || !items.every((item) => PROJECT_PREFIX.test(item))) {
      throw new WorklogError('projects must be a list of Jira project prefixes such as [ABC, XYZ]: each an upper-case letter, then up to 19 of A-Z, 0-9 and _.');
    }
    return [...new Set(items)];
  },
};
const KEYS_TEXT = 'atlassian_server, calendar_tool and projects';

// The settings of a rules file's text: DEFAULT_SETTINGS overridden by its front matter. A
// WorklogError, naming the file (name) and the key, for an unknown key, a repeated key, a line
// that is not `key: value`, an invalid value, a front matter without its closing `---`, or a
// calendar_tool of the atlassian_server.
export function parseRules(text, name = RULES_FILE) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const settings = { ...DEFAULT_SETTINGS };
  if (lines[0] !== '---') {
    return settings;
  }
  const end = lines.indexOf('---', 1);
  if (end < 0) {
    throw new WorklogError(`${name}: the front matter has no closing --- line; add one after its last key, or remove the first line.`);
  }
  const seen = new Set();
  for (let index = 1; index < end; index += 1) {
    const line = lines[index];
    if (line.trim() === '') {
      continue;
    }
    const match = /^([^:\s]+):[ \t]*(.*?)[ \t]*$/.exec(line);
    if (match === null) {
      throw new WorklogError(`${name}: front matter line ${index + 1} is not "key: value"; the keys are ${KEYS_TEXT}.`);
    }
    const [, key, value] = match;
    if (!Object.hasOwn(FRONT_MATTER, key)) {
      throw new WorklogError(`${name}: unknown front matter key "${key}"; the keys are ${KEYS_TEXT}.`);
    }
    if (seen.has(key)) {
      throw new WorklogError(`${name}: the front matter names ${key} twice; keep one.`);
    }
    seen.add(key);
    try {
      settings[key] = FRONT_MATTER[key](value);
    } catch (error) {
      throw new WorklogError(`${name}: front matter ${error.message}`);
    }
  }
  // The Atlassian server's tools are allowed separately: the calendar tool is not one of them.
  // Checked on the merged settings, so a default on either side counts.
  if (toolServer(settings.calendar_tool) === settings.atlassian_server) {
    throw new WorklogError(`${name}: front matter calendar_tool must be a tool of the calendar's server, not of atlassian_server (${settings.atlassian_server}); got ${settings.calendar_tool}.`);
  }
  return settings;
}

// The rules file of the config dir: its text and settings, or undefined when there is none.
export function readRules(env = process.env) {
  const path = join(configDir(env), RULES_FILE);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return undefined;
    }
    throw new WorklogError(`The rules file ${path} cannot be read (${error.code ?? error.message}); check its permissions.`);
  }
  return { path, text, settings: parseRules(text) };
}

// ---------------------------------------------------------------------------------------------
// Ticket keys.

const KEY = /\b[A-Z][A-Z0-9_]{1,19}-\d+\b/g;
// Prefixes that look like ticket keys but are not, when the rules name no projects.
const STOP = new Set(['UTF', 'SHA', 'ISO', 'RFC', 'CVE', 'GHSA', 'TLS', 'HTTP', 'ES', 'ECMA']);

// The ticket keys in the texts, in order of first appearance: only the projects' prefixes when
// projects is a list, else every prefix but the stop list's.
export function ticketKeys(texts, projects = null) {
  const keys = new Set();
  for (const text of texts) {
    if (typeof text !== 'string') {
      continue;
    }
    for (const [key] of text.matchAll(KEY)) {
      const prefix = key.slice(0, key.lastIndexOf('-'));
      if (projects === null ? !STOP.has(prefix) : projects.includes(prefix)) {
        keys.add(key);
      }
    }
  }
  return [...keys];
}

// ---------------------------------------------------------------------------------------------
// Dates, in the local time zone.

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// The local midnight starting the day date (YYYY-MM-DD, 0000-01-01 to 9999-12-31), or undefined
// when date is not a real day. setFullYear, unlike new Date(y, …), keeps the years 0 to 99.
export function dayStart(date) {
  const match = typeof date === 'string' ? DATE.exec(date) : null;
  if (match === null) {
    return undefined;
  }
  const [year, month, day] = match.slice(1).map(Number);
  const start = new Date(2000, 0, 1);
  start.setFullYear(year, month - 1, day);
  return start.getFullYear() === year && start.getMonth() === month - 1 && start.getDate() === day ? start : undefined;
}

const pad = (number, width = 2) => String(number).padStart(width, '0');
export const localDate = (time) => `${pad(time.getFullYear(), 4)}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
const localTime = (time) => `${pad(time.getHours())}:${pad(time.getMinutes())}`;
// The local midnight days after (before, when negative) the day of time; an invalid date past
// the range Date can hold.
export const addDays = (time, days) => {
  const next = new Date(time.getTime());
  next.setDate(next.getDate() + days);
  next.setHours(0, 0, 0, 0);
  return next;
};

// ---------------------------------------------------------------------------------------------
// Reading, never following a symbolic link into another tree.

// The names of the directories in dir; none when dir does not exist.
function subdirs(dir) {
  return entries(dir).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

function entries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return [];
    }
    throw new WorklogError(`${dir} cannot be read (${error.code ?? error.message}).`);
  }
}

// A file's text, or undefined when it does not exist.
function readText(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return undefined;
    }
    throw new WorklogError(`${path} cannot be read (${error.code ?? error.message}).`);
  }
}

// Whether the file was last changed at or after since (ms): an older file holds no signal of the range.
function changedSince(path, since) {
  try {
    return statSync(path).mtimeMs >= since;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw new WorklogError(`${path} cannot be read (${error.code ?? error.message}).`);
  }
}

// How much of a JSON Lines file is read at a time.
export const PIECE_BYTES = 64 * 1024;

// A file's lines, one after the other, holding no more than one line and one piece of the file;
// none when the file does not exist. A line longer than a string can be is left out.
function* fileLines(path) {
  const unreadable = (error) => new WorklogError(`${path} cannot be read (${error.code ?? error.message}).`);
  let file;
  try {
    file = openSync(path, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return;
    }
    throw unreadable(error);
  }
  try {
    const piece = Buffer.allocUnsafe(PIECE_BYTES);
    // Keeps the first bytes of a character that a piece cuts until the next piece brings the rest.
    const decoder = new StringDecoder('utf8');
    let line = '';
    let tooLong = false;
    const append = (part) => {
      if (tooLong || line.length + part.length > constants.MAX_STRING_LENGTH) {
        tooLong = true;
        line = '';
      } else {
        line += part;
      }
    };
    for (;;) {
      let bytes;
      try {
        bytes = readSync(file, piece, 0, PIECE_BYTES, null);
      } catch (error) {
        throw unreadable(error);
      }
      const text = bytes === 0 ? decoder.end() : decoder.write(piece.subarray(0, bytes));
      let start = 0;
      for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
        append(text.slice(start, end));
        if (!tooLong) {
          yield line;
        }
        line = '';
        tooLong = false;
        start = end + 1;
      }
      append(text.slice(start));
      if (bytes === 0) {
        break;
      }
    }
    if (!tooLong) {
      yield line;
    }
  } finally {
    closeSync(file);
  }
}

// The JSON values of the lines of a JSON Lines file that contain marker; a line that is not JSON
// (one being written, or torn by a crash) is skipped, the others still count.
function* jsonLines(path, marker) {
  for (const line of fileLines(path)) {
    if (!line.includes(marker)) {
      continue;
    }
    let value;
    try {
      value = JSON.parse(line);
    } catch { // a line being written or torn: skipped, the others still count
      continue;
    }
    if (value !== null && typeof value === 'object') {
      yield value;
    }
  }
}

const isUnder = (path, root) => {
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

// ---------------------------------------------------------------------------------------------
// The signals.

// The factory's jobs: every state change of every job directory, current and archived.
function jobSignals(env, range, add) {
  const root = join(stateDir(env), 'jobs');
  for (const workspace of subdirs(root)) {
    for (const name of subdirs(join(root, workspace))) {
      const dir = join(root, workspace, name);
      const events = join(dir, 'events.jsonl');
      if (!changedSince(events, range.start)) {
        continue;
      }
      let job = {};
      const text = readText(join(dir, 'job.json'));
      try {
        job = text === undefined ? {} : JSON.parse(text);
      } catch {
        // A job.json that is not JSON: the directory's name still names the ticket.
      }
      const ticket = typeof job.ticket === 'string' ? job.ticket : name.replace(/\.\d{8}T\d{6}Z$/, '');
      const keys = ticketKeys([ticket, job.branch], range.projects);
      for (const record of jsonLines(events, '"state"')) {
        if (record.state !== null && typeof record.state === 'object' && typeof record.state.to === 'string') {
          const from = typeof record.state.from === 'string' ? record.state.from : 'new';
          add('jobs', Date.parse(record.ts), keys, `factory job ${name} in ${workspace}: ${from} → ${record.state.to}`);
        }
      }
    }
  }
}

function git(checkout, args) {
  try {
    return execFileSync('git', ['-C', checkout, ...args], {
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Reads only: no optional lock files, no pager, no prompt.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new WorklogError('git is not on PATH: install Git, then run again.');
    }
    throw error;
  }
}

// The checkouts of the registered workspaces, each once.
function checkouts(env) {
  const path = join(configDir(env), 'workspaces.json');
  const text = readText(path);
  if (text === undefined) {
    return [];
  }
  let registry;
  try {
    registry = JSON.parse(text);
  } catch { // reported with the file's name
    throw new WorklogError(`${path} is not valid JSON; fix it on the factory's Setup page.`);
  }
  const found = new Set();
  for (const entry of Object.values(registry?.workspaces ?? {})) {
    const checkout = entry?.read_checkout;
    if (typeof checkout !== 'string' || !isAbsolute(checkout)) {
      continue;
    }
    try {
      found.add(realpathSync(checkout));
    } catch (error) {
      // A checkout that is gone holds no signal; the factory reports it on its own.
      if (error.code !== 'ENOENT') {
        throw new WorklogError(`The checkout ${checkout} cannot be read (${error.code ?? error.message}).`);
      }
    }
  }
  return [...found].sort();
}

function gitRead(checkout, args) {
  try {
    return git(checkout, args);
  } catch (error) {
    if (error instanceof WorklogError) {
      throw error;
    }
    throw new WorklogError(`git ${args[0]} failed in ${checkout}: ${firstLine(error.stderr)}`);
  }
}

const gitLines = (text) => text.split('\n').filter((line) => line !== '');

// Git's --since for `since` (Unix seconds). Git reads @<seconds> as a time only from 100000000
// (1973-03-03) on, and an earlier one as something else that leaves out every commit: from an
// earlier time, no filter (every commit; the range's own bounds still apply).
const sinceArgs = (since) => (since >= 100_000_000 ? [`--since=@${since}`] : []);

// Whether commit a is an ancestor of commit b, or b itself.
function isAncestor(checkout, a, b) {
  try {
    git(checkout, ['merge-base', '--is-ancestor', a, b]);
    return true;
  } catch (error) {
    if (error instanceof WorklogError) {
      throw error;
    }
    if (error.status === 1) {
      return false;
    }
    throw new WorklogError(`git merge-base failed in ${checkout}: ${firstLine(error.stderr)}`);
  }
}

// A ref's reflog, newest first: [{hash, at (Unix seconds), subject}]; none when it keeps no reflog.
function reflogOf(checkout, ref) {
  return gitRead(checkout, ['log', '--walk-reflogs', '--date=unix', '-z', '--format=%H%x1f%gd%x1f%gs', ref, '--'])
    .split('\0')
    .map((record) => record.split('\x1f'))
    .map(([hash, selector = '', subject = '']) => ({ hash, at: Number(/@\{(\d+)\}$/.exec(selector)?.[1]), subject }))
    .filter((entry) => /^[0-9a-f]{40,64}$/.test(entry.hash) && Number.isFinite(entry.at));
}

// When the newest entries of a ref's reflog (reflog, newest first; its newest entry at its tip)
// all hold: the time the ref came to hold, and the entry before (the ref's last position that did
// not hold), when there is one. Undefined when the ref keeps no reflog of its tip.
function arrival(reflog, tip, holds) {
  if (reflog[0]?.hash !== tip) {
    return undefined;
  }
  let index = 0;
  while (index + 1 < reflog.length && holds(reflog[index + 1].hash)) {
    index += 1;
  }
  return { at: reflog[index].at, before: reflog[index + 1]?.hash };
}

// Where a ticket branch's own commits end on a base branch (one whose name has no ticket key):
// the commit to exclude with everything it reaches, or null when the base holds nothing of its
// own before the branch and so cuts nothing.
//   - The base does not contain the branch's tip (not merged): all of the base.
//   - The branch came in with a merge commit on the base's first-parent line: what the base held
//     before that merge (the merge's first parent).
//   - Else the branch's tip lies on the base's own line, and the graph cannot tell a fast-forward
//     merge from a branch started at the base or another name for the same commit; the reflogs
//     (remote branches' too) tell by time. If the branch was at its tip before the base came to
//     contain it (a fast-forward, or a name given later), the cut is the base's last position
//     without the tip, or nothing when it never had one. If the base was there first (a branch
//     started from it) or a reflog does not tell (none kept, both moved in the same second), all
//     of the base: the branch claims nothing through it rather than the base's commits.
function baseCut(checkout, branch, base, contains, reflog) {
  if (!contains.has(base.name)) {
    return base.tip;
  }
  const line = gitLines(gitRead(checkout, ['rev-list', '--first-parent', '--ancestry-path', '--parents', `${branch.tip}..${base.tip}`, '--']));
  const merge = line.at(-1)?.split(' ') ?? [];
  if (merge.length >= 2 && merge[1] !== branch.tip) {
    return merge[1];
  }
  const between = new Set([branch.tip, ...gitLines(gitRead(checkout, ['rev-list', '--ancestry-path', `${branch.tip}..${base.tip}`, '--']))]);
  const baseCame = arrival(reflog(base.name), base.tip, (hash) => between.has(hash) || isAncestor(checkout, branch.tip, hash));
  const branchCame = arrival(reflog(branch.name), branch.tip, (hash) => hash === branch.tip);
  if (baseCame === undefined || branchCame === undefined || branchCame.at >= baseCame.at) {
    return base.tip;
  }
  return baseCame.before ?? null;
}

// The ticket keys each commit gets from the names of the branches it was made on: commit hash →
// keys. Only branches and remote branches whose tip moved since `since` (Unix seconds) count. A
// ticket branch (one whose name has a key) claims:
//   - the commits it reaches since `since` that are not its bases' own (baseCut), so a commit
//     keeps its branch's key after a merge (also a fast-forward one) and whatever other refs reach
//     it, while the base's commits from before the branch (and a new branch with no commit of its
//     own) claim nothing;
//   - for a local branch, every commit its reflog records as made on it (commit, amend, merge,
//     cherry-pick).
// Two ticket branches sharing commits (one started from the other) both claim them.
function branchKeys(checkout, since, projects) {
  const refs = gitLines(gitRead(checkout, ['for-each-ref', '--format=%(refname)%1f%(objectname)%1f%(committerdate:unix)', 'refs/heads', 'refs/remotes']))
    .map((line) => line.split('\x1f'))
    .filter(([, , date]) => Number(date) >= since)
    .map(([name, tip]) => ({ name, tip, keys: ticketKeys([name.replace(/^refs\/(heads|remotes)\//, '')], projects) }));
  const bases = refs.filter((ref) => ref.keys.length === 0);
  const reflogs = new Map();
  const reflog = (name) => {
    if (!reflogs.has(name)) {
      reflogs.set(name, reflogOf(checkout, name));
    }
    return reflogs.get(name);
  };
  const claims = new Map();
  const claim = (hash, keys) => claims.set(hash, [...new Set([...(claims.get(hash) ?? []), ...keys])]);
  for (const branch of refs.filter((ref) => ref.keys.length > 0)) {
    const contains = new Set(gitLines(gitRead(checkout, ['for-each-ref', '--format=%(refname)', '--contains', branch.tip, 'refs/heads', 'refs/remotes'])));
    const cuts = bases.map((base) => baseCut(checkout, branch, base, contains, reflog)).filter((cut) => cut !== null);
    for (const hash of gitLines(gitRead(checkout, ['rev-list', ...sinceArgs(since), branch.tip, '--not', ...cuts, '--']))) {
      claim(hash, branch.keys);
    }
    if (branch.name.startsWith('refs/heads/')) {
      for (const { hash, subject } of reflog(branch.name)) {
        if (/^(commit|cherry-pick)\b/.test(subject)) {
          claim(hash, branch.keys);
        }
      }
    }
  }
  return claims;
}

// Git: the user's own commits on every ref (by author date) and the HEAD reflog of each checkout.
function gitSignals(env, range, add) {
  for (const checkout of checkouts(env)) {
    let email = '';
    try {
      email = git(checkout, ['config', '--get', 'user.email']).trim().toLowerCase();
    } catch (error) {
      // Exit 1: no user.email, so no commit can be told to be the user's own.
      if (error.status !== 1) {
        throw new WorklogError(`git config failed in ${checkout}: ${firstLine(error.stderr)}`);
      }
    }
    if (email !== '') {
      // --since filters by committer date, which Git sets at or after the author date (a rebase or
      // an amend moves it later); the day of slack covers clocks that differ between machines.
      const since = Math.floor(range.start / 1000) - 86_400;
      const log = gitRead(checkout, ['log', '--all', ...sinceArgs(since), '-z', '--format=%ae%x1f%at%x1f%H%x1f%B']);
      const branches = branchKeys(checkout, since, range.projects);
      for (const record of log.split('\0')) {
        const [author, at, hash, ...message] = record.split('\x1f');
        if (author?.trim().toLowerCase() === email) {
          const text = message.join('\x1f');
          add('commits', Number(at) * 1000, [...new Set([...(branches.get(hash) ?? []), ...ticketKeys([text], range.projects)])], text);
        }
      }
    }
    let reflog;
    try {
      reflog = git(checkout, ['reflog', 'show', 'HEAD', '--date=unix', '-z', '--format=%gd%x1f%gs']);
    } catch (error) {
      // A checkout without a HEAD reflog (a new repository, logAllRefUpdates off) has no entries.
      if (/unknown revision|does not have any commits|bad default revision/i.test(String(error.stderr))) {
        continue;
      }
      throw new WorklogError(`git reflog failed in ${checkout}: ${firstLine(error.stderr)}`);
    }
    for (const record of reflog.split('\0')) {
      const [selector, subject = ''] = record.split('\x1f');
      const at = /@\{(\d+)\}$/.exec(selector ?? '');
      if (at === null) {
        continue;
      }
      // A checkout counts for the branch it moved to, not the one it left.
      const moved = /^checkout: moving from .* to (\S+)$/.exec(subject);
      add('reflog', Number(at[1]) * 1000, ticketKeys([moved === null ? subject : moved[1]], range.projects), subject);
    }
  }
}

// What the user typed in a transcript entry, or undefined for anything else: a subagent's
// (sidechain) entry, a tool result, a meta or summary entry, a command's output, an entry of a
// headless run (entrypoint other than cli: the factory's jobs, claude -p) or, without an
// entrypoint, one whose cwd is under the factory's worktrees.
function typedText(entry, worktrees) {
  if (entry.type !== 'user' || entry.isSidechain === true || entry.isMeta === true || entry.isCompactSummary === true || entry.toolUseResult !== undefined) {
    return undefined;
  }
  if (Object.hasOwn(entry, 'entrypoint') ? entry.entrypoint !== 'cli' : typeof entry.cwd === 'string' && isUnder(entry.cwd, worktrees)) {
    return undefined;
  }
  const content = entry.message?.content;
  let text;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content) && content.length > 0 && content.every((block) => block !== null && typeof block === 'object' && block.type !== 'tool_result')) {
    text = content.filter((block) => block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
  } else {
    return undefined;
  }
  if (/^\s*(<local-command-(stdout|stderr|caveat)>|<bash-(stdout|stderr)>|\[Request interrupted)/.test(text)) {
    return undefined;
  }
  return text;
}

function* transcripts(dir) {
  for (const entry of entries(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* transcripts(path);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      yield path;
    }
  }
}

// Claude Code chats: each message the user typed in an interactive session, once (a resumed or
// forked session repeats earlier entries under their uuid).
function chatSignals(env, range, add) {
  const worktrees = worktreeRoot(env);
  const seen = new Set();
  for (const path of transcripts(join(claudeConfigDir(env), 'projects'))) {
    if (!changedSince(path, range.start)) {
      continue;
    }
    for (const entry of jsonLines(path, '"user"')) {
      const text = typedText(entry, worktrees);
      if (text === undefined) {
        continue;
      }
      if (typeof entry.uuid === 'string') {
        if (seen.has(entry.uuid)) {
          continue;
        }
        seen.add(entry.uuid);
      }
      add('messages', Date.parse(entry.timestamp), ticketKeys([text, entry.gitBranch], range.projects), text);
    }
  }
}

const WEIGHTS = { commits: 3, messages: 1, jobs: 1, reflog: 0.5 };
// The kind of one signal in the work details, by the activity's count it adds to.
const DETAIL_KINDS = { commits: 'commit', messages: 'message', jobs: 'job', reflog: 'reflog' };
export const MAX_DETAIL = 300;

// What a signal says on one line: its whitespace collapsed and, past MAX_DETAIL characters, cut
// with a visible mark saying how much was left out.
export function brief(text) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  const chars = [...line];
  const cut = chars.length - MAX_DETAIL;
  return cut <= 0 ? line : `${chars.slice(0, MAX_DETAIL).join('')}… (${cut} more character${cut === 1 ? '' : 's'} cut)`;
}

// The activity of the days from to to (YYYY-MM-DD, both included) in the documented --json shape.
// projects: the prefixes that count as tickets, or null for every prefix but the stop list's.
export function collectActivity(options) {
  return collectWork(options).activity;
}

// The activity (collectActivity) and, for the model's comments, what each ticket's signals say:
// details = {days: [{date, tickets: [{key, signals: [{at, kind, text}]}]}]}, in the order of
// activity.days and of each day's tickets; at is the local HH:MM, kind is commit (its message),
// message (what the user typed), job (a factory job's state change) or reflog (the entry's
// subject), and text is brief() of it. Every signal of the activity is listed, none is dropped.
export function collectWork({ from, to = from, env = process.env, projects = null }) {
  const first = dayStart(from);
  const last = dayStart(to);
  if (first === undefined || last === undefined) {
    throw new WorklogError(`Dates must be real days written YYYY-MM-DD, such as 2026-03-02; got ${first === undefined ? from : to}.`);
  }
  if (last < first) {
    throw new WorklogError(`The end date ${to} is before the start date ${from}.`);
  }
  // Every day of the range is listed; only a day with a signal holds a record.
  const dates = [];
  for (let day = first; day <= last; day = addDays(day, 1)) {
    dates.push(localDate(day));
  }
  const days = new Map();
  const range = { start: first.getTime(), end: addDays(last, 1).getTime(), projects };
  const add = (kind, ms, keys, text) => {
    if (!Number.isFinite(ms) || ms < range.start || ms >= range.end) {
      return;
    }
    const date = localDate(new Date(ms));
    const day = days.get(date) ?? { times: [], tickets: new Map() };
    days.set(date, day);
    day.times.push(ms);
    for (const key of keys) {
      const ticket = day.tickets.get(key) ?? { signals: { commits: 0, messages: 0, jobs: 0, reflog: 0 }, details: [] };
      ticket.signals[kind] += 1;
      ticket.details.push({ ms, kind: DETAIL_KINDS[kind], text });
      day.tickets.set(key, ticket);
    }
  };
  jobSignals(env, range, add);
  gitSignals(env, range, add);
  chatSignals(env, range, add);
  const quiet = { times: [], tickets: new Map() };
  const sorted = dates.map((date) => ({ date, day: days.get(date) ?? quiet })).map(({ date, day }) => ({
    date,
    day,
    tickets: [...day.tickets]
      .map(([key, { signals, details }]) => ({ key, weight: Object.entries(WEIGHTS).reduce((sum, [kind, weight]) => sum + weight * signals[kind], 0), signals, details }))
      .sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key)),
  }));
  return {
    activity: {
      from,
      to,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      days: sorted.map(({ date, day, tickets }) => ({
        date,
        first: day.times.length === 0 ? null : localTime(new Date(day.times.reduce((a, b) => Math.min(a, b)))),
        last: day.times.length === 0 ? null : localTime(new Date(day.times.reduce((a, b) => Math.max(a, b)))),
        tickets: tickets.map(({ key, weight, signals }) => ({ key, weight, signals })),
      })),
    },
    details: {
      days: sorted.map(({ date, tickets }) => ({
        date,
        tickets: tickets.map(({ key, details }) => ({
          key,
          signals: details
            .sort((a, b) => a.ms - b.ms)
            .map(({ ms, kind, text }) => ({ at: localTime(new Date(ms)), kind, text: brief(text) })),
        })),
      })),
    },
  };
}

// One line per day: the date, the first and last activity, the tickets with their weights.
export function activityText(activity) {
  return activity.days.map((day) => {
    if (day.first === null) {
      return `${day.date}  no activity`;
    }
    const tickets = day.tickets.length === 0 ? 'no tickets' : day.tickets.map((ticket) => `${ticket.key} ${ticket.weight}`).join(', ');
    return `${day.date}  ${day.first}-${day.last}  ${tickets}`;
  }).join('\n');
}

// ---------------------------------------------------------------------------------------------
// The claude -p call of propose.sh and learn.sh.

// The Atlassian MCP server the session gets from the script itself, as Approve's write session
// does: a copy of ATLASSIAN_SERVER and ATLASSIAN_MCP_URL in factory/src/issue-import.ts:25-26,
// which this script cannot import.
const ATLASSIAN_SERVER = 'atlassian';
const ATLASSIAN_MCP_URL = 'https://mcp.atlassian.com/v2/mcp';

// claude's arguments: stream-json, so that the init event says which MCP servers are connected;
// no settings source (none of the user's allow rules, hooks or own MCP servers apply), dontAsk
// (whatever is not allowed is refused); the Atlassian server passed with --mcp-config when the
// rules name the default one (another name is reachable only as a claude.ai connector); only the
// calendar's list tool, the Jira search and read tools, Read, Grep and Glob allowed, and every
// write tool denied as a second line of defence.
export function claudeArgs(settings) {
  const server = `mcp__${settings.atlassian_server}__`;
  const mcpConfig = settings.atlassian_server === ATLASSIAN_SERVER
    ? ['--mcp-config', JSON.stringify({ mcpServers: { [ATLASSIAN_SERVER]: { type: 'http', url: ATLASSIAN_MCP_URL, alwaysLoad: true } } })]
    : [];
  return [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--setting-sources', '',
    '--permission-mode', 'dontAsk',
    ...mcpConfig,
    '--allowedTools', [settings.calendar_tool, `${server}searchJiraIssuesUsingJql`, `${server}executeRead`, 'Read', 'Grep', 'Glob'].join(','),
    '--disallowedTools', ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', `${server}executeWrite`, `${server}executeDestructive`].join(','),
  ];
}

const firstLine = (text) => {
  const line = String(text ?? '').split('\n').map((part) => part.trim()).find((part) => part !== '') ?? '';
  return line.length > 300 ? `${line.slice(0, 300)}… (cut)` : line || 'no message';
};

// Whether path is an existing directory (a link to one counts); false when it or a parent is missing.
function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return false;
    }
    throw new WorklogError(`${path} cannot be read (${error.code ?? error.message}).`);
  }
}

// claude's working dir: the config dir, or, while it does not exist yet (a first Learn my rules),
// the scripts' own dir, so that nothing has to be created.
export function claudeCwd(env = process.env) {
  const dir = configDir(env);
  return isDirectory(dir) ? dir : HERE;
}

// The error of a working dir claude cannot start in.
const missingCwd = (cwd) => new WorklogError(`claude cannot start: its working directory ${cwd} does not exist or is not a directory; run again.`);

// Runs claude with args in cwd, input on its stdin, and resolves with its stdout. A SIGTERM,
// SIGINT or SIGHUP to this process is passed on to claude, and the run ends once claude has.
export function runClaude(args, input, cwd) {
  return new Promise((resolvePromise, reject) => {
    // spawn reports a missing cwd as ENOENT, the same code as a missing claude: tell them apart first.
    if (!isDirectory(cwd)) {
      reject(missingCwd(cwd));
      return;
    }
    const child = spawn('claude', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let stopped;
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
    const forward = (signal) => {
      stopped = signal;
      child.kill(signal);
    };
    for (const signal of signals) {
      process.on(signal, forward);
    }
    const done = () => signals.forEach((signal) => process.off(signal, forward));
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    // claude may end before it read all of its input; its exit status says what happened.
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      done();
      if (error.code !== 'ENOENT') {
        reject(new WorklogError(`claude could not be started (${error.code ?? error.message}).`));
        return;
      }
      let cwdGone;
      try {
        cwdGone = !isDirectory(cwd);
      } catch (statError) { // the dir turned unreadable since the check: that is the reason to show
        reject(statError);
        return;
      }
      reject(cwdGone ? missingCwd(cwd) : new WorklogError('Claude Code (claude) is not on PATH: install it, sign in once with claude, then run again.'));
    });
    child.on('close', (code, signal) => {
      done();
      if (stopped !== undefined) {
        reject(new WorklogError(`Stopped by ${stopped} while claude -p was running.`));
      } else if (code !== 0) {
        reject(new WorklogError(`claude -p failed (${signal ?? `exit ${code}`}): ${firstLine(Buffer.concat(stderr).toString('utf8') || Buffer.concat(stdout).toString('utf8'))}; check that claude runs and is signed in.`));
      } else {
        resolvePromise(Buffer.concat(stdout).toString('utf8'));
      }
    });
    child.stdin.end(input);
  });
}

// The events of claude's --output-format stream-json output: one JSON object per line; an empty
// line, a line that is not JSON and a JSON value that is not an object are skipped.
function streamEvents(stdout) {
  const events = [];
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    let event;
    try {
      event = JSON.parse(line);
    } catch { // not an event: skipped
      continue;
    }
    if (event !== null && typeof event === 'object' && !Array.isArray(event)) {
      events.push(event);
    }
  }
  return events;
}

// An MCP server's name as Claude Code puts it in tool names: every character outside
// [A-Za-z0-9_-] becomes _, so the connector "claude.ai Google Calendar" is claude_ai_Google_Calendar.
const toolName = (name) => String(name).replace(/[^A-Za-z0-9_-]/g, '_');

// The status of the server name in the init event's mcp_servers: connected when one entry that
// matches name is, else the first matching entry's status, else missing (no entry, or no init event).
function serverStatus(init, name) {
  const servers = Array.isArray(init?.mcp_servers) ? init.mcp_servers : [];
  const matching = servers.filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.name === 'string' && toolName(entry.name) === name);
  if (matching.some((entry) => entry.status === 'connected')) {
    return 'connected';
  }
  const status = matching[0]?.status;
  return typeof status === 'string' && status !== '' ? status : 'missing';
}

// Fails on the first of the session's two servers that is not connected: the rules' Atlassian
// server, then the calendar's server (calendar_tool between mcp__ and the last __).
function checkServers(init, settings) {
  for (const name of [settings.atlassian_server, toolServer(settings.calendar_tool)]) {
    const status = serverStatus(init, name);
    if (status !== 'connected') {
      throw new WorklogError(`The MCP server "${name}" is not connected (${status}): sign in to it in Claude Code (/mcp in an interactive session), then run again.`);
    }
  }
}

// The JSON value of the model's answer in claude's --output-format stream-json output: the last
// result event's result, without a code fence around it, once the first init event shows the
// rules' Atlassian server and the calendar's server connected. promptPath: the prompt file the
// error message points to; settings: the rules' front matter.
export function unwrapAnswer(stdout, promptPath, settings) {
  const events = streamEvents(stdout);
  const envelope = events.findLast((event) => event.type === 'result');
  if (envelope === undefined) {
    throw new WorklogError('claude -p did not print a JSON result; update Claude Code (claude update) and run again.');
  }
  checkServers(events.find((event) => event.type === 'system' && event.subtype === 'init'), settings);
  if (typeof envelope.result !== 'string' || envelope.is_error === true || envelope.subtype !== 'success') {
    throw new WorklogError(`claude -p ended without an answer (${envelope.subtype ?? 'no result'}): ${firstLine(envelope.result)}; run again, or check that claude runs and is signed in.`);
  }
  const trimmed = envelope.result.trim();
  const fenced = /^```[A-Za-z]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed);
  try {
    return JSON.parse(fenced === null ? trimmed : fenced[1]);
  } catch (error) {
    throw new WorklogError(`The model's answer is not valid JSON (${firstLine(error.message)}); run again, and if it repeats, check ${promptPath}.`);
  }
}

// ---------------------------------------------------------------------------------------------
// The checks of the model's answer: the first problem found, or undefined when the value is valid.

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const ISSUE = /^[A-Z][A-Z0-9_]+-\d+$/;
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

// A check of one field: the problem with value (named path), or undefined.
const text = (max, min = 0) => (value, path) => {
  if (typeof value === 'string' && value.length >= min && value.length <= max) {
    return undefined;
  }
  if (max === Infinity) {
    return min > 0 ? `${path} must be a non-empty string` : `${path} must be a string`;
  }
  return `${path} must be a string of ${min > 0 ? `${min} to ` : 'up to '}${max} characters`;
};
const pattern = (regex, form) => (value, path) => (typeof value === 'string' && regex.test(value) ? undefined : `${path} must be ${form}`);
const oneOf = (...values) => (value, path) => (values.includes(value) ? undefined : `${path} must be one of ${values.join(', ')}`);
const issue = pattern(ISSUE, 'an issue key such as ABC-12');
const hhMm = pattern(HH_MM, 'a local time HH:MM');
const minutes = (value, path) => (Number.isInteger(value) && value >= 1 && value <= 720 ? undefined : `${path} must be an integer from 1 to 720`);
const kind = oneOf('task', 'meeting');

// An object with exactly the required keys and some of the optional ones, each valid.
const object = (required, optional = {}) => (value, path) => {
  if (!isObject(value)) {
    return `${path} must be an object`;
  }
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key)) {
      return `${path} has the unknown key ${JSON.stringify(key)}`;
    }
  }
  for (const [key, check] of Object.entries(required)) {
    if (!Object.hasOwn(value, key)) {
      return `${path}.${key} is missing`;
    }
    const problem = check(value[key], `${path}.${key}`);
    if (problem !== undefined) {
      return problem;
    }
  }
  for (const [key, check] of Object.entries(optional)) {
    const problem = Object.hasOwn(value, key) ? check(value[key], `${path}.${key}`) : undefined;
    if (problem !== undefined) {
      return problem;
    }
  }
  return undefined;
};
const list = (item) => (value, path) => (Array.isArray(value) ? value.map((entry, index) => item(entry, `${path}[${index}]`)).find((problem) => problem !== undefined) : `${path} must be a list`);

const ROW = { issue, minutes, comment: text(500), kind };
const proposal = (date) => object(
  {
    version: (value, path) => (value === 1 ? undefined : `${path} must be the number 1`),
    date: (value, path) => (value === date ? undefined : `${path} must be ${date}, the day asked for`),
    rows: list(object(ROW, { started: hhMm, worklog_id: text(Infinity) })),
    left_out: list(object({ label: text(200), reason: text(200) }, ROW)),
    meetings: list(object({ start: hhMm, end: hhMm, title: text(200) }, { issue, status: oneOf('logged', 'declined', 'not_logged') })),
  },
  { note: text(2000) },
);

// The first problem of a proposal for date (the contract the factory validates), or undefined.
export function checkProposal(value, date) {
  return proposal(date)(value, 'the proposal');
}

const learned = object({
  rules_markdown: text(Infinity, 1),
  evidence: list(object({ rule: text(Infinity, 1), support: text(Infinity, 1) })),
});

// The first problem of a learn answer, its draft's front matter included, or undefined.
export function checkLearn(value) {
  const problem = learned(value, 'the answer');
  if (problem !== undefined) {
    return problem;
  }
  try {
    parseRules(value.rules_markdown, 'the draft rules');
  } catch (error) {
    return error.message.replace(/\.$/, '');
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// propose.sh and learn.sh.

const PROMPTS = join(HERE, 'prompts');
const EXAMPLE = join(HERE, 'worklog-rules.example.md');

const section = (title, body) => `## ${title}\n\n${body.trim() === '' ? '(none)' : body.trim()}\n`;

async function propose(args, env) {
  if (args.length !== 1 || dayStart(args[0]) === undefined) {
    throw new WorklogError('Usage: propose.sh <YYYY-MM-DD>: give the one day to propose, such as 2026-03-02.');
  }
  const [date] = args;
  const rules = readRules(env);
  if (rules === undefined) {
    throw new WorklogError(`No rules file: copy scripts/worklog/worklog-rules.example.md to ${join(configDir(env), RULES_FILE)}, or use Learn my rules.`);
  }
  const { activity, details } = collectWork({ from: date, env, projects: rules.settings.projects });
  const weekday = dayStart(date).toLocaleDateString('en-GB', { weekday: 'long' });
  const input = [
    readFileSync(join(PROMPTS, 'propose.md'), 'utf8').trim(),
    section('The day', `${date} (${weekday}), time zone ${activity.tz}`),
    section('The rules file', rules.text),
    section('The activity (activity.mjs --json)', JSON.stringify(activity, null, 2)),
    section('What each ticket\'s signals say', JSON.stringify(details.days[0].tickets, null, 2)),
  ].join('\n\n');
  const value = unwrapAnswer(await runClaude(claudeArgs(rules.settings), input, claudeCwd(env)), 'scripts/worklog/prompts/propose.md', rules.settings);
  const problem = checkProposal(value, date);
  if (problem !== undefined) {
    throw new WorklogError(`The model's answer is not a valid proposal: ${problem}; run again, and if it repeats, check scripts/worklog/prompts/propose.md.`);
  }
  return value;
}

async function learn(args, env) {
  let weeks = 8;
  if (args.length === 2 && args[0] === '--weeks' && /^\d+$/.test(args[1]) && Number.isSafeInteger(Number(args[1])) && Number(args[1]) >= 1) {
    weeks = Number(args[1]);
  } else if (args.length !== 0) {
    throw new WorklogError('Usage: learn.sh [--weeks N]: N is the number of past weeks to learn from, a whole number from 1 up (default 8).');
  }
  // The activity's counts only: a draft of rules needs which tickets and how much, not what each
  // signal says, and weeks of typed messages would not fit the session.
  const today = dayStart(localDate(new Date()));
  const start = addDays(today, -7 * weeks);
  // Dates are written YYYY-MM-DD, so the period can start no earlier than 0000-01-01.
  if (Number.isNaN(start.getTime()) || start.getFullYear() < 0) {
    throw new WorklogError(`learn.sh: ${weeks} weeks reach back before 0000-01-01, the earliest day a date can be written as YYYY-MM-DD; give fewer weeks.`);
  }
  const from = localDate(start);
  const to = localDate(addDays(today, -1));
  const rules = readRules(env);
  const settings = rules?.settings ?? { ...DEFAULT_SETTINGS };
  const activity = collectActivity({ from, to, env, projects: settings.projects });
  const input = [
    readFileSync(join(PROMPTS, 'learn.md'), 'utf8').trim(),
    section('The period', `${weeks} weeks: ${from} to ${to}, both included; time zone ${activity.tz}`),
    section('The current rules file', rules?.text ?? ''),
    section('The template (worklog-rules.example.md)', readFileSync(EXAMPLE, 'utf8')),
    section('The activity (activity.mjs --json)', JSON.stringify(activity)),
  ].join('\n\n');
  const value = unwrapAnswer(await runClaude(claudeArgs(settings), input, claudeCwd(env)), 'scripts/worklog/prompts/learn.md', settings);
  const problem = checkLearn(value);
  if (problem !== undefined) {
    throw new WorklogError(`The model's answer is not a valid draft: ${problem}; run again, and if it repeats, check scripts/worklog/prompts/learn.md.`);
  }
  return value;
}

function activityCli(args, env) {
  const json = args.includes('--json');
  const dates = args.filter((arg) => arg !== '--json');
  if (dates.length < 1 || dates.length > 2 || dates.some((arg) => arg.startsWith('-'))) {
    throw new WorklogError('Usage: activity.mjs <from> [<to>] [--json]: dates YYYY-MM-DD, both included.');
  }
  const settings = readRules(env)?.settings ?? DEFAULT_SETTINGS;
  const activity = collectActivity({ from: dates[0], to: dates[1] ?? dates[0], env, projects: settings.projects });
  return json ? activity : activityText(activity);
}

const SCRIPTS = { propose, learn, activity: activityCli };

// Runs one of the scripts with its arguments: its output on stdout (a JSON value as one line),
// or one line on stderr and exit status 1 (2 for a usage error).
export async function runScript(name, args, env = process.env) {
  let output;
  try {
    output = await SCRIPTS[name](args, env);
  } catch (error) {
    const message = error instanceof WorklogError ? error.message : `Unexpected error: ${firstLine(error?.message ?? error)}`;
    process.stderr.write(`${message.replace(/\s*\n\s*/g, ' ')}\n`);
    return message.startsWith('Usage: ') ? 2 : 1;
  }
  process.stdout.write(`${typeof output === 'string' ? output : JSON.stringify(output)}\n`);
  return 0;
}

const isMain = (() => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch { // argv[1] is not a file (node -e): imported, not run
    return false;
  }
})();

if (isMain) {
  process.exitCode = await runScript('activity', process.argv.slice(2));
}
