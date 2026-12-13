// health.js, the health checks of the top bar's health dot, built from web/health.ts into
// dist/web/: grey with "Checking…" beside it until the first check has run; then green only when
// every enabled check passes ("off", not configured, is not enabled), and red when one is down,
// recovering or warning (no usable classic proof, or one more than 24 hours old), or when the
// stream stays lost for more than 30 s (sf serve does not answer). Its title and accessible label
// say the same in words. A click opens the health details under it: "Checking…" before the first
// check, then "N of M checks down · checked <age>", the failing checks with their detail and since,
// then the passing ones one line each, read again from api/health. Escape and a click outside close
// it (routing.js). The stream's health events (main.js) bring the checks. A classic script, loaded
// before main.js, sharing the page's globals with the others: no import or export.
'use strict';

// How long the stream may be lost before the pill says sf serve does not answer.
const HEALTH_LOST_MS = 30000;

interface HealthPage {
  // The checks of the last health event or read; null before the first.
  checks: HealthCheck[] | null;
  // When this page received them (Date.now()), for the popover's "checked <age>".
  at: number | null;
  // The stream is lost for more than HEALTH_LOST_MS.
  lost: boolean;
  lostTimer: ReturnType<typeof setTimeout> | null;
  open: boolean;
}

const health: HealthPage = { checks: null, at: null, lost: false, lostTimer: null, open: false };

// Whether a check has run: the checks of an event or a read, at least one.
const healthChecked = (): boolean => health.checks !== null && health.checks.length > 0;

// The dot's colour, its words beside it ("Checking…" only) and its words in full (its title and
// label). The lost stream counts once checks have arrived; before, the dot stays grey.
function healthLight(): { colour: 'red' | 'green' | 'unknown'; short: string; words: string } {
  const checks = health.checks;
  if (checks === null || checks.length === 0) {
    return { colour: 'unknown', short: 'Checking…', words: 'Factory health: checking…' };
  }
  if (health.lost) {
    return { colour: 'red', short: '', words: 'Factory health: sf serve does not answer' };
  }
  const of = (status: HealthStatus): HealthCheck[] => checks.filter((check) => check.status === status);
  const labels = (status: HealthStatus): string => of(status).map((check) => check.label).join(', ');
  const failing = FAILING.filter((status) => of(status).length > 0);
  if (failing.length > 0) {
    return { colour: 'red', short: '', words: `Factory health: ${failing.map((status) => `${status}: ${labels(status)}`).join('; ')}` };
  }
  return { colour: 'green', short: '', words: 'Factory health: every check passes' };
}

// The checks shown with their detail and since: down, recovering and warning (the Classic engine's
// proof time and source, or why there is none).
const FAILING: readonly HealthStatus[] = ['down', 'recovering', 'warning'];

// "since 10:43" today, "since 2026-11-08 10:43" before; the exact moment in its title.
function sinceEl(ts: unknown): HTMLElement {
  const node = timeEl(ts);
  const text = node.textContent ?? '';
  node.textContent = text.slice(0, 10) === localTime(new Date().toISOString()).slice(0, 10) ? text.slice(11, 16) : text.slice(0, 16);
  return node;
}

// The time since the checks came (core.js ago).
const checkedAge = (): string => ago(health.at ?? Date.now());

function renderHealthPanel(): void {
  const checks = health.checks ?? [];
  const down = checks.filter((check) => check.status === 'down').length;
  byId('health-head').textContent = !healthChecked() ? 'Checking… The first checks come with the page\'s connection to sf serve.' : `${down} of ${checks.length} checks down · checked ${checkedAge()}`;
  const rows: HTMLElement[] = [];
  if (health.lost && healthChecked()) {
    rows.push(el('li', 'hlost', 'sf serve does not answer: the checks below are the last ones it sent.'));
  }
  // The failing checks first, each with its detail and since; then the others one line each.
  for (const check of checks.filter((row) => FAILING.includes(row.status))) {
    const row = el('li', `hrow ${check.status}`);
    const head = el('div', 'hhead');
    head.append(el('span', `hdot ${check.status}`), el('b', '', check.label), el('span', 'hstatus', check.status));
    const since = el('span', 'hsince', 'since ');
    since.append(sinceEl(check.since));
    row.append(head, el('div', 'hdetail', check.detail), since);
    rows.push(row);
  }
  for (const check of checks.filter((row) => !FAILING.includes(row.status))) {
    const row = el('li', `hline ${check.status}`);
    row.title = `${check.label}: ${check.detail}`;
    row.append(el('span', `hdot ${check.status}`), el('span', 'hlabel', check.label), el('span', 'hdt', check.detail));
    rows.push(row);
  }
  byId('health-list').replaceChildren(...rows);
}

// The dot: its colour, its words, its title and label.
function renderPill(): void {
  const pill = byId('health-light');
  const { colour, short, words } = healthLight();
  pill.className = `hlight ${colour}`;
  byId('health-words').textContent = short;
  pill.title = `${words}${words.endsWith('…') ? '' : '.'} Click for the details.`;
  pill.setAttribute('aria-label', words);
  pill.setAttribute('aria-expanded', String(health.open));
}

function renderHealth(): void {
  renderPill();
  byId('health-panel').hidden = !health.open;
  if (health.open) {
    renderHealthPanel();
  }
}

// The stream answers (it opened, or an event came): the pill shows the checks again.
function healthStreamUp(): void {
  // The stream's state on the pill (data-stream): live, or down while it reconnects.
  byId('health-light').dataset.stream = 'live';
  clearTimeout(health.lostTimer ?? undefined);
  health.lostTimer = null;
  if (health.lost) {
    health.lost = false;
    renderHealth();
  }
}

// The stream is lost (or the page's first read failed): red once it stays lost for HEALTH_LOST_MS.
function healthStreamDown(): void {
  byId('health-light').dataset.stream = 'down';
  if (health.lostTimer !== null || health.lost) {
    return;
  }
  health.lostTimer = setTimeout(() => {
    health.lostTimer = null;
    health.lost = true;
    renderHealth();
  }, HEALTH_LOST_MS);
}

function setChecks(checks: HealthCheck[]): void {
  health.checks = checks;
  health.at = Date.now();
}

// The checks of a health event.
function onHealthEvent(data: string): void {
  const checks = payload<HealthCheck[]>(data);
  setChecks(Array.isArray(checks) ? checks : []);
  healthStreamUp();
  renderHealth();
}

// The popover opens with the checks read again (their details move on between status changes).
function toggleHealth(): void {
  health.open = !health.open;
  renderHealth();
  if (health.open) {
    getText('api/health').then((text) => {
      const checks = payload<HealthCheck[]>(text);
      if (Array.isArray(checks)) {
        setChecks(checks);
        renderHealth();
      }
    }, () => undefined);
  }
}

// The popover closes (Escape, a click outside it); focus: the pill takes the focus back. False
// when it was not open.
function closeHealth(focus: boolean): boolean {
  if (!health.open) {
    return false;
  }
  toggleHealth();
  if (focus) {
    byId('health-light').focus();
  }
  return true;
}

function initHealth(): void {
  byId('health-light').addEventListener('click', toggleHealth);
  renderHealth();
}
