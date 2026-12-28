// job-screens.js, job details, Changes, merge request drafts, and Stream entries.
'use strict';

// Read .message across realms, including errors from the test harness.
const errorMessage = (error: unknown): string => String(isRecord(error) ? error.message : undefined);

// Server payload types are trusted here. Readers check fields the server can omit.
function payload<T>(text: string): T {
  return JSON.parse(text) as T;
}

// Use tag names so the check works with the test DOM.
function isTag<K extends keyof HTMLElementTagNameMap>(node: Element | null, tag: K): node is HTMLElementTagNameMap[K] {
  return node !== null && node.tagName === tag.toUpperCase();
}

// Job details

const verdictOf = (record: ReviewRecord | GateRecord | null | undefined): 'failed' | 'clean' | 'fix' | null | undefined => (record === null || record === undefined ? null : typeof record.error === 'string' ? 'failed' : record.verdict);
const iterationOf = (detail: JobDetail, number: unknown): IterationRow | null => detail.iterations.find((iteration) => iteration.number === number) ?? null;
// HH:MM in local time.
const clock = (ts: unknown): string => localTime(ts).slice(11, 16);

const claudeOn = (job: { claude_review?: boolean } | null | undefined): boolean => job?.claude_review !== false;

interface Leftovers {
  items: Array<LedgerEntry | ReviewItem>;
  error: string | null;
  ran: boolean;
  ledger?: true;
  limit?: true;
}
// At a limit or ledger stop, the ledger supplies the leftovers. Otherwise ran is false
// when the current iteration has no gate record.
function gateLeftovers(detail: JobDetail): Leftovers {
  if (detail.job.stop_group === 'limit') {
    return limitLeftovers(detail);
  }
  if (detail.job.stop_group === 'ledger') {
    return { items: ledgerOpen(detail), error: null, ran: true, ledger: true };
  }
  const gate = iterationOf(detail, detail.job.iteration)?.gate ?? null;
  if (gate === null) {
    return { items: [], error: null, ran: false };
  }
  return typeof gate.error === 'string' ? { items: [], error: gate.error, ran: true } : { items: gate.items ?? [], error: null, ran: true };
}

function ledgerOpen(detail: JobDetail): LedgerEntry[] {
  return (detail.ledger ?? []).filter((entry) => entry.status === 'open' || entry.status === 'user_fix' || (entry.status === 'contested' && entry.dispute !== null));
}

// Match src/stop-findings.ts acceptUnapplied for the Fix round limit.
function limitLeftovers(detail: JobDetail): Leftovers {
  return { items: (detail.ledger ?? []).filter((entry) => entry.status === 'open'), error: null, ran: true, limit: true };
}

function offeredSuggestions(detail: JobDetail): { items: Suggestion[]; suggestions: true } {
  const record = iterationOf(detail, detail?.job?.iteration)?.simplify ?? null;
  return { items: Array.isArray(record?.suggestions) ? record.suggestions : [], suggestions: true };
}

// A gate record supersedes overrides from earlier iterations.
function standingOverride(detail: JobDetail): GateOverride | null {
  for (const iteration of [...detail.iterations].reverse()) {
    if (iteration.gate_override !== null && iteration.gate_override !== undefined) {
      return iteration.gate_override;
    }
    if (iteration.gate !== null && iteration.gate !== undefined) {
      return null;
    }
  }
  return null;
}

// Resuming MR preparation keeps the Task copy that preparation began with.
const TASK_CHANGED = (job: JobRow): string => `Task file changed since the job started: ${job.paused?.from === 'preparing_mr' ? 'MR preparation goes on with the previous copy'
  : job.early_step === true ? 'the workflow step reads the new copy on Resume' : 'Resume hands the change to the Implementer and the reviewers'}.`;

// A job at a workflow step before the first change, or one whose workflow ended without a delivery,
// has none of the factory's stages and stands in no round.
const outsideRounds = (job: JobRow): boolean => job.early_step === true || job.own_step !== undefined || job.state === 'completed';

function pausedNext(job: JobRow): string {
  const step = job.paused?.step;
  const again = step === 'turn' ? 'Resume continues the same session (with your message, if you write one below)'
    : step !== undefined && step !== null && ['review', 'gate', 'simplify'].includes(step) ? 'Resume runs it again' : 'Resume goes on';
  return `${again}; Restart starts the ticket again from its current Task file`;
}

function parkedNext(job: JobRow): string {
  const turn = job.paused?.from === 'working';
  if (job.limit?.reset_seen === true || job.limit?.kind === 'login') {
    return `Resume now goes on${turn ? ' (with your message, if you write one below)' : ''}`;
  }
  return `The factory resumes it then; Resume now goes on before the reset${turn ? ' (with your message, if you write one below)' : ''}`;
}

const headSentence = (job: JobRow, reviewers?: ReviewersNow): string => (job.state === 'paused' ? `${sentence(job)}. ${pausedNext(job)}`
  : job.state === 'waiting_limit' ? `${sentence(job)}. ${parkedNext(job)}` : sentence(job, reviewers));

const limitClock = (job: JobRow): string | null => (typeof job.limit?.resets_at === 'string' ? clock(job.limit.resets_at) : null);
const LIMIT_PROVIDERS: Readonly<Record<string, string>> = { claude: 'Claude', codex: 'Codex' };

// Only HTTPS URLs become clickable.
function mrLink(mr: { url: string }): HTMLElement {
  if (typeof mr.url === 'string' && /^https:\/\/[^\s]+$/.test(mr.url)) {
    const link = el('a', 'mono', mr.url);
    link.href = mr.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }
  return el('span', 'mono', String(mr.url));
}

function mrStatusText(status: MergeRequestStatus): string {
  const parts = [`#${status.number} ${status.state}${status.draft ? ' (draft)' : ''}`];
  if (status.state === 'open') {
    parts.push(status.mergeable === true ? 'mergeable' : status.mergeable === false ? `not mergeable: ${status.reason ?? 'no reason given'}` : `mergeable not known yet${status.reason ? ` (${status.reason})` : ''}`);
  }
  if (typeof status.checks === 'string') {
    parts.push(`checks: ${status.checks}`);
  }
  return `On the host: ${parts.join(', ')}.`;
}

// Task check

// A failed read returns null. A view with check: null has no record, but may show a running check.
async function readCheck(key: string): Promise<CheckView | null> {
  try {
    return payload<CheckView>(await getText(`api/tickets/${jobPath(key)}/check`));
  } catch { // Failed or invalid response: there is no check view to show.
    return null;
  }
}

async function checkTicket(row: { workspace: string; ticket: string }): Promise<void> {
  const key = `${row.workspace}/${row.ticket}`;
  await setupRequest(`check:${key}`, `api/tickets/${jobPath(key)}/check`, {}, 'toast', () =>
    ({ level: 'ok', text: `Checking ${key}: a read-only Claude session reads the Task file and the repository; the card shows the verdict when it ends. It only advises: Start stays yours.` }));
}

// Changes

function renderReport(text: string): HTMLSpanElement[] {
  return text.split('\n').map((line) => el('span', /^#{1,6}\s/.test(line) ? 'heading' : '', `${line}\n`));
}

// Cache the result, including read errors, for the current selection.
// Return undefined if the job key differs when the read finishes.
async function iterationText(key: string, number: number, view: 'report' | 'patch'): Promise<string | undefined> {
  const cacheKey = `${number}/${view}`;
  let text = state.cache.get(cacheKey);
  if (text === undefined) {
    try {
      text = await getText(`api/jobs/${jobPath(key)}/iterations/${number}/${view}`);
    } catch (error) {
      text = `Could not load: ${errorMessage(error)}`;
    }
    if (key !== state.key) {
      return undefined;
    }
    state.cache.set(cacheKey, text);
  }
  return text;
}

// Blocked storage reads return the default and writes do nothing.
const store = {
  get: (name: string): string | null => storageCall(() => localStorage.getItem(name), null),
  set: (name: string, value: string): void => storageCall(() => localStorage.setItem(name, value), undefined),
  remove: (name: string): void => storageCall(() => localStorage.removeItem(name), undefined),
};
function storageCall<T>(run: () => T, refused: T): T {
  try {
    return run();
  } catch { // Storage may be blocked or full, so use the fallback.
    return refused;
  }
}
const DIFF_MODE_KEY = 'sf-diff-mode';
// Keep this breakpoint in sync with app.css.
const NARROW_QUERY = '(max-width: 767px)';
const media = (query: string): boolean => typeof matchMedia === 'function' && matchMedia(query).matches === true;
// Force unified on narrow screens while preserving the choice for wider screens.
const diffLayout = (): 'side' | 'uni' => (media(NARROW_QUERY) ? 'uni' : ui.cx.mode);

interface CxError {
  error: string;
}
type CxRead<T> = 'loading' | CxError | T;
type CxIndex = ChangesIndex | CxError;
const isCxError = (value: unknown): value is CxError => isRecord(value) && typeof value.error === 'string';
type CxView = 'all' | number;

// Only this module writes the Changes caches and Stream entries, so these casts match its writes.
const cxIndexOf = (data: CxData): CxIndex | null => data.index as CxIndex | null;
const cxLists = (): Map<string, CxRead<ChangesList>> => state.cx.lists as Map<string, CxRead<ChangesList>>;
const cxSides = (): Map<string, CxRead<FileVersion>> => state.cx.sides as Map<string, CxRead<FileVersion>>;
const cxDiffs = (): Map<string, LineDiff> => state.cx.diffs as Map<string, LineDiff>;
const shownEntries = (): ShownEntry[] => state.entries as ShownEntry[];

// Apply the response only to the same Changes state and an entry that is waiting for it.
function cxGet<T>(map: Map<string, CxRead<T>>, id: string, path: string, done: () => void): CxRead<T> {
  const known = map.get(id);
  if (known !== undefined) {
    return known;
  }
  map.set(id, 'loading');
  const data = state.cx;
  getText(path).then((text) => payload<T>(text)).catch((error: unknown) => ({ error: errorMessage(error) })).then((value) => {
    if (state.cx === data && map.get(id) === 'loading') {
      map.set(id, value);
      done();
    }
  });
  return 'loading';
}

// Keep the old index visible during refresh. A changed base invalidates file and diff caches.
function cxIndex(): CxIndex | null {
  const job = shownJob();
  if (job === null) {
    throw new Error('No job is shown');
  }
  const data = state.cx;
  const stamp = `${job.iteration}|${job.state}`;
  if (data.stamp !== stamp && data.loading !== stamp) {
    data.loading = stamp;
    const key = openKey();
    getText(`api/jobs/${jobPath(key)}/changes`).then((text) => payload<ChangesIndex>(text)).catch((error: unknown) => ({ error: errorMessage(error) })).then((index) => {
      if (state.cx !== data || data.loading !== stamp) {
        return;
      }
      const bases = (value: CxIndex | null): Array<string | null> => (value !== null && !isCxError(value) && Array.isArray(value.iterations) ? value.iterations.map((iteration) => iteration.base_commit) : []);
      const fresh = bases(index);
      if (bases(cxIndexOf(data)).some((base, at) => fresh[at] !== base)) {
        data.lists.clear();
        data.sides.clear();
        data.diffs.clear();
      }
      data.loading = null;
      data.stamp = stamp;
      data.index = index;
      if (ui.screen === 'changes' && ui.job === key) {
        renderChanges(data.focusTree || ($('tlist')?.contains(document.activeElement) ?? false));
      }
    });
  }
  return cxIndexOf(data);
}

function openKey(): string {
  if (state.key === null) {
    throw new Error('No job is open');
  }
  return state.key;
}

function itersOf(): ChangesIndex['iterations'] {
  const index = cxIndexOf(state.cx);
  return index !== null && !isCxError(index) && Array.isArray(index.iterations) ? index.iterations : [];
}

// Call only after the index has an iteration.
function cxLastIteration(its: ChangesIndex['iterations']): ChangesIndex['iterations'][number] {
  const last = its.at(-1);
  if (last === undefined) {
    throw new Error('The changes index has no iteration');
  }
  return last;
}

// All changes compares the latest iteration with its own base, which may have moved.
function viewPair(view: CxView): ['base' | number, number] {
  const its = itersOf();
  const to = view === 'all' ? cxLastIteration(its).n : view;
  return [view === 'all' || to === 1 ? 'base' : to - 1, to];
}

function listOf(view: CxView): CxRead<ChangesList> {
  const [from, to] = viewPair(view);
  return cxGet(cxLists(), `${from}|${to}`, `api/jobs/${jobPath(openKey())}/changes?from=${from}&to=${to}`, () => {
    if (ui.screen === 'changes') {
      renderChanges(state.cx.focusTree);
    }
  });
}

function changeSet(view: CxView | undefined): ListedFile[] {
  const list = itersOf().length === 0 ? null : listOf(view ?? 'all');
  return list !== null && list !== 'loading' && !isCxError(list) && Array.isArray(list.files) ? list.files : [];
}

// base:<N> is the page's key for the file route's at=base&of=<N>.
function sidesOf(view: CxView): [string, string] {
  const [from, to] = viewPair(view);
  return [from === 'base' ? `base:${to}` : String(from), String(to)];
}

function sideOf(side: string, path: string): CxRead<FileVersion> {
  const [at, of] = side.startsWith('base:') ? ['base', side.slice(5)] : [side, null];
  return cxGet(cxSides(), `${side}|${path}`, `api/jobs/${jobPath(openKey())}/file?at=${at}${of === null ? '' : `&of=${of}`}&path=${encodeURIComponent(path)}`, () => {
    if (ui.screen === 'changes') {
      renderDiffPane();
    }
  });
}

const linesOf = (id: string): string[] => {
  const version = cxSides().get(id);
  if (version === undefined || version === 'loading' || isCxError(version) || version.kind !== 'text') {
    return [];
  }
  const ls = version.text.split('\n');
  if (ls.length && ls[ls.length - 1] === '') {
    ls.pop();
  }
  return ls;
};

// Diff line indexes are zero-based. -1 means the side has no line.
type DiffOp = ['=' | '-' | '+', number, number];
interface LineDiff {
  ops: DiffOp[];
  A: string[];
  B: string[];
  add: number;
  del: number;
}
// Myers reads only in-range slots and saves every trace row before walking back.
// The typed-array and trace fallbacks satisfy TypeScript's indexed access checks.
const vAt = (row: Int32Array, index: number): number => row[index] ?? 0;
// The extra slot in off keeps the trace slice from starting below zero at maximum distance.
function myers(A: readonly string[], B: readonly string[]): DiffOp[] {
  const N = A.length, M = B.length;
  if (!N) return B.map((_, j): DiffOp => ['+', -1, j]);
  if (!M) return A.map((_, i): DiffOp => ['-', i, -1]);
  const max = N + M, off = max + 1, V = new Int32Array(2 * max + 3), trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    if (d > 2500) return [...A.map((_, i): DiffOp => ['-', i, -1]), ...B.map((_, j): DiffOp => ['+', -1, j])];
    trace.push(V.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && vAt(V, off + k - 1) < vAt(V, off + k + 1))) ? vAt(V, off + k + 1) : vAt(V, off + k - 1) + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) { x++; y++; }
      V[off + k] = x;
      if (x >= N && y >= M) {
        const ops: DiffOp[] = []; let cx = N, cy = M;
        for (let dd = d; dd >= 0; dd--) {
          const v = trace[dd] ?? V, at = (kk: number): number => vAt(v, kk + dd + 1);
          const kk = cx - cy;
          const pk = (kk === -dd || (kk !== dd && at(kk - 1) < at(kk + 1))) ? kk + 1 : kk - 1;
          const px = dd === 0 ? 0 : at(pk), py = px - pk;
          while (cx > px && cy > py) { ops.push(['=', cx - 1, cy - 1]); cx--; cy--; }
          if (dd > 0) { if (cx === px) ops.push(['+', -1, cy - 1]); else ops.push(['-', cx - 1, -1]); }
          cx = px; cy = py;
        }
        return ops.reverse();
      }
    }
  }
  return [];
}
interface DiffFile {
  path: string;
  a: string;
  b: string;
}
function getDiff(f: DiffFile): LineDiff {
  const key = f.a + '|' + f.b;
  const known = cxDiffs().get(key);
  if (known !== undefined) return known;
  const A = linesOf(f.a), B = linesOf(f.b);
  let s = 0; while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let ea = A.length, eb = B.length; while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
  const mid = myers(A.slice(s, ea), B.slice(s, eb)).map(([t, i, j]): DiffOp => [t, i < 0 ? -1 : i + s, j < 0 ? -1 : j + s]);
  const ops: DiffOp[] = [];
  for (let i = 0; i < s; i++) ops.push(['=', i, i]);
  ops.push(...mid);
  for (let i = 0; i < A.length - ea; i++) ops.push(['=', ea + i, eb + i]);
  const d = { ops, A, B, add: ops.filter((o) => o[0] === '+').length, del: ops.filter((o) => o[0] === '-').length };
  cxDiffs().set(key, d);
  return d;
}
type CellParts = Array<string | HTMLElement>;
function wordHl(a: string, b: string): [CellParts, CellParts] {
  let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0; while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const wrap = (t: string, cls: string): CellParts => { const m = t.slice(p, t.length - s); return [t.slice(0, p), ...(m ? [el('span', cls, m)] : []), t.slice(t.length - s)].filter((part) => part !== ''); };
  return [wrap(a, 'w-del'), wrap(b, 'w-add')];
}
type DiffSeg = { t: 'eq'; rows: DiffOp[] } | { t: 'chg'; dels: number[]; adds: number[] };
// Keep an unchanged run open if it contains the linked line, without changing its saved fold state.
// The ?? fallbacks for line text and word highlights only satisfy TypeScript's index checks.
function diffHtml(f: DiffFile): HTMLElement {
  const d = getDiff(f); const { A, B, ops } = d;
  const side = diffLayout() === 'side', C = 3;
  const segs: DiffSeg[] = [];
  for (let i = 0; i < ops.length;) {
    const first = ops[i];
    if (first === undefined) break;
    if (first[0] === '=') { const s: DiffSeg = { t: 'eq', rows: [] }; for (let o = ops[i]; o !== undefined && o[0] === '='; o = ops[++i]) s.rows.push(o); segs.push(s); }
    else { const s: DiffSeg = { t: 'chg', dels: [], adds: [] }; for (let o = ops[i]; o !== undefined && o[0] !== '='; o = ops[++i]) { if (o[0] === '-') s.dels.push(o[1]); else s.adds.push(o[2]); } segs.push(s); }
  }
  const ln = (n: number | null): HTMLElement => el('span', 'ln', n === null ? '' : String(n));
  const cell = (cls: string, parts: CellParts): HTMLElement => { const c = el('span', cls); c.append(...parts); return c; };
  const target = ui.cx.line !== null && ui.cx.line.path === f.path ? ui.cx.line.line : null;
  const isTarget = (bi: number | null | undefined): boolean => target !== null && bi != null && bi + 1 === target;
  const mark = (r: HTMLElement, bi: number | null | undefined): HTMLElement => { if (isTarget(bi)) { r.classList.add('target'); r.id = 'cx-line'; } return r; };
  const rowOf = (cls: string, ...cells: HTMLElement[]): HTMLElement => { const r = el('div', cls); r.append(...cells); return r; };
  const eq = (o: DiffOp): HTMLElement => mark(side ? rowOf('r', ln(o[1] + 1), el('span', 'c', A[o[1]]), ln(o[2] + 1), el('span', 'c', B[o[2]]))
    : rowOf('r', ln(o[1] + 1), ln(o[2] + 1), el('span', 'sg'), el('span', 'c', A[o[1]])), o[2]);
  const rows: HTMLElement[] = [];
  segs.forEach((s, si) => {
    if (s.t === 'eq') {
      const fid = `${f.path}|${ui.cx.view}|${si}`;
      const head = si === 0 ? 0 : C, tail = si === segs.length - 1 ? 0 : C;
      const holdsTarget = s.rows.some((o) => isTarget(o[2]));
      if (ui.cx.collapse && !ui.cx.unfolded.has(fid) && !holdsTarget && s.rows.length > head + tail + 2) {
        rows.push(...s.rows.slice(0, head).map(eq), button('fold', `⋯ ${s.rows.length - head - tail} unchanged lines`, { fold: fid }), ...s.rows.slice(s.rows.length - tail).map(eq));
      } else rows.push(...s.rows.map(eq));
      return;
    }
    const n = Math.max(s.dels.length, s.adds.length);
    const pair = (k: number): [CellParts, CellParts] => { const ai = s.dels[k], bi = s.adds[k]; return ai != null && bi != null && s.dels.length === s.adds.length ? wordHl(A[ai] ?? '', B[bi] ?? '') : [ai != null ? [A[ai] ?? ''] : [], bi != null ? [B[bi] ?? ''] : []]; };
    if (side) {
      for (let k = 0; k < n; k++) { const ai = s.dels[k], bi = s.adds[k]; const [ah, bh] = pair(k);
        rows.push(mark(rowOf('r', ln(ai != null ? ai + 1 : null), cell(`c ${ai != null ? 'del' : 'void'}`, ah), ln(bi != null ? bi + 1 : null), cell(`c ${bi != null ? 'add' : 'void'}`, bh)), bi)); }
    } else {
      const hs = Array.from({ length: n }, (_, k) => pair(k));
      s.dels.forEach((ai, k) => { rows.push(rowOf('r del', ln(ai + 1), ln(null), el('span', 'sg', '−'), cell('c', hs[k]?.[0] ?? []))); });
      s.adds.forEach((bi, k) => { rows.push(mark(rowOf('r add', ln(null), ln(bi + 1), el('span', 'sg', '+'), cell('c', hs[k]?.[1] ?? [])), bi)); });
    }
  });
  const node = el('div', `dfile${side ? '' : ' uni'}`);
  node.append(...(ops.length ? rows : [el('div', 'dempty', 'Empty file.')]));
  return node;
}

// File tree
function visibleFiles(): { all: ListedFile[]; files: ListedFile[] } { const all = changeSet(ui.cx.view); const q = ui.cx.q.toLowerCase(); return { all, files: q ? all.filter((f) => f.path.toLowerCase().includes(q)) : all }; }
type TreeRow =
  | { id: string; type: 'dir'; path: string; name: string; depth: number; count: number; parent: string | null; open: boolean }
  | { id: string; type: 'file'; f: ListedFile; depth: number; parent?: string | null };
interface TreeDir {
  dirs: Map<string, TreeDir>;
  files: ListedFile[];
}
function treeRows(files: ListedFile[]): TreeRow[] {
  if (ui.cx.flat) return files.map((f): TreeRow => ({ id: 'f:' + f.path, type: 'file', f, depth: 0 }));
  const root: TreeDir = { dirs: new Map(), files: [] };
  for (const f of files) { const parts = f.path.split('/'); let n = root; for (const p of parts.slice(0, -1)) { let c = n.dirs.get(p); if (c === undefined) { c = { dirs: new Map(), files: [] }; n.dirs.set(p, c); } n = c; } n.files.push(f); }
  const count = (n: TreeDir): number => n.files.length + [...n.dirs.values()].reduce((s, c) => s + count(c), 0);
  const out: TreeRow[] = [];
  const walk = (node: TreeDir, prefix: string, depth: number, parent: string | null): void => {
    for (const [name, child] of [...node.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
      let nm = name, c = child, full = prefix + name;
      // Compact chains of folders that have no files of their own.
      for (let only = [...c.dirs][0]; c.files.length === 0 && c.dirs.size === 1 && only !== undefined; only = [...c.dirs][0]) { const [n2, c2] = only; nm += '/' + n2; full += '/' + n2; c = c2; }
      const id = 'd:' + full;
      out.push({ id, type: 'dir', path: full, name: nm, depth, count: count(c), parent, open: !ui.cx.collapsed.has(full) });
      if (!ui.cx.collapsed.has(full)) walk(c, full + '/', depth + 1, id);
    }
    for (const f of [...node.files].sort((a, b) => a.path.localeCompare(b.path))) out.push({ id: 'f:' + f.path, type: 'file', f, depth, parent });
  };
  walk(root, '', 0, null);
  return out;
}
const LETTER: Readonly<Record<string, string>> = { modified: 'M', added: 'A', deleted: 'D' };
function rowHtml(r: TreeRow): HTMLElement {
  const cur = ui.cx.cursor === r.id;
  const li = el('li');
  li.setAttribute('role', 'none');
  let row: HTMLButtonElement;
  if (r.type === 'dir') {
    row = button(`trow dir${cur ? ' sel' : ''}`, '', { trow: r.id });
    row.setAttribute('aria-expanded', String(r.open));
    row.append(el('span', 'tw', r.open ? '▾' : '▸'), el('span', 'ic', '▤'), el('span', 'nm', r.name), el('span', 'cnt', String(r.count)));
  } else {
    const f = r.f, [dir, name] = splitPath(f.path);
    row = button(`trow vcs-${f.status}${cur ? ' sel' : ''}`, '', { trow: r.id });
    row.setAttribute('title', `${f.path} (${f.status})`);
    row.append(el('span', 'tw'), el('span', 'lt', LETTER[f.status] ?? 'M'), el('span', 'nm', name));
    if (ui.cx.flat) row.append(el('span', 'dn', dir));
    if (f.unavailable) row.append(el('span', 'tag', 'unavailable'));
    else if (f.binary) row.append(el('span', 'tag', 'binary'));
    const cnt = el('span', 'cnt');
    cnt.append(el('span', 'a', `+${f.additions}`), ' ', el('span', 'r', `−${f.deletions}`));
    row.append(cnt);
  }
  row.setAttribute('role', 'treeitem');
  row.setAttribute('tabindex', cur ? '0' : '-1');
  row.style.setProperty('--d', String(r.depth));
  li.append(row);
  return li;
}
function renderTree(focus?: boolean): void {
  const { all, files } = visibleFiles();
  const rows = treeRows(files);
  ui.cx.rows = rows;
  if (!rows.some((r) => r.id === ui.cx.cursor)) ui.cx.cursor = ui.cx.sel && rows.some((r) => r.id === 'f:' + ui.cx.sel) ? 'f:' + ui.cx.sel : rows.find((r) => r.type === 'file')?.id ?? rows[0]?.id ?? null;
  const n = (s: ListedFile['status']): number => all.filter((f) => f.status === s).length;
  let add = 0, del = 0; for (const f of all) { add += f.additions; del += f.deletions; }
  const list = listOf(ui.cx.view);
  const more = list !== 'loading' && !isCxError(list) && list.more === true;
  byId('cxsum').replaceChildren(el('b', '', `${all.length} files`), `: ${n('modified')} modified, ${n('added')} added, ${n('deleted')} deleted · `, el('span', 'a', `+${add}`), ' ', el('span', 'r', `−${del}`),
    ...(files.length !== all.length ? [` · ${files.length} match`] : []), ...(more ? [' · the first 3000 files only'] : []));
  // Restore focus to the cursor after replacing the tree rows.
  const inTree = byId('tlist').contains(document.activeElement);
  byId('tlist').replaceChildren(...(rows.length ? rows.map(rowHtml) : [el('li', 'dempty', 'No file matches the filter.')]));
  const node = [...byId('tlist').querySelectorAll<HTMLElement>('.trow')].find((row) => row.dataset.trow === ui.cx.cursor);
  if (node) { node.scrollIntoView({ block: 'nearest' }); if (focus || inTree) node.focus(); }
}
function iterLabel(v: CxView): string { const last = itersOf().at(-1); return v === 'all' ? `All changes (final${last ? ', after iteration ' + last.n : ''})` : `Iteration ${v}${v > 1 ? ` (Fix ${v - 1})` : ''}`; }
const shortCommit = (commit: string): string => commit.slice(0, 12);
function renderDiffPane(): void {
  if ($('dtool') === null) return;
  const { files } = visibleFiles();
  const f = files.find((x) => x.path === ui.cx.sel) || null;
  const idx = f ? files.indexOf(f) : -1;
  const its = itersOf();
  const focused = document.activeElement?.id;
  const prev = button('btn small', '◀ ', { fstep: '-1' });
  prev.setAttribute('title', 'Previous file (Shift+F7 or p)');
  prev.append(el('span', 'kbd', '⇧F7'));
  prev.disabled = idx <= 0;
  const next = button('btn small', '', { fstep: '1' });
  next.setAttribute('title', 'Next file (F7 or n)');
  next.append(el('span', 'kbd', 'F7'), ' ▶');
  next.disabled = idx < 0 || idx >= files.length - 1;
  const dpath = el('span', 'dpath', f ? f.path : 'No file selected');
  dpath.setAttribute('title', f?.path || '');
  const select = el('select');
  select.id = 'cxview';
  select.setAttribute('aria-label', 'Which changes');
  const views: CxView[] = ['all', ...its.map((x) => x.n)];
  for (const v of views) {
    const option = el('option', '', iterLabel(v));
    option.value = String(v);
    option.selected = ui.cx.view === v;
    select.append(option);
  }
  select.value = String(ui.cx.view);
  const seg = el('span', 'seg2');
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', 'Diff layout');
  seg.append(button(ui.cx.mode === 'side' ? 'on' : '', 'Side-by-side', { mode: 'side' }), button(ui.cx.mode === 'uni' ? 'on' : '', 'Unified', { mode: 'uni' }));
  const collapse = el('input');
  collapse.type = 'checkbox';
  collapse.id = 'cxcollapse';
  collapse.checked = ui.cx.collapse;
  const label = el('label');
  label.append(collapse, ' Collapse unchanged');
  byId('dtool').replaceChildren(prev, next, dpath, ...(f ? [el('span', 'muted fs12', `${idx + 1}/${files.length} · ${f.status}`)] : []), el('span', 'sp'), select, ...(media(NARROW_QUERY) ? [] : [seg]), label);
  if (focused === 'cxview' || focused === 'cxcollapse') byId(focused).focus();
  const body = byId('dbody');
  if (!f) { body.replaceChildren(el('div', 'dempty', listOf(ui.cx.view) === 'loading' ? 'Loading…' : 'Select a file on the left.')); return; }
  const notes: HTMLElement[] = [];
  if (f.status === 'deleted') notes.push(el('div', 'dnote', 'Deleted file: the old content, all removed.'));
  else if (f.status === 'added') notes.push(el('div', 'dnote', 'New file: all added.'));
  // A changed base puts upstream changes in the iteration diff too.
  if (ui.cx.view !== 'all' && ui.cx.view > 1) {
    const view = ui.cx.view;
    const before = its.find((x) => x.n === view - 1)?.base_commit, after = its.find((x) => x.n === view)?.base_commit;
    if (before && after && before !== after) notes.push(el('div', 'dnote', `The base moved from ${shortCommit(before)} to ${shortCommit(after)} before iteration ${view}: this view also shows those upstream changes.`));
  }
  const [a, b] = sidesOf(ui.cx.view);
  const versions = [sideOf(a, f.path), sideOf(b, f.path)];
  const message = (text: string): void => { body.replaceChildren(...notes, el('div', 'dempty', text)); body.scrollTop = 0; };
  // Keep a linked line until both file reads settle, then use it once.
  if (versions.includes('loading')) return message('Loading…');
  const messageUsingLine = (text: string): void => { ui.cx.line = null; message(text); };
  const failed = versions.find(isCxError);
  if (failed) return messageUsingLine(`Could not load the file: ${failed.error}`);
  const read = versions.filter((v): v is FileVersion => v !== 'loading' && !isCxError(v));
  const unavailable = read.find((v): v is Extract<FileVersion, { kind: 'unavailable' }> => v.kind === 'unavailable');
  if (unavailable) return messageUsingLine(unavailable.reason);
  if (f.binary || read.some((v) => v.kind === 'binary')) return messageUsingLine('Binary file: not shown.');
  if (read.some((v) => v.kind === 'too_large')) return messageUsingLine('Larger than 1 MiB: not shown.');
  if (f.unavailable) return messageUsingLine('This file is not available.');
  if (f.status === 'modified' && diffLayout() === 'side') {
    const index = cxIndexOf(state.cx);
    const baseRef = index === null || isCxError(index) ? '' : index.base?.ref ?? '';
    const split = el('div', 'dnote split');
    split.append(el('span', '', `Before (${ui.cx.view === 'all' || ui.cx.view === 1 ? baseRef : 'iteration ' + (ui.cx.view - 1)})`),
      el('span', '', `After (iteration ${ui.cx.view === 'all' ? cxLastIteration(its).n : ui.cx.view})`));
    notes.push(split);
  }
  body.replaceChildren(...notes, diffHtml({ path: f.path, a: `${a}|${f.path}`, b: `${b}|${f.path}` }));
  ui.cx.line = null;
  const marked = body.querySelector('#cx-line');
  if (marked) marked.scrollIntoView({ block: 'center' });
  else body.scrollTop = 0;
}
function renderChanges(focusTree?: boolean): void {
  const job = shownJob(); const node = byId('scrChanges');
  if (job === null) return;
  const index = cxIndex();
  const notice = (text: string): void => { node.replaceChildren(el('div', 'dempty span', text)); };
  if (index === null) return notice('Loading…');
  if (isCxError(index)) return notice(`Could not load the changes: ${index.error}`);
  const its = itersOf();
  if (!its.length && outsideRounds(job)) return notice('There are no published changes. Workflow step results appear in the Stream.');
  if (!its.length) return notice(`No iteration has ended yet. The changes appear here when the Implementer finishes iteration ${shownIteration(job) || 1}; until then its edits are in the stream.`);
  if (ui.cx.view !== 'all' && !its.some((x) => x.n === ui.cx.view)) ui.cx.view = 'all';
  if (node.querySelector('#tlist') === null) {
    const q = el('input', 'ffq');
    q.id = 'cxq';
    q.type = 'search';
    q.setAttribute('placeholder', 'Filter files (/)');
    q.setAttribute('aria-label', 'Filter files');
    const seg = el('span', 'seg2');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Tree layout');
    seg.append(button('', 'Group by directory', { flat: '0' }), button('', 'Flat list', { flat: '1' }));
    const row = el('div', 'row');
    row.append(seg);
    const sum = el('div', 'sum');
    sum.id = 'cxsum';
    const tb = el('div', 'tb');
    tb.append(q, row, sum);
    const list = el('ul', 'tlist');
    list.id = 'tlist';
    list.setAttribute('role', 'tree');
    list.setAttribute('aria-label', 'Changed files');
    const tree = el('div', 'tree');
    tree.append(tb, list);
    const vdiv = el('div', 'vdiv');
    vdiv.id = 'vdiv';
    vdiv.setAttribute('role', 'separator');
    vdiv.setAttribute('aria-orientation', 'vertical');
    vdiv.setAttribute('aria-label', 'Resize the file tree');
    vdiv.setAttribute('tabindex', '0');
    const tool = el('div', 'dtool');
    tool.id = 'dtool';
    const body = el('div', 'dbody');
    body.id = 'dbody';
    body.setAttribute('tabindex', '-1');
    const pane = el('div', 'dpane');
    pane.append(tool, body);
    node.replaceChildren(tree, vdiv, pane);
  }
  const q = byId('cxq');
  if (isTag(q, 'input')) q.value = ui.cx.q;
  node.querySelectorAll<HTMLElement>('[data-flat]').forEach((b) => b.classList.toggle('on', (b.dataset.flat === '1') === ui.cx.flat));
  const list = listOf(ui.cx.view);
  if (list === 'loading' || isCxError(list)) {
    byId('cxsum').textContent = '';
    byId('tlist').replaceChildren(el('li', 'dempty', list === 'loading' ? 'Loading…' : `Could not load the files: ${list.error}`));
    renderDiffPane();
    return;
  }
  // Fall back to All changes once the iteration list confirms the linked file is absent.
  if (ui.cx.check !== null) {
    const path = ui.cx.check;
    ui.cx.check = null;
    if (ui.cx.view !== 'all' && !list.files.some((f) => f.path === path)) {
      ui.cx.view = 'all';
      return renderChanges(focusTree);
    }
  }
  const { files } = visibleFiles();
  if (!ui.cx.sel || !files.some((f) => f.path === ui.cx.sel)) ui.cx.sel = files[0]?.path ?? null;
  ui.cx.cursor = ui.cx.sel ? 'f:' + ui.cx.sel : ui.cx.cursor;
  state.cx.focusTree = false;
  renderTree(focusTree); renderDiffPane();
}
function selectRow(id: string | null, focus: boolean): void {
  ui.cx.cursor = id;
  if (id && id.startsWith('f:')) { const p = id.slice(2); if (p !== ui.cx.sel) { ui.cx.sel = p; renderDiffPane(); } }
  renderTree(focus);
}
function treeKey(ev: KeyboardEvent): boolean {
  const rows = ui.cx.rows || []; const i = rows.findIndex((r) => r.id === ui.cx.cursor); const r = rows[i];
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); const n = rows[Math.max(0, Math.min(rows.length - 1, i + (ev.key === 'ArrowDown' ? 1 : -1)))]; if (n) selectRow(n.id, true); return true; }
  if (!r) return false;
  if (ev.key === 'ArrowLeft') { ev.preventDefault(); if (r.type === 'dir' && r.open) { ui.cx.collapsed.add(r.path); renderTree(true); } else if (r.parent) selectRow(r.parent, true); return true; }
  if (ev.key === 'ArrowRight') { ev.preventDefault(); if (r.type === 'dir' && !r.open) { ui.cx.collapsed.delete(r.path); renderTree(true); } else if (r.type === 'dir') { const n = rows[i + 1]; if (n) selectRow(n.id, true); } return true; }
  if (ev.key === 'Enter') { ev.preventDefault(); if (r.type === 'dir') { if (r.open) ui.cx.collapsed.add(r.path); else ui.cx.collapsed.delete(r.path); renderTree(true); } else { selectRow(r.id, false); byId('dbody').focus(); } return true; }
  return false;
}
// Open the destination's visible parent rows before moving the cursor.
function fileStep(d: number): void {
  const { files } = visibleFiles();
  const i = files.findIndex((f) => f.path === ui.cx.sel); const n = files[i + d];
  if (!n) return toast({ level: 'info', text: d > 0 ? 'Last file' : 'First file' });
  for (const r of (ui.cx.rows || [])) if (r.type === 'dir' && n.path.startsWith(r.path + '/')) ui.cx.collapsed.delete(r.path);
  selectRow('f:' + n.path, false);
}
// A linked line is a one-based line number on the new side of the diff.
function openChanges(path: string | null | undefined, it: string | null | undefined, line: number | null = null): void {
  if (ui.job === null) return;
  ui.cx.q = '';
  let view: CxView = it ? Number(it) : 'all';
  if (view !== 'all' && (!Number.isInteger(view) || view < 1)) view = 'all';
  if (state.cx.index !== null && !itersOf().some((x) => x.n === view)) view = 'all';
  ui.cx.view = view;
  ui.cx.check = path && view !== 'all' ? path : null;
  ui.cx.line = path && line !== null ? { path, line } : null;
  if (path) { ui.cx.sel = path; for (const p of [...ui.cx.collapsed]) if (path.startsWith(p + '/')) ui.cx.collapsed.delete(p); }
  go(ui.job, 'changes');
}
// The tree width is kept for the life of the page.
let treeW = 320;
function treeWidth(width: number): void {
  treeW = Math.round(width);
  document.documentElement.style.setProperty('--tree-w', `${treeW}px`);
}
// Check for closest because the test DOM has no element classes.
const isElement = (target: EventTarget | null): target is Element => target !== null && 'closest' in target && typeof target.closest === 'function';
function onDividerDown(ev: PointerEvent): void {
  const d = isElement(ev.target) ? ev.target.closest<HTMLElement>('#vdiv') : null; if (!d) return;
  d.setPointerCapture?.(ev.pointerId); d.classList.add('drag');
  const move = (e: PointerEvent): void => { const r = byId('scrChanges').getBoundingClientRect(); treeWidth(Math.max(200, Math.min(r.width - 360, e.clientX - r.left))); };
  const up = (): void => { d.classList.remove('drag'); d.removeEventListener('pointermove', move); d.removeEventListener('pointerup', up); };
  d.addEventListener('pointermove', move); d.addEventListener('pointerup', up);
}
function dividerKey(ev: KeyboardEvent): void {
  const tree = document.querySelector('#scrChanges .tree');
  const w = typeof tree?.getBoundingClientRect === 'function' ? tree.getBoundingClientRect().width : treeW;
  treeWidth(Math.max(200, w + (ev.key === 'ArrowLeft' ? -32 : 32)));
}

function itemEntry(item: { id?: string | null; path: string; problem: string; expected: string }, expected = true): HTMLElement {
  const entry = el('li');
  if (typeof item.id === 'string') {
    entry.append(document.createTextNode(`${item.id} `));
  }
  entry.append(el('code', '', item.path), document.createTextNode(`: ${item.problem}${expected ? ` Expected: ${item.expected}` : ''}`));
  return entry;
}

// Merge request drafts

// Keep drafts per job across screen changes.
type MrField = 'title' | 'body' | 'branch' | 'base';
interface MrDraft {
  view: MrView | null;
  sig: string | null;
  title: string;
  body: string;
  branch: string;
  base: string;
  saved: Record<MrField, string>;
  factory: { title: string; body: string };
  tab: 'edit' | 'preview';
  showChanges: boolean;
  outcome: { level: Outcome['level'] | 'pending'; text: string } | null;
  busy: 'save' | 'reset' | null;
  load: object | null;
  error: string | null;
}
type LoadedMr = MrDraft & { view: MrView };
const mrLoaded = (m: MrDraft): m is LoadedMr => m.view !== null;
const MR = new Map<string, MrDraft>();
function mrState(key: string): MrDraft {
  let m = MR.get(key);
  if (m === undefined) {
    m = {
      view: null, sig: null, title: '', body: '', branch: '', base: '', saved: { title: '', body: '', branch: '', base: '' }, factory: { title: '', body: '' },
      tab: 'edit', showChanges: false, outcome: null, busy: null, load: null, error: null,
    };
    MR.set(key, m);
  }
  return m;
}
const MR_FIELDS: readonly MrField[] = ['title', 'body', 'branch', 'base'];
const mrEdited = (m: MrDraft): boolean => m.view !== null && m.view.edited === true;
const mrDirty = (m: MrDraft): boolean => m.view !== null && MR_FIELDS.some((k) => m[k] !== m.saved[k]);
// A workspace template can omit Testing and disable manual-check validation.
const hasTesting = (rules: MrView['rules']): boolean => !rules.exact_headings || rules.required_headings.includes('## Testing');
// Exact-heading templates ignore Testing headings inside code fences.
function testingSection(rules: MrView['rules'], text: string): string[] {
  const lines = text.replace(/\r/g, '').split('\n');
  let fenced = false;
  const start = lines.findIndex((line) => {
    fenced = rules.exact_headings && line.startsWith('```') ? !fenced : fenced;
    return !fenced && line.trimEnd() === '## Testing';
  });
  if (start < 0 || !hasTesting(rules)) {
    return [];
  }
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('```')) {
      fenced = !fenced;
    } else if (!fenced && /^#{1,2} /.test(line)) {
      break;
    }
    out.push(line);
  }
  return out;
}
// Read the pattern and flags from mr-view so the draft uses the server's manual-claim rule.
const manualClaim = (rules: MrView['rules']): RegExp => new RegExp(rules.manual_claim.source, rules.manual_claim.flags);
const NOT_CHECKED = /^\s*(?:[-*+]\s+)?not checked:/i;
// Match the heading parser in src/mr-form.ts.
function mrHeadings(text: string): string[] {
  let fenced = false;
  return text.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => {
    if (line.startsWith('```')) {
      fenced = !fenced;
      return false;
    }
    return !fenced && line.startsWith('## ');
  });
}
function headingProblems(rules: MrView['rules'], body: string): string[] {
  const required = rules.required_headings;
  if (!rules.exact_headings) {
    const lines = body.replace(/\r/g, '').split('\n').map((line) => line.trimEnd());
    return required.filter((heading) => !lines.includes(heading)).map((heading) => `Missing heading: ${heading}.`);
  }
  const found = mrHeadings(body);
  return found.length === required.length && found.every((heading, index) => heading === required[index]) ? []
    : [`It must have exactly these ## headings, in this order: ${required.map((heading) => heading.slice('## '.length)).join(', ')}.`];
}
// Check the draft locally. The saved view carries the server's full list.
function mrProblems(m: LoadedMr): MrProblem[] {
  const rules = m.view.rules;
  const p: MrProblem[] = [];
  const t = m.title;
  const length = [...t].length;
  if (!new RegExp(rules.title.source, rules.title.flags).test(t)) {
    p.push({
      field: 'title',
      message: t.trim() === '' ? 'The title is required.'
        : length > rules.max_header_chars ? `The title has ${length} characters, more than ${rules.max_header_chars}.`
          : t.endsWith('.') ? 'The title ends with a period.'
            : `The title must read "${rules.title.shown}"${rules.commit_types.length > 0 ? `, with <type> one of ${rules.commit_types.join(', ')}` : ''}.`,
    });
  }
  if (m.branch.trim() === '') {
    p.push({ field: 'branch', message: 'The branch is required.' });
  }
  if (m.base.trim() === '') {
    p.push({ field: 'base', message: 'The base branch is required.' });
  }
  p.push(...headingProblems(rules, m.body).map((message): MrProblem => ({ field: 'body', message })));
  const claim = testingSection(rules, m.body).find((line) => manualClaim(rules).test(line) && !/not/iu.test(line));
  if (claim !== undefined) {
    p.push({ field: 'body', message: `Testing claim: the ## Testing line "${claim.trim().slice(0, 90)}" reads as a check that was run. Anything not run goes on a line starting with "Not checked:".` });
  }
  return p;
}
// Keep the server's validation for saved text.
const mrShownProblems = (_j: JobRow, m: LoadedMr): MrProblem[] => (mrDirty(m) ? mrProblems(m) : m.view.problems);

// With Testing enabled, Preview can flag claims of manual checks in any list item.
// Validation looks for those claims only in ## Testing.
function mdMark(raw: string): string {
  const m = state.key === null ? undefined : MR.get(state.key);
  if (NOT_CHECKED.test(raw)) {
    return 'notchk';
  }
  if (m?.view && hasTesting(m.view.rules) && manualClaim(m.view.rules).test(raw) && !/not/i.test(raw)) {
    return 'flag';
  }
  return '';
}

function textDiffHtml(a: string, b: string): HTMLElement {
  const A = a.split('\n');
  const B = b.split('\n');
  const ops = myers(A, B);
  const ln = (n: number | null): HTMLElement => el('span', 'ln', n === null ? '' : String(n));
  const row = (cls: string, ...cells: HTMLElement[]): HTMLElement => {
    const r = el('div', cls);
    r.append(...cells);
    return r;
  };
  const node = el('div', 'dfile uni boxed');
  if (ops.every((op) => op[0] === '=')) {
    node.append(el('div', 'dempty', 'No difference.'));
    return node;
  }
  node.append(...ops.map(([t, i, k]) => (t === '=' ? row('r', ln(i + 1), ln(k + 1), el('span', 'sg'), el('span', 'c', A[i]))
    : t === '-' ? row('r del', ln(i + 1), ln(null), el('span', 'sg', '−'), el('span', 'c', A[i]))
      : row('r add', ln(null), ln(k + 1), el('span', 'sg', '+'), el('span', 'c', B[k])))));
  return node;
}
const messageOf = (message: { title: string; body: string }): string => (message.body === '' ? message.title : `${message.title}\n\n${message.body}`);

// Discard responses overtaken by a newer read. A clean draft takes all saved fields.
// For a dirty draft, 'all' updates fields that still match sent, or all fields if sent is absent.
// 'text' updates only the title and body. A null adopt keeps all draft edits.
async function loadMr(key: string, adopt: 'all' | 'text' | null = null, sent?: Record<MrField, string>): Promise<void> {
  const m = mrState(key);
  const token = {};
  m.load = token;
  let view: MrView;
  try {
    view = payload<MrView>(await getText(`api/jobs/${jobPath(key)}/mr-view`));
  } catch (error) {
    if (m.load === token) {
      m.load = null;
      m.error = errorMessage(error);
      if (key === state.key && ui.screen === 'mr') {
        renderMr();
      }
    }
    return;
  }
  if (m.load !== token) {
    return;
  }
  m.load = null;
  m.error = null;
  const dirty = mrDirty(m);
  const sig = JSON.stringify(view);
  const changed = sig !== m.sig;
  m.view = view;
  m.sig = sig;
  m.saved = { title: view.title, body: view.body, branch: view.branch, base: view.base };
  m.factory = view.factory;
  for (const k of MR_FIELDS) {
    if ((adopt === 'all' && (sent === undefined || m[k] === sent[k])) || !dirty || (adopt === 'text' && (k === 'title' || k === 'body'))) {
      m[k] = m.saved[k];
    }
  }
  if (!mrEdited(m)) {
    m.showChanges = false;
  }
  if (key !== state.key || ui.screen !== 'mr') {
    return;
  }
  if (changed || adopt !== null) {
    renderMr();
  } else {
    renderMrChecks();
  }
}

// Restore focus and selection to the replacement field after a redraw.
function keepField(work: () => void): void {
  const active = document.activeElement;
  const id = active?.id;
  const start = active !== null && 'selectionStart' in active ? active.selectionStart : undefined;
  const end = active !== null && 'selectionEnd' in active ? active.selectionEnd : undefined;
  work();
  const again = typeof id === 'string' && id !== '' ? $(id) : null;
  if (again !== null && again !== active) {
    again.focus();
    if (typeof start === 'number' && (isTag(again, 'input') || isTag(again, 'textarea')) && typeof again.setSelectionRange === 'function') {
      again.setSelectionRange(start, typeof end === 'number' ? end : null);
    }
  }
}

function mrField(label: string, control: HTMLElement, hint: string, err: MrField): HTMLElement {
  const field = el('div', 'fld');
  const name = el('label', '', label);
  name.setAttribute('for', control.id);
  const bad = el('span', 'bad');
  bad.dataset.err = err;
  field.append(name, control, el('span', 'hint', hint), bad);
  return field;
}
function mrTextInput(id: string, value: string, disabled: boolean): HTMLInputElement {
  const input = el('input', 'mono');
  input.id = id;
  input.type = 'text';
  input.value = value;
  input.disabled = disabled;
  input.setAttribute('spellcheck', 'false');
  return input;
}

function textCard(_j: JobRow, m: LoadedMr): HTMLElement {
  const v = m.view;
  const ro = !v.editable;
  const card = el('div', 'card2');
  card.id = 'mrText';
  const h3 = el('h3', '', 'The merge request text');
  if (v.pushed) {
    h3.append(el('span', 'tag', 'read-only: pushed'));
  }
  const editedTag = el('span');
  editedTag.id = 'mrEdited';
  h3.append(editedTag);
  card.append(h3);
  if (typeof v.factory_new_at === 'string') {
    const line = el('div', 'notline');
    line.id = 'mrFactoryNew';
    line.textContent = `The factory wrote a new text (${clock(v.factory_new_at)}): "Show changes against the factory's text" shows it, "Use the factory's text" takes it.`;
    card.append(line);
  }
  const row = el('div', 'row2');
  row.append(
    mrField('Branch', mrTextInput('mrBranch', m.branch, ro || !v.branch_editable), v.branch_editable ? 'Editable until the first push.' : v.branch_reason ?? 'Fixed after the first push.', 'branch'),
    mrField('Base branch', mrTextInput('mrBase', m.base, ro || !v.base_editable), `The MR targets this branch, e.g. main or master.${v.base_editable || v.base_reason === null ? '' : ` ${v.base_reason}`}`, 'base'),
  );
  card.append(row, mrField('Title', mrTextInput('mrTitle', m.title, ro), `One line, the commit header too: ${v.rules.title.shown}, at most ${v.rules.max_header_chars} characters.`, 'title'));
  const desc = el('div', 'fld');
  const tabs = el('div', 'edtabs');
  tabs.setAttribute('role', 'tablist');
  for (const [tab, text] of [['edit', 'Edit'], ['preview', 'Preview']] as const) {
    const t = button(m.tab === tab && !m.showChanges ? 'on' : '', text, { mrtab: tab });
    t.setAttribute('role', 'tab');
    t.setAttribute('aria-selected', String(m.tab === tab && !m.showChanges));
    tabs.append(t);
  }
  const differs = mrEdited(m) || typeof v.factory_new_at === 'string';
  if (differs) {
    const diff = button(m.showChanges ? 'on' : '', "Show changes against the factory's text", { mrdiff: 'toggle' });
    diff.setAttribute('aria-pressed', String(m.showChanges));
    tabs.append(diff);
  }
  let content: HTMLElement;
  if (m.showChanges && differs) {
    content = textDiffHtml(messageOf(m.factory), messageOf(m.saved));
  } else if (m.tab === 'edit') {
    const area = el('textarea', 'mdedit');
    area.id = 'mrBody';
    area.value = m.body;
    area.disabled = ro;
    area.setAttribute('aria-label', 'Description');
    area.setAttribute('spellcheck', 'false');
    content = area;
  } else {
    content = el('div', 'card2');
    content.id = 'mrPreview';
    content.append(md(m.body, mdMark));
  }
  const bad = el('span', 'bad');
  bad.dataset.err = 'body';
  desc.append(el('label', '', 'Description'), tabs, content, bad);
  const save = el('div', 'mr-save');
  save.id = 'mrSaveRow';
  card.append(desc, save);
  return card;
}

type PreviewShown = NonNullable<JobDetail['preview']>;
const PREVIEW_REASON_TEXT: Record<Extract<PreviewShown, { status: 'unavailable' }>['reason'], string> = {
  snapshot_unavailable: 'The saved workflow is unavailable.',
  checkout_unverified: 'The handed-over checkout could not be verified.',
  port_busy: 'The preview port is already in use.',
  sandbox_unavailable: 'The preview sandbox is unavailable.',
  startup_failed: 'The preview could not start.',
  readiness_timeout: 'The preview timed out while starting.',
  process_exited: 'The preview process exited.',
};

// Match the run and hand-over times so the page can't reuse a stale preview link.
function previewCards(job: { created_at: string; state: string; handover: { at: string } | null }, preview: PreviewShown | undefined): HTMLElement[] {
  if (preview === undefined || preview.created_at !== job.created_at || preview.at !== job.handover?.at || job.state !== 'handed_over') {
    return [];
  }
  const card = mrCard('Preview');
  card.dataset.preview = preview.status;
  if (preview.status === 'starting') {
    card.append(el('span', 'hint', 'Starting preview…'));
  } else if (preview.status === 'unavailable') {
    card.append(el('span', 'hint', PREVIEW_REASON_TEXT[preview.reason]));
  } else if (typeof preview.port === 'number') {
    const link = el('a', '', 'Open preview');
    link.href = `http://127.0.0.1:${preview.port}/`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    card.append(link);
  } else {
    card.append(el('span', 'hint', 'Available on the factory machine'));
  }
  return [card];
}

// Refresh the preview without replacing the draft form.
function placePreview(detail: JobDetail, shown: boolean): void {
  document.querySelector('#mrMain > [data-preview]')?.remove();
  const anchor = document.querySelector('#mrMain > [data-ready-to-test]') ?? $('mrText');
  if (shown && anchor !== null) {
    anchor.after(...previewCards(detail.job, detail.preview));
  }
}

function saveRowNodes(m: LoadedMr, probs: readonly MrProblem[]): HTMLElement[] {
  const v = m.view;
  const nodes: HTMLElement[] = [];
  const busy = m.busy !== null;
  if (v.editable) {
    const save = button('btn', 'Save', { mr: 'save' });
    save.setAttribute('title', 'Ctrl+S');
    save.disabled = !mrDirty(m) || busy;
    nodes.push(save);
    if (m.title !== m.factory.title || m.body !== m.factory.body) {
      const use = button('linkish', "Use the factory's text", { mr: 'reset' });
      use.disabled = busy;
      nodes.push(use);
    }
  }
  const notes = el('span', 'mr-feedback');
  if (m.outcome !== null) {
    notes.append(el('span', m.outcome.level === 'error' ? 'err-text' : 'muted', m.outcome.text));
  } else if (v.editable && mrDirty(m)) {
    notes.append(el('b', '', 'Unsaved changes'));
  }
  if (probs.length > 0) {
    notes.append(el('span', 'err-text', `${counted(probs.length, 'problem')} to fix before pushing`));
  }
  if (v.commit_differs && v.commit !== null) {
    notes.append(el('span', 'err-text', "The prepared commit's message differs from this text: save it, or use the factory's text."));
  }
  if (v.pushed) {
    notes.append(el('span', 'muted', `Pushed at ${clock(v.pushed_at) || '—'}: the text is read-only now.`));
  } else if (!v.editable && v.readonly_reason !== null) {
    notes.append(el('span', 'muted', v.readonly_reason));
  }
  nodes.push(notes);
  return nodes;
}

function mrCard(title: string, ...content: HTMLElement[]): HTMLElement {
  const card = el('div', 'card2');
  card.append(el('h3', '', title), ...content);
  return card;
}

function branchLine(branch: string, base: string): HTMLElement {
  const line = el('div', 'mr-branch');
  line.append(document.createTextNode('Branch '), el('code', '', branch), document.createTextNode(` into ${base}`));
  return line;
}

function hostWords(status: MergeRequestStatus | undefined, mr: JobMr): string[] {
  const words = [`Merge request #${mr.number} is ${mr.state === 'open' ? 'Open' : mr.state === 'closed' ? 'Closed' : mr.state === 'merged' ? 'Merged' : mr.state}.`];
  if (status !== undefined && status.number === mr.number) {
    const pipeline = status.pipeline;
    if (pipeline !== undefined) {
      words.push(`Checks: ${pipeline.state === 'passed' ? 'passed' : pipeline.state === 'failed' ? 'failed' : pipeline.state === 'running' ? 'running' : pipeline.text}.`);
    }
    if (status.mergeable === false) {
      words.push(`It cannot be merged${typeof status.reason === 'string' ? `: ${status.reason}` : ''}.`);
    }
  }
  return words;
}

// An empty string means the check needs no warning before push.
const PROOF_WORDS: Readonly<Record<'tests' | 'e2e', Readonly<Record<CheckProof, string>>>> = {
  tests: { passed: '', not_required: '', missing: 'No passing test run proves the change as it is now.', accepted_failure: 'Tests failed; you accepted the failure.' },
  e2e: { passed: '', not_required: '', missing: 'No passing e2e run proves the change as it is now.', accepted_failure: 'E2E specs failed; you accepted the failure.' },
};

// Deduplicate by trimmed path and problem. Accepted simplification suggestions aren't risks.
function acceptedFindings(detail: JobDetail): Array<{ id: string | null; path: string; problem: string }> {
  const found: Array<{ id: string | null; path: string; problem: string }> = [];
  const seen = new Set<string>();
  const add = (id: string | null, path: unknown, problem: unknown): void => {
    const item = { id, path: String(path ?? '').trim(), problem: String(problem ?? '').trim() };
    const sign = JSON.stringify([item.path, item.problem]);
    if (!seen.has(sign)) {
      seen.add(sign);
      found.push(item);
    }
  };
  for (const entry of detail.ledger ?? []) {
    if (entry.status === 'accepted_risk' && entry.reviewer !== 'simplify') {
      add(entry.id, entry.path, entry.problem);
    }
  }
  const unapplied = standingOverride(detail)?.unapplied;
  for (const item of Array.isArray(unapplied) ? unapplied : []) {
    add(typeof item.id === 'string' ? item.id : null, item.path, item.problem);
  }
  return found;
}

// A failed response can follow a successful write, so re-read the saved state either way.
async function mrSave(key: string): Promise<boolean> {
  const m = mrState(key);
  if (m.view === null || !m.view.editable || m.busy !== null || !mrDirty(m)) {
    return false;
  }
  m.busy = 'save';
  m.outcome = { level: 'pending', text: 'Saving…' };
  renderMrChecks();
  // Compare with this snapshot so edits made during the save stay in the draft.
  const sent: Record<MrField, string> = { title: m.title, body: m.body, branch: m.branch, base: m.base };
  const body = {
    title: m.title, body: m.body,
    ...(m.branch !== m.saved.branch ? { branch: m.branch } : {}), ...(m.base !== m.saved.base ? { base: m.base } : {}),
  };
  let saved = false;
  try {
    await post(`api/jobs/${jobPath(key)}/mr-save`, body).then(() => refreshShownJob(key));
    saved = true;
    m.outcome = null;
  } catch (error) {
    m.outcome = error instanceof ActionError
      ? { level: 'error', text: `Not saved: ${error.code}: ${error.message}` }
      : { level: 'error', text: `The save failed (${errorMessage(error)}); it may have been written. The MR text is read again.` };
  }
  m.busy = null;
  if (saved && key === ui.job) {
    toast({ level: 'ok', text: 'MR text saved' });
  }
  await loadMr(key, saved ? 'all' : null, sent);
  // Edits made during the save leave the draft dirty, so mrDeliver stops before confirmation.
  if (saved && mrDirty(m)) {
    m.outcome = { level: 'warn', text: 'You changed the text while it was saved: save again before you push.' };
  }
  renderMrChecks();
  return saved;
}

// Reset only the title and description. With no saved text edits, reset the draft locally.
async function mrReset(key: string): Promise<void> {
  const m = mrState(key);
  if (m.view === null || !m.view.editable || m.busy !== null) {
    return;
  }
  if (!mrEdited(m)) {
    m.title = m.saved.title;
    m.body = m.saved.body;
    m.outcome = null;
    renderMr();
    return;
  }
  m.busy = 'reset';
  m.outcome = { level: 'pending', text: 'Resetting…' };
  renderMrChecks();
  let done = false;
  try {
    await post(`api/jobs/${jobPath(key)}/mr-reset`, {}).then(() => refreshShownJob(key));
    done = true;
    m.outcome = null;
    m.showChanges = false;
  } catch (error) {
    m.outcome = { level: 'error', text: error instanceof ActionError ? `Not reset: ${error.code}: ${error.message}` : `The reset failed (${errorMessage(error)}); it may have been done. The MR text is read again.` };
  }
  m.busy = null;
  if (done && key === ui.job) {
    toast({ level: 'ok', text: "Back to the factory's text" });
  }
  await loadMr(key, done ? 'text' : null);
  renderMrChecks();
}

function onBeforeUnload(event: BeforeUnloadEvent): void {
  if ([...MR.values()].some((m) => mrDirty(m)) || ntDirty() || workflowUnsaved()) {
    event.preventDefault?.();
    event.returnValue = '';
  }
}

// If clipboard access fails, leave the text selected for a manual copy.
function copyValue(text: string, box: HTMLTextAreaElement | HTMLInputElement, say: (text: string) => void): void {
  const select = (): void => {
    box.value = text;
    box.hidden = false;
    box.focus();
    box.select();
    say('Selected: press Ctrl+C to copy.');
  };
  if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
    select();
    return;
  }
  navigator.clipboard.writeText(text).then(() => say('Copied.'), select);
}

// Stream entries

// Tool results attach to their tool or are dropped. Unmatched test results can stand alone.
type ToolEntry = Extract<StreamEntry, { t: 'tool' }> & { res?: { out: string; result: string; err: boolean } };
type TestsResultEntry = Extract<StreamEntry, { t: 'tests_result' }>;
type TestsEntry = Extract<StreamEntry, { t: 'tests' }> & { res?: TestsResultEntry };
type ShownEntry = Exclude<StreamEntry, { t: 'tool' | 'tool_result' | 'tests' }> | ToolEntry | TestsEntry;
type StateEntry = Extract<ShownEntry, { t: 'state' }>;
type PromptEntry = Extract<ShownEntry, { t: 'prompt' }>;

const WHO: Readonly<Record<StreamWho, string>> = { implementer: 'Implementer', claude: 'Claude review', codex: 'Codex check', mr: 'MR writer', factory: 'Factory', you: 'You' };
const STATE_WORD: Readonly<Record<string, string>> = {
  starting: 'Starting', working: 'Implementing', running_step: 'Running a workflow step', awaiting_review: 'In review', preparing_mr: 'Writing the MR', needs_human: 'Waiting for you',
  completed: 'Workflow completed', ready_for_human_review: 'Ready for you', handed_over: 'Handed over to your checkout', paused: 'Paused by you', waiting_limit: 'Waiting for limits', pushed: 'Pushed', aborted: 'Aborted', failed: 'Failed',
};
// When present, the factory's state text takes precedence over the generic label.
const STATE_TEXT = (entry: StateEntry): string => {
  if (typeof entry.text === 'string' && entry.text !== '') {
    return entry.text;
  }
  if (entry.to === 'awaiting_review') {
    return 'The Implementer finished; the reviews start';
  }
  if (entry.to === 'working' && entry.from === 'awaiting_review') {
    return 'Back to the Implementer';
  }
  if (entry.to === 'working') {
    return 'The Implementer starts';
  }
  if (entry.to === 'preparing_mr') {
    return 'The merge request is being prepared';
  }
  if (entry.to === 'ready_for_human_review') {
    return 'Ready for you';
  }
  if (entry.to === 'pushed') {
    return 'Pushed';
  }
  return STATE_WORD[entry.to] ?? entry.to;
};
const CLAMP_LINES = 8;
const SHOWN_FILES = 14;

const splitPath = (path: string): [string, string] => {
  const at = path.lastIndexOf('/');
  return at < 0 ? ['', path] : [path.slice(0, at), path.slice(at + 1)];
};

function pathLink(path: unknown, it: unknown, line?: number): HTMLElement {
  const text = String(path ?? '');
  const [dir, name] = splitPath(text);
  const node = button('pathlink', '', { cfile: text, cit: it ? String(it) : '', ...(line === undefined ? {} : { cline: String(line) }) });
  node.setAttribute('title', `Open ${text} in Changes${it ? ` at iteration ${it}` : ''}${line === undefined ? '' : ` at line ${line}`}`);
  if (dir !== '') {
    node.append(el('span', 'd', `${dir}/`));
  }
  node.append(name);
  return node;
}

function prose(text: unknown): Node[] {
  const nodes: Node[] = [];
  String(text ?? '').split('\n').forEach((line, index) => {
    if (index > 0) {
      nodes.push(document.createTextNode('\n'));
    }
    if (/^#{1,4} /.test(line)) {
      nodes.push(el('span', 'h', line));
      return;
    }
    for (const part of line.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
      if (/^`[^`\n]+`$/.test(part)) {
        nodes.push(el('code', '', part.slice(1, -1)));
      } else if (/^\*\*[^*\n]+\*\*$/.test(part)) {
        nodes.push(el('b', '', part.slice(2, -2)));
      } else if (part !== '') {
        nodes.push(document.createTextNode(part));
      }
    }
  });
  return nodes;
}

function toolLine(entry: ToolEntry): Node[] {
  const line = String(entry.line ?? '');
  const at = line.indexOf(' ');
  const nodes: Node[] = [el('span', 'verb', at < 0 ? line : line.slice(0, at)), document.createTextNode(at < 0 ? '' : ` ${line.slice(at + 1)}`)];
  if (entry.res !== undefined) {
    nodes.push(document.createTextNode(' '), el('span', entry.res.err ? 'out bad' : 'out', `→ ${entry.res.out}`));
  }
  return nodes;
}

// Missing severity displays as major.
function severityTag(value: unknown): HTMLElement {
  const severity = String(value ?? 'major');
  return el('span', `sev sev-${/^[a-z]+$/.test(severity) ? severity : 'major'}`, severity);
}

interface FindingLike {
  id?: unknown;
  severity?: unknown;
  path?: unknown;
  problem?: unknown;
  expected?: unknown;
}
function findingHtml(item: FindingLike, index: number, it: unknown, compact = false): HTMLElement {
  const node = el('li', compact ? 'finding compact' : 'finding');
  node.append(el('span', 'fid', typeof item.id === 'string' && item.id !== '' ? item.id : `#${index + 1}`), severityTag(item.severity), pathLink(item.path, it));
  const problem = el('div', 'problem');
  problem.append(...prose(compact ? firstLine(item.problem) : item.problem));
  node.append(problem);
  if (!compact && typeof item.expected === 'string' && item.expected !== '') {
    const expected = el('div', 'expected');
    expected.append('Expected: ', ...prose(item.expected));
    node.append(expected);
  }
  return node;
}

// Match the numbered Fix item format from src/review.ts and src/ledger.ts.
function fixItems(text: unknown): FindingLike[] {
  const items: FindingLike[] = [];
  for (const line of String(text ?? '').split('\n')) {
    const match = /^\d+\. \[(R\d+), (\w+)\] `([^`]*)`: (.*)$/.exec(line);
    if (match !== null) {
      const [problem, ...expected] = (match[4] ?? '').split(' Expected: ');
      items.push({ id: match[1], severity: match[2], path: match[3], problem, expected: expected.join(' Expected: ') });
    }
  }
  return items;
}

const toggleButton = (key: string, text: string): HTMLButtonElement => button('linkish', text, { toggle: key });

function changesEntry(entry: Extract<ShownEntry, { t: 'changes' }>): HTMLElement {
  const block = el('div', 'block');
  const paths = Array.isArray(entry.paths) ? entry.paths : [];
  const head = el('div', 'bh', `Round ${entry.it} ended: ${counted(typeof entry.files === 'number' ? entry.files : paths.length, 'file')} changed`);
  const open = button('btn small', 'Open these changes ', { changes: String(entry.it) });
  open.append(el('span', 'kbd', 'c'));
  head.append(el('span', 'grow'), open);
  const links = el('div', 'flinks');
  links.append(...paths.slice(0, SHOWN_FILES).map((path) => pathLink(path, entry.it)));
  if (paths.length > SHOWN_FILES) {
    links.append(button('linkish', `and ${paths.length - SHOWN_FILES} more`, { changes: String(entry.it) }));
  }
  const report = `${entry.k}/report`;
  const shown = ui.open.has(report);
  const toggleRow = el('div');
  toggleRow.append(toggleButton(report, shown ? 'Hide the Report' : 'Report'));
  block.append(head, links, toggleRow);
  if (shown) {
    const text = state.cache.get(`${entry.it}/report`);
    const pre = el('pre', 'raw doc');
    pre.append(...(text === undefined ? [document.createTextNode('Loading the Report…')] : renderReport(text)));
    block.append(pre);
  }
  return block;
}

// Cache the Task view by job, Fix count and iteration. Try the archive if the live read fails.
async function loadTaskView(): Promise<void> {
  const key = state.key;
  const job = state.detail?.job ?? jobByKey(key);
  const stamp = `${key}#${job?.fixes ?? 0}#${job?.iteration ?? 0}`;
  if (key === null || state.taskView?.stamp === stamp) {
    return;
  }
  const view: { stamp: string | null; text: string | null } = { stamp, text: null };
  state.taskView = view;
  let text: string;
  try {
    text = await getText(`api/tickets/${jobPath(key)}/task`);
  } catch (error) {
    try {
      text = await getText(`api/tickets/${jobPath(key)}/task?archived=1`);
    } catch { // The archive read failed too, so show the original error.
      text = `Could not load the Task file: ${errorMessage(error)}`;
      // Clear the stamp so the next toggle retries.
      view.stamp = null;
    }
  }
  view.text = text;
  if (state.key === key && state.taskView === view) {
    redrawWhere((entry) => entry.t === 'prompt' && entry.kind === 'implement');
  }
}

function imagesLine(entry: { images?: string[] }): HTMLElement[] {
  return Array.isArray(entry.images) && entry.images.length > 0 ? [el('div', 'muted fs12', `Images: ${entry.images.join(', ')}`)] : [];
}

function promptBody(entry: PromptEntry, open: boolean): HTMLElement[] {
  return [...promptNodes(entry, open), ...imagesLine(entry)];
}

// Set raw to false to hide the full prompt toggle and text.
function promptNodes(entry: PromptEntry, open: boolean, raw = true): HTMLElement[] {
  const changed = entry.task_changed === true ? [document.createTextNode(' '), el('span', 'muted fs12', "with the Task file's change")] : [];
  if (entry.kind === 'continue') {
    const line = el('div', '', 'Continue where you stopped.');
    line.append(...changed);
    return [line];
  }
  if (entry.kind === 'fix') {
    const items = fixItems(entry.fix);
    const block = el('div', 'block fixsec');
    const head = el('div', 'bh', `Fix ${entry.fix_n} sent to the Implementer `);
    head.append(el('span', 'muted light', counted(items.length, 'item')), ...changed);
    const intro = el('div', 'summary');
    intro.append(...prose((String(entry.fix ?? '').split(/\n\d+\. \[R/)[0] ?? '').trim()));
    const list = el('ul', 'findings');
    list.append(...items.map((item, index) => findingHtml(item, index, entry.it)));
    block.append(head, intro, list);
    if (raw) {
      block.append(toggleButton(entry.k, open ? 'Hide the full prompt' : 'Show the full prompt'));
    }
    if (raw && open) {
      block.append(el('pre', 'raw', entry.text));
    }
    return [block];
  }
  const what = { implement: 'The Implementer got the Task file', mr: 'MR preparation started', conflict: 'The Implementer is asked to resolve the merge conflict' }[entry.kind] ?? 'Prompt';
  const line = el('div');
  line.append(el('b', '', what));
  // Hide the MR prompt's first line because it addresses the Implementer.
  if (entry.kind !== 'mr') {
    line.append(' ', el('span', 'mono muted fs12', entry.first ?? ''));
  }
  if (raw) {
    line.append(' ', toggleButton(entry.k, open ? 'hide prompt' : 'prompt'));
  }
  const task = `${entry.k}/task`;
  if (entry.kind === 'implement') {
    line.append(' ', toggleButton(task, ui.open.has(task) ? 'hide Task' : 'Task'));
  }
  line.append(...changed);
  const nodes: HTMLElement[] = [line];
  if (raw && open) {
    nodes.push(el('pre', 'raw', entry.text));
  }
  if (entry.kind === 'implement' && ui.open.has(task)) {
    const view = state.taskView;
    if (view === null || view.text === null) {
      nodes.push(el('div', 'muted', 'Loading the Task file…'));
    } else {
      const text = el('pre', 'raw doc');
      text.append(...renderReport(view.text));
      nodes.push(text);
    }
  }
  return nodes;
}

function verdictBody(entry: Extract<ShownEntry, { t: 'verdict' }>, open: boolean): HTMLElement {
  const items = Array.isArray(entry.items) ? entry.items : [];
  const effective = entry.effective ?? entry.verdict;
  const block = el('div', open ? 'block' : 'block clamp');
  const head = el('div', 'bh', `${entry.who === 'codex' ? 'Codex check' : 'Claude review'} · round ${entry.it} `);
  head.append(el('span', `verdict ${effective === 'clean' ? 'clean' : 'fix'}`, effective === 'clean' ? 'clean' : 'asks for fixes'),
    el('span', 'muted light', items.length > 0 ? counted(items.length, entry.who === 'codex' ? 'finding' : 'note') : 'no findings'));
  block.append(head);
  if (typeof entry.summary === 'string' && entry.summary !== '') {
    const summary = el('div', 'summary');
    summary.append(...prose(entry.summary));
    block.append(summary, toggleButton(entry.k, open ? 'Show less' : 'Show the whole summary'));
  }
  if (items.length > 0) {
    const list = el('ul', 'findings');
    list.append(...items.map((item, index) => findingHtml(item, index, entry.it)));
    block.append(list);
  }
  return block;
}

interface SuggestionLike {
  path?: unknown;
  what?: unknown;
  why?: unknown;
  saves_lines?: unknown;
}
function suggestionItems(suggestions: readonly SuggestionLike[], it: unknown): HTMLElement {
  const list = el('ul', 'findings');
  list.append(...suggestions.map((item, index) => {
    const node = el('li', 'finding');
    node.append(el('span', 'fid', `#${index + 1}`), pathLink(item.path, it));
    const what = el('div', 'problem');
    what.append(...prose(item.what));
    const why = el('div', 'expected');
    why.append('Why: ', ...prose(item.why));
    node.append(what, why, el('div', 'expected', `saves about ${counted(Number(item.saves_lines) || 0, 'line')}`));
    return node;
  }));
  return list;
}

// Attribute settlements to a stop by time, through the next state entry if one is loaded.
function stopOutcome(entry: StateEntry, detail: JobDetail | null): string {
  const entries = shownEntries();
  const next = entries.slice(entries.indexOf(entry) + 1).find((later): later is StateEntry => later.t === 'state');
  const until = next?.ts ?? '￿';
  const settled = (detail?.ledger ?? []).filter((item) => item.settled !== null && item.settled !== undefined && item.settled.at >= String(entry.ts) && item.settled.at <= until);
  const ids = (decision: 'accept' | 'fix'): string[] => settled.filter((item) => item.settled?.decision === decision).map((item) => item.id);
  return [next === undefined ? '' : `Then: ${STATE_TEXT(next)}.`, ids('fix').length > 0 ? `You had ${ids('fix').join(', ')} fixed.` : '',
    ids('accept').length > 0 ? `Accepted risks: ${ids('accept').join(', ')}.` : ''].filter((part) => part !== '').join(' ');
}

const REVIEWER_NAMES: Readonly<Record<string, string>> = { claude: 'Claude', codex: 'Codex', user: 'You' };

// A null tick omits the checkbox. Null settleOff omits settlement buttons, and '' enables them.
function cardFinding(finding: StopFindings['findings'][number], it: number, ticked: boolean | null, settleOff: string | null): HTMLElement {
  const node = el('li', 'sf-finding');
  node.dataset.id = finding.id;
  const box = Object.assign(el('input'), { type: 'checkbox', checked: ticked === true });
  box.dataset.sfpick = finding.id;
  box.setAttribute('aria-label', `Fix ${finding.id}`);
  const head = el('div', 'sf-head');
  head.append(severityTag(finding.severity), el('span', 'sf-who', `${finding.reviewers.map((who) => REVIEWER_NAMES[who] ?? who).join(' and ')} ·`), pathLink(finding.path, it));
  const problem = el('div', 'problem');
  problem.append(...prose(finding.problem));
  const body = el('div', 'sf-body');
  body.append(head, problem, el('div', 'expected', `Expected: ${finding.expected}`),
    ...(finding.question === null ? [] : [el('div', 'sf-ask', `The Implementer asks: ${finding.question}`)]),
    ...(finding.dispute === null ? [] : [el('div', 'sf-ask', `${REVIEWER_NAMES[finding.dispute.reviewer] ?? finding.dispute.reviewer} reopens it: ${finding.dispute.reason}`)]));
  if (settleOff !== null) {
    const decide = el('div', 'decide');
    decide.append(...(['accept', 'fix'] as const).map((decision) => offButton(button('btn small', SETTLE_LABELS[decision], { settle: `${finding.id}:${decision}` }), settleOff)));
    body.append(decide);
  }
  node.append(...(ticked === null ? [] : [box]), body);
  return node;
}

const offButton = (node: HTMLButtonElement, reason: string): HTMLButtonElement => (lastReviewOff(node, reason), node);

function cardInput(text: string): void {
  const offer = cardOffer();
  const job = shownDetail()?.job ?? null;
  const send = $('sf-send');
  if (offer !== null && job !== null) {
    cardState(offer).draft = text;
    if (send !== null && isTag(send, 'button')) {
      offButton(send, cardSendOff(job));
    }
  }
}

// Clear a sent note only if the user hasn't edited it while the request was pending.
function cardSent(text: string): void {
  const offer = cardOffer();
  const note = $('sf-note');
  if (offer !== null && cardState(offer).draft === text) {
    cardState(offer).draft = '';
    if (note !== null && isTag(note, 'textarea')) {
      note.value = '';
    }
  }
}

function settle(id: string, decision: string): void {
  const job = state.detail?.job ?? null;
  if (job === null || availability('settle', job) !== '') {
    return;
  }
  void run('settle', keyOf(job), { id, decision, note: cardText() });
}

// The sentence of some stops is the job's message itself, and that of a judgement says all of it in the
// page's own words. At a step after Implement it is the last line, and stopInline has the lines before
// it. So the stop's block shows no whole message under any of these sentences.
const saysMessage = (job: JobRow, message: string): boolean => judgedStop(job) !== undefined || afterImplement(job.stop_code, message) !== undefined || jobStop(job).sentence(job).trim() === message.trim();

// With a stop explanation, keep actionable content visible and put full details behind the toggle.
function stopInline(job: JobRow, detail: JobDetail | null, shown: 'all' | 'controls' | 'text' = 'all'): HTMLElement[] {
  const code = job.stop_code ?? 'other';
  const buttons = ['simplify_offered', 'gate_rounds', 'iteration_limit'].includes(code);
  if ((shown === 'controls' && !buttons) || (shown === 'text' && code === 'simplify_offered')) {
    return [];
  }
  const message = typeof job.error?.message === 'string' ? job.error.message : '';
  const whole = (): HTMLElement[] => (message === '' || saysMessage(job, message) ? [] : [el('pre', 'raw', message)]);
  const last = detail === null ? null : iterationOf(detail, job.iteration);
  const findings = (items: readonly FindingLike[]): HTMLElement[] => {
    const list = el('ul', 'findings');
    list.append(...items.map((item, index) => findingHtml(item, index, job.iteration, shown === 'controls')));
    return items.length === 0 ? [] : [list];
  };
  switch (code) {
    case 'simplify_offered': {
      const items = detail === null ? (job.stop?.items ?? []) : offeredSuggestions(detail).items;
      return items.length === 0 ? [] : [suggestionItems(items, job.iteration)];
    }
    case 'escalated':
    case 'review_disputed':
    case 'review_churn':
      // The stop card owns these findings.
      return [];
    case 'gate_rounds':
      return findings(Array.isArray(last?.gate?.items) ? last.gate.items : (job.stop?.items ?? []));
    case 'gate_budget':
      return [el('div', '', `The Codex gate used ${typeof job.gate_tokens === 'number' ? job.gate_tokens.toLocaleString('en-US') : 'its'} tokens.`)];
    case 'iteration_limit':
      // Prefer the stop's recorded items over the latest verdicts.
      return findings(Array.isArray(job.stop?.items) ? job.stop.items : [...(last?.review?.items ?? []), ...(last?.gate?.items ?? [])]);
    case 'gate_failed':
      return typeof last?.gate?.error === 'string' ? [el('pre', 'raw', last.gate.error)] : whole();
    case 'review_failed': {
      // At a step after Implement the error of the iteration's own review is not what stopped the job.
      const before = afterImplement(code, message)?.before;
      if (before !== undefined) {
        return before === '' ? [] : [el('pre', 'raw', before)];
      }
      return typeof last?.review?.error === 'string' ? [el('pre', 'raw', last.review.error)] : whole();
    }
    case 'mr_conflict': {
      const files = /conflicts in (.+?);/.exec(message)?.[1];
      if (files === undefined) {
        return whole();
      }
      const list = el('div', 'flinks');
      list.append(...files.split(', ').map((path) => el('span', 'mono fs12', path)));
      return [list];
    }
    case 'worktree_remove_failed':
      return typeof job.worktree === 'string' ? [el('div', 'mono fs12', job.worktree)] : whole();
    case 'max_turns':
    case 'serve_restarted':
    case 'mr_serve_restarted':
    case 'publish_failed':
    case 'mr_empty':
    case 'mr_push_protected':
      return [];
    default:
      return whole();
  }
}

// Use live job data for the current stop and saved Stream entries for earlier stops.
function stopBlock(entry: StateEntry, live: boolean): HTMLElement {
  const job = live ? shownJob() : null;
  const detail = shownDetail();
  const offer = job === null ? null : cardOffer();
  const stop = job === null ? stopEntry(entry.stop_code, entry.msg) : jobStop(job);
  const decision = (job === null ? entry.stop_kind : job.stop_kind) === 'decision';
  const block = el('div', offer === null ? 'block stop' : 'block stop sf-card');
  const head = el('div', 'bh');
  if (offer !== null) {
    head.append(el('b', 'sf-title', 'Stopped: needs your call'));
  } else {
    head.append(el('span', decision ? 'verdict fix' : 'verdict stop', decision ? 'Your decision' : 'Stopped'), stop.reason);
  }
  if (typeof entry.code === 'string' && offer === null) {
    head.append(el('span', 'tag', entry.code));
  }
  block.append(head);
  if (job === null) {
    const outcome = stopOutcome(entry, detail);
    block.append(...[entry.msg, outcome].filter((text): text is string => typeof text === 'string' && text !== '').map((text) => el('div', 'muted', text)));
    return block;
  }
  block.id = 'stopblock';
  const explained = stopExplanation(job, detail);
  block.append(...(explained === null ? [] : [explanationBox(explained)]));
  if (offer !== null && detail !== null) {
    // Read actions from the same detail row as the composer.
    block.append(...stopCard(detail.job, detail, offer));
    return block;
  }
  if (explained === null || explained.output === null) {
    // Keep the stop's original details visible while the explanation is pending.
    block.append(el('div', '', stop.sentence(job)), ...stopInline(job, detail));
    return block;
  }
  const key = `${entry.k}/details`;
  block.append(...stopInline(job, detail, 'controls'), toggleButton(key, ui.open.has(key) ? 'Hide details' : 'Details'));
  if (ui.open.has(key)) {
    const more = el('div', 'stop-details');
    const text = stopInline(job, detail, 'text');
    const message = String(job.error?.message ?? '');
    more.append(el('div', '', stop.sentence(job)), ...text, ...(message === '' || saysMessage(job, message) || text.some((node) => node.textContent === message) ? [] : [el('pre', 'raw', message)]));
    block.append(more);
  }
  return block;
}

// An explanation belongs to the stop with the same timestamp and code.
// Null means none is usable. A null output with no error or end time is pending.
function stopExplanation(job: JobRow, detail: JobDetail | null): ExplanationRecord | null {
  const explained = detail?.explanation;
  if (explained === null || explained === undefined || typeof explained !== 'object' || job.state !== 'needs_human') {
    return null;
  }
  if (explained.stop?.at !== job.updated_at || explained.stop?.code !== (job.error?.code ?? '')) {
    return null;
  }
  if (explained.output === null || explained.output === undefined) {
    return typeof explained.error === 'string' || explained.ended_at !== null ? null : { ...explained, output: null };
  }
  return explained;
}

function explanationBox(explained: ExplanationRecord): HTMLElement {
  const box = el('div', 'explain');
  if (explained.output === null) {
    box.append(el('div', 'muted', 'Explaining…'));
    return box;
  }
  const { headline, explanation, choices, recommendation } = explained.output;
  box.append(el('b', 'explain-head', String(headline ?? '')), el('div', 'explain-text', String(explanation ?? '')));
  const list = el('ul', 'explain-choices');
  for (const choice of Array.isArray(choices) ? choices : []) {
    const item = el('li', '');
    item.append(el('span', 'explain-choice', String(choice.choice ?? '')));
    if (choice.recommended === true) {
      item.append(el('span', 'tag rec', 'Recommended'));
    }
    item.append(el('span', 'explain-effect', String(choice.effect ?? '')));
    list.append(item);
  }
  box.append(list);
  if (typeof recommendation === 'string' && recommendation !== '') {
    box.append(el('div', 'explain-rec', recommendation));
  }
  box.append(el('div', 'muted fs12', `Explained by ${String(explained.model ?? '')} · ${money(explained.cost_usd)}`));
  return box;
}

function entryBody(entry: ShownEntry, open: boolean): Array<Node | string> {
  switch (entry.t) {
    case 'tool': {
      const line = button('line', '', { toggle: entry.k });
      line.setAttribute('title', entry.res === undefined ? String(entry.line ?? '') : `${entry.line}  → ${entry.res.out}`);
      line.append(...toolLine(entry));
      if (!open) {
        return [line];
      }
      const more = el('div', 'more');
      more.append(el('span', 'lbl', 'Input'), el('pre', '', String(entry.detail ?? '')));
      if (entry.res !== undefined) {
        more.append(el('span', 'lbl', 'Output'), el('pre', '', entry.res.result));
      }
      return [line, more];
    }
    case 'text': {
      const text = String(entry.text ?? '');
      const lines = text.split('\n').length;
      const body = el('div', 'prose');
      if (entry.who === 'codex' && /^\[withheld/.test(text)) {
        body.append(el('span', 'muted', '(message withheld by the factory)'));
      } else {
        body.append(...prose(text));
      }
      return lines > CLAMP_LINES ? [body, toggleButton(entry.k, open ? 'Show less' : `Show all ${lines} lines`)] : [body];
    }
    case 'result':
      return [['Turn ended', typeof entry.turns === 'number' ? counted(entry.turns, 'turn') : null, typeof entry.ms === 'number' ? dur(entry.ms) : null,
        `session ${money(entry.cost)}`].filter((part) => part !== null).join(' · ')];
    case 'state': {
      if (entry.to === 'needs_human') {
        return [stopBlock(entry, entry.k === stopKey())];
      }
      const nodes = [el('b', '', STATE_TEXT(entry)), el('span', 'tag', `${entry.from ?? '–'} → ${entry.to}`)];
      if (typeof entry.msg === 'string' && entry.msg !== '') {
        nodes.push(el('span', '', entry.msg));
      }
      return nodes;
    }
    case 'prompt':
      return promptBody(entry, open);
    case 'verdict':
      return [verdictBody(entry, open)];
    case 'changes':
      return [changesEntry(entry)];
    case 'tests':
    case 'tests_result':
      return testsBody(entry, open);
    case 'simplify': {
      const suggestions = Array.isArray(entry.suggestions) ? entry.suggestions : [];
      const block = el('div', 'block');
      const head = el('div', 'bh', `Simplification pass · iteration ${entry.it} `);
      head.append(el('span', 'muted light', suggestions.length > 0 ? `${counted(suggestions.length, 'suggestion')}, saves about ${counted(entry.saves_lines ?? 0, 'line')}` : 'no suggestion'));
      block.append(head);
      if (suggestions.length > 0) {
        block.append(suggestionItems(suggestions, entry.it));
      }
      return [block];
    }
    case 'last_review': {
      const error = typeof entry.error === 'string' ? entry.error.split('\n')[0] : null;
      return [button('line', error !== null ? `Last review failed: ${error}` : `Last review: ${counted(entry.comments ?? 0, 'comment')}`, { lr: `panel:${entry.it}` })];
    }
    case 'own_step':
      return [ownStepBlock(entry)];
    case 'user': {
      const block = el('div', 'block you');
      const text = el('div', 'prose');
      text.append(...prose(entry.text));
      block.append(text);
      if (entry.task_changed === true) {
        block.append(el('span', 'muted fs12', "with the Task file's change"));
      }
      block.append(...imagesLine(entry));
      return [block];
    }
    default:
      return [String(entry.text ?? '')];
  }
}

const isWho = (value: unknown): value is StreamWho => typeof value === 'string' && Object.hasOwn(WHO, value);
// Among the workflow steps before the first change Claude reads for a step, not as the reviewer. The
// group tells it, because the entries of a step's session carry iteration 1. A step that Codex read is
// no check, wherever it stands.
function entryHtml(entry: ShownEntry, prevWho: string | null, inSteps: boolean): { node: HTMLElement; label: string } {
  const open = ui.open.has(entry.k);
  const who = isWho(entry.who) ? entry.who : 'factory';
  const label = entry.t === 'state' ? 'State' : entry.t === 'prompt' ? 'Factory' : inSteps && who === 'claude' ? 'Workflow step'
    : entry.t === 'own_step' && entry.executor === 'codex' ? 'Codex' : WHO[who];
  const cont = prevWho === label && ['tool', 'text', 'result'].includes(entry.t);
  const lines = entry.t === 'text' ? String(entry.text ?? '').split('\n').length : 0;
  const node = el('li', `e e-${/^[a-z_]+$/.test(String(entry.t)) ? entry.t : 'note'} who-${who}${open ? ' open' : ''}${entry.t === 'tool' && entry.res?.err ? ' err' : ''}${!open && lines > CLAMP_LINES ? ' clamp' : ''}`);
  node.dataset.k = entry.k;
  const body = el('div', 'body');
  body.append(...entryBody(entry, open));
  node.append(el('span', 'ts', clock(entry.ts)), el('span', cont ? 'who cont' : 'who', label), body);
  return { node, label };
}

function renderStream(): void {
  renderRounds();
}

// Redraw only if the affected entry is loaded.
function redrawWhere(test: (entry: ShownEntry) => boolean): void {
  if (shownEntries().some(test)) {
    renderRounds();
  }
}

// Prefer the jobs payload because it carries current stop counts, such as gate token usage.
function shownJob(): JobRow | null {
  if (ui.job === null) {
    return null;
  }
  return jobByKey(ui.job) ?? shownDetail()?.job ?? null;
}

function shownDetail(): JobDetail | null {
  return ui.job !== null && state.detail !== null && keyOf(state.detail.job) === ui.job ? state.detail : null;
}

function stopKey(): string | null {
  if (shownJob()?.state !== 'needs_human') {
    return null;
  }
  for (let index = state.entries.length - 1; index >= 0; index -= 1) {
    const entry = shownEntries()[index];
    if (entry?.t === 'state' && entry.to === 'needs_human') {
      return entry.k;
    }
  }
  return null;
}

// Include explanation and action changes so the stop redraws even if the job row is unchanged.
function stopSignature(): string {
  const job = shownJob();
  const detail = state.detail;
  const last = detail === null ? null : iterationOf(detail, detail.job.iteration);
  return JSON.stringify([stopKey(), job?.state, job?.error, job?.stop, job?.gate_tokens, job?.worktree, job?.iteration, detail?.ledger, last?.simplify, last?.review, last?.gate,
    detail === null ? '' : ['settle', 'accept', 'say'].map((action) => availability(action, detail.job)), detail?.explanation ?? null, detail?.stop_findings ?? null,
    detail?.settle_ids ?? null, state.confirm !== null, detail?.job.actions ?? null]);
}

// Refresh the composer when the stop card takes over or gives back its message field and actions.
function refreshStop(): void {
  const signature = stopSignature();
  if (signature !== state.stopSig) {
    state.stopSig = signature;
    redrawWhere((entry) => entry.t === 'state' && entry.to === 'needs_human');
    syncCardOwner();
  }
}

function toolOf(id: string): ToolEntry | null {
  for (let index = state.entries.length - 1; index >= 0; index -= 1) {
    const entry = shownEntries()[index];
    if (entry?.t === 'tool' && entry.id === id) {
      return entry;
    }
  }
  return null;
}

// Tests and e2e may share a run ID, so join results by check as well.
function testsOf(run: string, check: TestsEntry['check']): TestsEntry | null {
  for (let index = state.entries.length - 1; index >= 0; index -= 1) {
    const entry = shownEntries()[index];
    if (entry?.t === 'tests' && entry.run === run && entry.check === check) {
      return entry;
    }
  }
  return null;
}

// Paged and live entries share keys. Skip duplicates and track results attached to existing rows.
function takeEntries(list: unknown): { added: ShownEntry[]; joined: ShownEntry[] } {
  const added: ShownEntry[] = [];
  const joined: ShownEntry[] = [];
  for (const raw of Array.isArray(list) ? (list as unknown[]) : []) {
    if (!isRecord(raw) || typeof raw.k !== 'string' || state.seen.has(raw.k)) {
      continue;
    }
    const entry = raw as StreamEntry;
    state.seen.add(entry.k);
    if (entry.t === 'tool_result') {
      const tool = typeof entry.id === 'string' && entry.id !== '' ? toolOf(entry.id) : null;
      if (tool !== null) {
        tool.res = { out: String(entry.out ?? ''), result: String(entry.result ?? ''), err: entry.err === true };
        if (!joined.includes(tool) && !added.includes(tool)) {
          joined.push(tool);
        }
      }
      continue;
    }
    if (entry.t === 'tests_result') {
      const run = typeof entry.run === 'string' && entry.run !== '' ? testsOf(entry.run, entry.check) : null;
      if (run !== null) {
        run.res = entry;
        if (!joined.includes(run) && !added.includes(run)) {
          joined.push(run);
        }
        continue;
      }
    }
    state.entries.push(entry);
    added.push(entry);
  }
  return { added, joined };
}

function showEntries(list: unknown): void {
  const { added, joined } = takeEntries(list);
  if (added.length === 0 && joined.length === 0) {
    return;
  }
  renderRounds();
  // The entries come after the detail, and the first one of a step makes its name a link.
  if (shownDetail()?.own_steps !== undefined && added.some((entry) => ownEntryStep(entry) !== undefined)) {
    renderHead();
  }
  // A newly loaded stop can take over the composer's message field and actions.
  syncCardOwner();
  // Retry focus after the stop block has rendered.
  applyWantedFocus();
}

// If paging fails, start the live stream at the first unread log line.
async function loadStream(key: string): Promise<void> {
  const token = {};
  state.streamLoad = token;
  for (;;) {
    let page: StreamPage | null;
    try {
      page = payload<StreamPage | null>(await getText(`api/jobs/${jobPath(key)}/stream?from=${state.lastLine}`));
    } catch { // Failed or invalid page: resume from this cursor over the live stream.
      page = null;
    }
    if (state.streamLoad !== token || state.key !== key) {
      return;
    }
    if (page === null) {
      break;
    }
    const ended = page.end === true && !state.streamEnd;
    state.streamEnd = page.end === true;
    showEntries(page.entries);
    // Redraw the counts as final even if the last page added no entries.
    if (ended) {
      renderRounds();
    }
    const next = Number(page.next);
    const moved = Number.isInteger(next) && next > state.lastLine;
    if (moved) {
      state.lastLine = next;
    }
    if (page.end === true || !moved) {
      break;
    }
  }
  state.streamLoad = null;
  openStream();
  if (ui.screen === 'stream' && ui.job === key) {
    const wrap = byId('streamwrap');
    wrap.scrollTop = wrap.scrollHeight;
  }
}

const entries = (): HTMLElement[] => [...byId('stream').querySelectorAll<HTMLElement>('li.e')];

function markSel(scroll: boolean): void {
  const all = entries();
  all.forEach((node) => node.classList.remove('sel'));
  const selected = ui.sel >= 0 ? all[ui.sel] : undefined;
  if (selected !== undefined) {
    selected.classList.add('sel');
    if (scroll) {
      selected.scrollIntoView({ block: 'nearest' });
    }
  }
}

function toggle(key: string): void {
  if (ui.open.has(key)) {
    ui.open.delete(key);
  } else {
    ui.open.add(key);
  }
  const [k, part] = key.split('/');
  const entry = shownEntries().find((candidate) => candidate.k === k);
  if (entry === undefined) {
    return;
  }
  redrawWhere((candidate) => candidate === entry);
  if (part === 'task' && ui.open.has(key)) {
    void loadTaskView();
  } else if (part === 'report' && ui.open.has(key) && state.key !== null) {
    const shown = state.key;
    void iterationText(shown, entry.it, 'report').then((text) => {
      if (text !== undefined && state.key === shown) {
        redrawWhere((candidate) => candidate === entry);
      }
    });
  }
}

