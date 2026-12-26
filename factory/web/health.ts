// health.js, the header health indicator and its details. The stream can go down while checks are cached.
'use strict';

const HEALTH_LOST_MS = 30000;

interface HealthPage {
  // Null until the first event or read.
  checks: HealthCheck[] | null;
  // Receipt time in epoch milliseconds.
  at: number | null;
  // The stream loss timer expired.
  lost: boolean;
  lostTimer: ReturnType<typeof setTimeout> | null;
  open: boolean;
}

const health: HealthPage = { checks: null, at: null, lost: false, lostTimer: null, open: false };

const healthChecked = (): boolean => health.checks !== null && health.checks.length > 0;

// Keep the dot grey until checks arrive, even if the stream loss timer expires.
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

const FAILING: readonly HealthStatus[] = ['down', 'recovering'];

// Keep the original timestamp in the tooltip when shortening the visible time.
function sinceEl(ts: unknown): HTMLElement {
  const node = timeEl(ts);
  const text = node.textContent ?? '';
  node.textContent = text.slice(0, 10) === localTime(new Date().toISOString()).slice(0, 10) ? text.slice(11, 16) : text.slice(0, 16);
  return node;
}

const checkedAge = (): string => ago(health.at ?? Date.now());

function renderHealthPanel(): void {
  const checks = health.checks ?? [];
  const down = checks.filter((check) => check.status === 'down').length;
  byId('health-head').textContent = !healthChecked() ? 'Checking… The first checks come with the page\'s connection to sf serve.' : `${down} of ${checks.length} checks down · checked ${checkedAge()}`;
  const rows: HTMLElement[] = [];
  if (health.lost && healthChecked()) {
    rows.push(el('li', 'hlost', 'sf serve does not answer: the checks below are the last ones it sent.'));
  }
  // Recovering checks get detailed rows. Only down checks count in the heading.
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

function healthStreamUp(): void {
  byId('health-light').dataset.stream = 'live';
  clearTimeout(health.lostTimer ?? undefined);
  health.lostTimer = null;
  if (health.lost) {
    health.lost = false;
    renderHealth();
  }
}

// Keep the first outage timer so repeated reconnect failures cannot postpone the warning.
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

function onHealthEvent(data: string): void {
  const checks = payload<HealthCheck[]>(data);
  setChecks(Array.isArray(checks) ? checks : []);
  healthStreamUp();
  renderHealth();
}

// Fetch details on open because they can change between health events.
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
