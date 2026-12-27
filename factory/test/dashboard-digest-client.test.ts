// The Digest page (web/reports.ts, web/digest-brief.ts, web/digest-cards.ts, the Worklog row of
// web/worklog.ts), run under node:vm against the fake page of test/support/fake-dom.ts with the
// browser's clock fixed: the header (the day, the period, made at, a known cost; the switch,
// Earlier digests and Generate now on the right); Waits on you (its rows in order with their count,
// ages from the digest's start, risks without an age, "Nothing waits on you"); where the Worklog row
// goes (above loading, no digest, a read's error, the Repositories cards, a failed model call); a
// card per daily (Since Friday or Yesterday, Done by and Next, Problems, the themed items and their
// keys), Working now with the long pauses folded, the cards of apps with only jobs, the fold of
// what a daily was made from; Merged by colleagues; the folds kept across redraws; Copy for the stand-up in each mode; an older
// record's texts; the footer from the stream's workspaces event (first and later, without the
// worklog, kept across a lost stream; unreadable, unscheduled, weekdays rolling over); and the
// Repositories tab. Script checks, not browser acceptance: the layout is
// test/browser/digest-page.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type FakeElement, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
// UTC+2 in November: a span's first day and the digest's day differ from their UTC dates.
process.env.TZ = 'Europe/Sofia';

const ID = '20261109T050000Z-scheduled';
// Monday 2026-11-09 07:00 local; yesterday from Friday 00:00 local (Thursday in UTC).
const MONDAY = { started_at: '2026-11-09T05:00:00.000Z', daily_days: { yesterday: { from: '2026-11-05T22:00:00.000Z', to: '2026-11-08T22:00:00.000Z' }, today: { from: '2026-11-08T22:00:00.000Z', to: '2026-11-09T05:00:00.000Z' } } };
// Wednesday 2026-11-11 03:00 local (01:00 UTC); yesterday from Tuesday 00:00 local (Monday 22:00 UTC).
const WEDNESDAY = { started_at: '2026-11-11T01:00:00.000Z', daily_days: { yesterday: { from: '2026-11-09T22:00:00.000Z', to: '2026-11-10T22:00:00.000Z' }, today: { from: '2026-11-10T22:00:00.000Z', to: '2026-11-11T01:00:00.000Z' } } };

// A model text: the local text and its English; a themed item.
const t = (text: string, en: string) => ({ text, en });
const item = (topic: [string, string], text: [string, string], tickets: string[]) => ({ topic: t(...topic), text: t(...text), tickets });

function git(landed: Array<Record<string, unknown>>) {
  return { main: 'main', me: 'me@example.invalid', landed, branches: [], my_commits: [], notes: [] };
}
function landedEntry(sha: string, date: string, extra: Record<string, unknown> = {}) {
  return { sha, full_sha: `${sha}000000`, author: 'Ana', mine: false, date, subject: `SHOP-7: Subject ${sha}`, merge: false, ticket: 'SHOP-7', why: '', files: [], files_total: 0, dirs: ['src'], stat: '1 file', ...extra };
}
function workspace(name: string, app: string, extra: Record<string, unknown> = {}) {
  return { name, app, description: null, description_source: null, track: true, my_work: true, fetch: { status: 'ok', message: null, last_fetch_ok_at: null, notes: [] }, git: git([]), error: null, ...extra };
}
function job(ticket: string, state: string, since: string, app = 'shop', extra: Record<string, unknown> = {}) {
  return { workspace: 'api', app, ticket, title: `The ${ticket} work`, state, stop_code: null, iteration: 3, since, ...extra };
}

const SHOP_DAILY = {
  app: 'shop', workspaces: ['api'],
  yesterday: [
    item(['Поръчките', 'The orders'], ['Магазинът ги показва.', 'The shop shows them.'], ['SHOP-8']),
    item(['Отчетите', 'The reports'], ['Има нови отчети.', 'There are new reports.'], ['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4']),
    item(['Подредба', 'Tidying'], ['Кодът е подреден.', 'The code is tidy.'], []),
  ],
  today_done: [item(['Плащания', 'Payments'], ['Картите минават.', 'Cards go through.'], ['SHOP-5', 'SHOP-6', 'SHOP-7'])],
  problems: [t('SHOP-8 изостава.', 'SHOP-8 is behind.')], plan: [t('Обнови SHOP-8.', 'Update SHOP-8.')], next: [t('SHOP-8: довърши.', 'SHOP-8: finish.')],
};

// A Bulgarian record of one app (shop: api and web) with every part filled.
function record(extra: Record<string, unknown> = {}) {
  return {
    id: ID, trigger: 'scheduled', ended_at: '2026-11-09T05:02:00.000Z', period: { from: '2026-11-06T06:00:00.000Z', to: '2026-11-09T05:00:00.000Z' },
    model: 'sonnet', language: 'Bulgarian', notes: [], cost_usd: 0.2, error: null, counts: { landed: 1, live_branches: 0, impact: 1 },
    workspaces: [
      workspace('api', 'shop', {
        git: git([
          landedEntry('aaa1', '2026-11-09T03:00:00.000Z'), landedEntry('bbb2', '2026-11-06T09:00:00.000Z', { ticket: null, subject: 'Old cleanup' }), landedEntry('ccc3', '2026-11-09T04:00:00.000Z', { mine: true }),
          landedEntry('ddd4', '2026-11-08T09:00:00.000Z'), landedEntry('eee5', '2026-11-07T09:00:00.000Z'), landedEntry('fff6', '2026-11-09T04:30:00.000Z'),
        ]),
      }),
      workspace('web', 'shop', { git: null }),
    ],
    daily_sources: [{ app: 'shop', workspaces: ['api'], commits: [{ sha: 'ccc3', ref: 'SHOP-8', date: '2026-11-09T04:00:00.000Z', subject: 'SHOP-8: mine', why: '', stat: '', workspace: 'api' }], jobs: [{ workspace: 'api', ticket: 'SHOP-5', title: 'Payments', state: 'merged', at: '2026-11-09T04:00:00.000Z', branch: 'SHOP-5' }], open_branches: [] }],
    output: {
      repos: [{ name: 'api', headline: t('Списъкът слезе.', 'The list landed.'), merged: [{ sha: 'aaa1', problem: t('Магазинът показва поръчките.', 'The shop shows its orders.') }], branches: [], impact_on_me: [t('SHOP-8 трябва да се обнови.', 'SHOP-8 needs the latest changes.')] }],
      cross_repo: [
        { ticket: 'SHOP-7', by_workspace: { api: t('Крайна точка.', 'An endpoint.'), web: t('Страница.', 'A page.') }, for_me: t('Виж SHOP-7.', 'See SHOP-7.') },
        { ticket: 'SHOP-6', by_workspace: { api: t('Нищо.', 'Nothing.') }, for_me: t('', '') },
      ],
      dailies: [SHOP_DAILY],
    },
    in_progress: [
      // Out of order: Waits on you puts needs_human first, then ready_for_human_review, then handed_over.
      job('SHOP-12', 'handed_over', '2026-11-09T04:30:00.000Z'),
      // Exactly four days before the digest's start: bold amber.
      job('SHOP-9', 'needs_human', '2026-11-05T05:00:00.000Z', 'shop', { stop_code: 'gate_failed' }),
      // One second less: three days.
      job('SHOP-11', 'ready_for_human_review', '2026-11-05T05:00:01.000Z'),
      job('SHOP-13', 'handed_over', '2026-11-08T05:00:00.000Z'),
      job('SHOP-10', 'working', '2026-11-08T10:00:00.000Z'),
      // Paused for more than a week (folded), and for exactly a week (shown).
      job('SHOP-14', 'paused', '2026-11-02T04:59:59.000Z'),
      job('SHOP-15', 'paused', '2026-11-02T05:00:00.000Z'),
      // Apps without a daily: their cards in the order of their first job.
      job('DOC-1', 'waiting_limit', '2026-11-09T03:00:00.000Z', 'docs'),
      job('TL-3', 'starting', '2026-11-09T04:00:00.000Z', 'tools'),
      job('DOC-2', 'awaiting_review', '2026-11-09T03:30:00.000Z', 'docs'),
    ],
    ...MONDAY, ...extra,
  };
}

// A localStorage over a map, shared by the pages of one test (a reload keeps it).
function storage(items = new Map<string, string>()) {
  return { items, getItem: (name: string): string | null => items.get(name) ?? null, setItem: (name: string, value: string): void => void items.set(name, value) };
}

// The page's Date with now fixed at iso; any other date as usual.
function clockAt(iso: string): DateConstructor {
  const fixed = Date.parse(iso);
  class Fixed extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(fixed);
      } else {
        super(...(args as [number, number]));
      }
    }

    static override now(): number {
      return fixed;
    }
  }
  return Fixed as unknown as DateConstructor;
}

const SETTINGS = { times: ['10:45', '08:30'], weekdays_only: true, language: 'Bulgarian' };
const FOLLOWED = [{ name: 'api', path: '/srv/api', app: 'shop', liveJobs: 0, problem: null, handoff: null, color: 'teal', digest: { track: true, my_work: true } }];
const WORKLOG_SETTINGS = { on: true, command: 'propose.sh', command_default: true, day_minutes: 480, site: null, hook: null, jira_account_id: null, command_ok: true, command_problem: null };
const day = (date: string, state: string) => ({ date, state, total_minutes: 480, rows: 2, dismiss_reason: null, failure_reason: null });
const worklogOf = (...open: Array<ReturnType<typeof day>>) => ({ settings: WORKLOG_SETTINGS, open, history: [], running: null });

interface Open {
  store?: ReturnType<typeof storage>;
  // The digest's settings of the workspaces event; null: no event.
  settings?: unknown;
  workspaces?: unknown;
  now?: string;
  worklog?: unknown;
  // The list's digests; the record is read unless pending.
  digests?: unknown[];
  pending?: boolean;
}

// The digest page with the record on its default tab (the Brief); Copy writes to the returned
// clipboard; the workspaces event gives the settings unless settings is null; api/worklog answers
// only with a worklog.
async function openDigest(data: Record<string, unknown>, options: Open = {}): Promise<{ page: Page; copied: string[] }> {
  const copied: string[] = [];
  const clipboard = { writeText: async (text: string): Promise<void> => void copied.push(text) };
  const digests = options.digests ?? [{ id: ID, trigger: 'scheduled', period: data.period, ended_at: data.ended_at, counts: data.counts, cost_usd: 0.2, error: null }];
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs: [] };
    }
    if (path === 'api/digests') {
      return { running: false, digests };
    }
    if (path === 'api/worklog') {
      return options.worklog;
    }
    return path === `api/digests/${ID}` && options.pending !== true ? data : undefined;
  }, clipboard, { localStorage: options.store ?? storage(), Date: clockAt(options.now ?? '2026-11-09T05:00:00.000Z') });
  page.location.hash = `#digest/${ID}`;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  page.streams.at(-1)!.emit('open');
  const settings = options.settings === undefined ? SETTINGS : options.settings;
  if (settings !== null) {
    page.streams.at(-1)!.emit('workspaces', { workspaces: options.workspaces ?? FOLLOWED, handoff_default: 'checkout', digest: settings });
  }
  await page.flush();
  return { page, copied };
}

const digest = (page: Page): FakeElement => page.$('digest');
const body = (page: Page): FakeElement => digest(page).querySelector('.dg-body')!;
const tabs = (page: Page): string[] => digest(page).querySelectorAll('[role="tab"]').map((node) => node.textContent);
const tab = (page: Page, index: number): FakeElement => digest(page).querySelectorAll('[role="tab"]')[index]!;
const waits = (page: Page): FakeElement => digest(page).querySelector('.dg-waits')!;
const waitRows = (page: Page): FakeElement[] => waits(page).querySelectorAll('.dg-wait');
const card = (page: Page, app: string): FakeElement => digest(page).querySelector(`.dg-card[data-app="${app}"]`)!;
const part = (page: Page, app: string, name: string): FakeElement => card(page, app).querySelector(`.dg-part.dg-${name}`)!;
const texts = (nodes: FakeElement[]): string[] => nodes.map((node) => node.textContent);
// The last fold of the shop card: what its daily was made from.
const sourceFold = (page: Page): FakeElement => card(page, 'shop').querySelectorAll('details').at(-1)!;
const foot = (page: Page): string => digest(page).querySelector('.dg-foot')!.textContent;
const langButtons = (page: Page): FakeElement[] => digest(page).querySelectorAll('[data-dglang]');
const classOf = (node: FakeElement | null | undefined): string => node?.className ?? '';

async function choose(page: Page, lang: 'local' | 'en' | 'both'): Promise<void> {
  langButtons(page).find((node) => node.dataset.dglang === lang)!.click();
  await page.flush();
}

async function copy(page: Page, copied: string[], app = 'shop'): Promise<string> {
  card(page, app).querySelector('[data-dg="copy"]')!.click();
  await page.flush();
  return copied.at(-1)!;
}

test('digest client: the header: the local day, the period it covers, made at and a known cost; the switch, Earlier digests, a secondary Generate now and the link to Digest settings on the right; both tabs', async () => {
  const { page } = await openDigest(record());
  const head = digest(page).querySelector('.jhead')!;
  assert.deepEqual([head.querySelector('h2')!.textContent, digest(page).getAttribute('aria-label')], ['Digest', 'Digest']);
  // Both (the default): the Bulgarian line and the cost, then the English line, muted, below.
  const english = 'Monday 9 November · covers Friday 6 November 08:00 to Monday 9 November 07:00 · made at 07:02';
  const bulgarian = 'понеделник, 9 ноември · обхваща петък, 6 ноември 08:00 до понеделник, 9 ноември 07:00 · съставен в 07:02';
  const line = (node: FakeElement): string[] => node.querySelector('.t2')!.children.map((child) => `${classOf(child as FakeElement)}: ${(child as FakeElement).textContent}`);
  assert.deepEqual(line(head), [`dg-period: ${bulgarian}`, 'dg-cost: $0.20', `dg-period dg-en muted fs12: ${english}`]);
  // Bulgarian alone, English alone; another language's record in English.
  await choose(page, 'local');
  assert.deepEqual(line(digest(page).querySelector('.jhead')!), [`dg-period: ${bulgarian}`, 'dg-cost: $0.20']);
  await choose(page, 'en');
  assert.deepEqual(line(digest(page).querySelector('.jhead')!), [`dg-period: ${english}`, 'dg-cost: $0.20']);
  await choose(page, 'both');
  const german = await openDigest(record({ language: 'Deutsch' }));
  assert.deepEqual(line(digest(german.page).querySelector('.jhead')!), [`dg-period: ${english}`, 'dg-cost: $0.20']);
  const tools = head.querySelector('.tools')!;
  assert.deepEqual(tools.children.map((node) => classOf(node as FakeElement)), ['dg-lang seg2', 'dg-pick', 'btn', 'linkish']);
  assert.deepEqual([tools.querySelector('a')!.textContent, tools.querySelector('a')!.href], ['Digest settings', '#settings/digest']);
  assert.equal(tools.querySelector('[data-dg="generate"]')!.textContent, 'Generate now');
  assert.deepEqual(texts(langButtons(page)), ['Bulgarian', 'English', 'Both']);
  assert.deepEqual(tabs(page), ['Обзор · Brief', 'Хранилища · Repositories']);
  assert.equal(tab(page, 0).getAttribute('aria-selected'), 'true');
  // Each name of Bulgarian is "Bulgarian"; another language as stored; no cost when it is not known.
  for (const language of ['bg', 'BG', 'български']) {
    assert.equal(langButtons((await openDigest(record({ language }))).page)[0]!.textContent, 'Bulgarian', language);
  }
  const other = await openDigest(record({ language: 'Deutsch', cost_usd: null }));
  assert.deepEqual([langButtons(other.page)[0]!.textContent, digest(other.page).querySelector('.dg-cost')], ['Deutsch', null]);
  // An English record has no switch.
  for (const language of ['English', 'en', 'EN', '', null]) {
    assert.equal(langButtons((await openDigest(record({ language }))).page).length, 0, String(language));
  }
});

test('digest client: Waits on you: its count, the jobs waiting on me with state and age at the digest\'s start (bold amber from four days), then the risks without an age', async () => {
  const { page } = await openDigest(record(), { store: storage(new Map([['sf-digest-lang', 'en']])) });
  assert.equal(waits(page).querySelector('.dg-waits-title')!.textContent, 'Waits on you6');
  assert.equal(waits(page).querySelector('.dg-count')!.textContent, '6');
  const rows = waitRows(page);
  assert.deepEqual(rows.map((row) => row.querySelector('.dg-wkey')?.textContent ?? ''), ['SHOP-9', 'SHOP-11', 'SHOP-12', 'SHOP-13', '', 'SHOP-7']);
  assert.deepEqual(rows.slice(0, 4).map((row) => [row.querySelector('.dg-wtx')!.textContent, row.querySelector('.dg-wstate')!.textContent, row.querySelector('.dg-wage')!.textContent, classOf(row.querySelector('.dg-wage'))]), [
    ['The SHOP-9 work', 'Waits for you', '4 days', 'dg-wage dg-old'],
    ['The SHOP-11 work', 'Ready for your review', '3 days', 'dg-wage'],
    ['The SHOP-12 work', 'In your checkout', 'today', 'dg-wage'],
    ['The SHOP-13 work', 'In your checkout', '1 day', 'dg-wage'],
  ]);
  // The risks: amber, "Risk", no age; the effect on my work, then a ticket across the app that means something for me.
  assert.deepEqual(rows.slice(4).map((row) => [classOf(row), row.querySelector('.dg-wtx')!.textContent, row.querySelector('.dg-wstate')!.textContent, row.querySelector('.dg-wage')]), [
    ['dg-wait dg-risk', 'SHOP-8 needs the latest changes.', 'Risk', null],
    ['dg-wait dg-risk', 'See SHOP-7.', 'Risk', null],
  ]);
  // Both: Bulgarian first.
  await choose(page, 'both');
  assert.equal(waits(page).querySelector('.dg-waits-title')!.textContent, 'Чака теб · Waits on you6');
  assert.deepEqual([waitRows(page)[0]!.querySelector('.dg-wage')!.textContent, waitRows(page)[4]!.querySelector('.dg-wstate')!.textContent], ['4 дни · 4 days', 'Риск · Risk']);
  await choose(page, 'local');
  assert.deepEqual([waitRows(page)[2]!.querySelector('.dg-wage')!.textContent, waitRows(page)[3]!.querySelector('.dg-wage')!.textContent], ['днес', '1 ден']);

  // Nothing waits: the panel says so, no count and no rows.
  const none = await openDigest(record({ in_progress: [job('SHOP-10', 'working', '2026-11-08T10:00:00.000Z')], output: { ...record().output, repos: [], cross_repo: [] } }));
  assert.deepEqual([waits(none.page).textContent, waits(none.page).querySelector('.dg-count'), waitRows(none.page).length], ['Нищо не чака теб · Nothing waits on you', null, 0]);
});

test('digest client: the Worklog row goes first in Waits on you and counts; alone above loading, no digest, a read\'s error, the Repositories cards and a failed model call', async () => {
  const worklog = worklogOf(day('2026-11-06', 'pending'));
  const { page } = await openDigest(record(), { worklog });
  assert.equal(waits(page).querySelector('.dg-count')!.textContent, '7');
  const first = waitRows(page)[0]!;
  assert.equal(first.textContent, 'Дневник · Worklog1 ден чака твоето одобрение · 1 day waits for your approvalОдобри · Approveот петък · since Friday');
  assert.equal(first.querySelector('a')!.getAttribute('href') ?? first.querySelector('a')!.href, '#worklog');
  // The Repositories tab: the Worklog row alone, above the cards.
  tab(page, 1).click();
  await page.flush();
  assert.deepEqual(body(page).children.slice(0, 2).map((node) => classOf(node as FakeElement)), ['edtabs dg-tabs', 'card2 dg-waits dg-solo']);
  assert.equal(digest(page).querySelectorAll('.dg-wait').length, 1);

  // Loading the record: the row (in English, without a record), then the loading line.
  const loading = await openDigest(record(), { worklog, pending: true });
  assert.deepEqual(body(loading.page).children.slice(0, 2).map((node) => (node as FakeElement).textContent), ['Worklog1 day waits for your approvalApprovesince Friday', 'Loading the digest…']);
  // No digest yet.
  const empty = await openDigest(record(), { worklog, digests: [] });
  assert.deepEqual(body(empty.page).children.slice(0, 2).map((node) => classOf(node as FakeElement)), ['card2 dg-waits dg-solo', 'card2 dg-empty']);
  // A read that failed.
  const failing = await openDigest(record(), { worklog, pending: true });
  failing.page.requests.find((request) => request.path === `api/digests/${ID}`)!.respond(404, { error: { code: 'not_found', message: 'gone' } });
  await failing.page.flush();
  assert.deepEqual(body(failing.page).children.slice(0, 2).map((node) => classOf(node as FakeElement)), ['card2 dg-waits dg-solo', 'err-text fs13']);
  // A failed model call: the tab's own place, above the note; the jobs still wait.
  const failed = await openDigest(record({ output: null, error: 'boom' }), { worklog });
  assert.deepEqual(body(failed.page).children.slice(0, 3).map((node) => classOf(node as FakeElement)), ['edtabs dg-tabs', 'card2 dg-waits', 'notline bad']);
  assert.equal(waits(failed.page).querySelector('.dg-count')!.textContent, '5');
  tab(failed.page, 1).click();
  await failed.page.flush();
  assert.deepEqual(body(failed.page).children.slice(0, 3).map((node) => classOf(node as FakeElement)), ['edtabs dg-tabs', 'card2 dg-waits dg-solo', 'notline bad']);
});

test('digest client: a card per daily in the record\'s order with Copy; Since Friday on a Monday, Yesterday on a Wednesday; Done by and Next; Problems; the themed items and their keys', async () => {
  const { page } = await openDigest(record());
  assert.deepEqual(digest(page).querySelectorAll('.dg-card').map((node) => node.dataset.app), ['shop', 'docs', 'tools']);
  assert.deepEqual(digest(page).querySelectorAll('.dg-card').map((node) => node.querySelector('[data-dg="copy"]') !== null), [true, false, false]);
  assert.equal(card(page, 'shop').querySelector('h3')!.textContent, 'shop');
  assert.equal(part(page, 'shop', 'yesterday').querySelector('h4')!.textContent, 'От петък · Since Friday');
  // One key: "<key>, <topic>: <text>"; more: "<N> tickets", closed; none: "<topic>: <text>"; the English below.
  const items = part(page, 'shop', 'yesterday').querySelectorAll('li');
  assert.deepEqual(items.map((node) => node.querySelector('.dg-tx')!.textContent), ['SHOP-8, Поръчките: Магазинът ги показва.', 'Отчетите: Има нови отчети.', 'Подредба: Кодът е подреден.']);
  assert.deepEqual(items.map((node) => node.querySelector('.dg-en')!.textContent), ['SHOP-8, The orders: The shop shows them.', 'The reports: There are new reports.', 'Tidying: The code is tidy.']);
  const toggle = items[1]!.querySelector('.dg-keys-btn')!;
  assert.deepEqual([toggle.textContent, toggle.getAttribute('aria-expanded'), items[1]!.querySelector('.dg-keys')], ['4 задачи · 4 tickets', 'false', null]);
  toggle.click();
  await page.flush();
  const opened = part(page, 'shop', 'yesterday').querySelectorAll('li')[1]!;
  assert.deepEqual([opened.querySelector('.dg-keys-btn')!.getAttribute('aria-expanded'), opened.querySelector('.dg-keys')!.textContent], ['true', 'SHOP-1, SHOP-2, SHOP-3, SHOP-4']);
  // Today: what is done, checked, under Done by <made at>; then next and plan under Next.
  const today = part(page, 'shop', 'today');
  assert.deepEqual(texts(today.querySelectorAll('h4, h5')), ['Днес · Today', 'Готово до 07:02 · Done by 07:02', 'Следва · Next']);
  assert.deepEqual(today.querySelectorAll('ul').map((list) => classOf(list)), ['dg-items dg-checked', 'dg-items']);
  assert.deepEqual(today.querySelectorAll('.dg-done .dg-tx').map((node) => node.textContent), ['Плащания: Картите минават.']);
  assert.deepEqual(today.querySelectorAll('ul')[1]!.querySelectorAll('li').map((node) => node.querySelector('.dg-tx')!.textContent), ['SHOP-8: довърши.', 'Обнови SHOP-8.']);
  assert.equal(today.querySelector('.dg-done .dg-keys-btn')!.textContent, '3 задачи · 3 tickets');
  assert.deepEqual([part(page, 'shop', 'problems').querySelector('h4')!.textContent, part(page, 'shop', 'problems').querySelector('.dg-tx')!.textContent], ['Проблеми · Problems', 'SHOP-8 изостава.']);
  await choose(page, 'en');
  assert.equal(part(page, 'shop', 'yesterday').querySelector('li')!.textContent, 'SHOP-8, The orders: The shop shows them.');
  assert.equal(card(page, 'shop').querySelectorAll('.dg-en').length, 0);

  // Without done items, no subheadings; Yesterday on a Wednesday; two dailies in the record's order.
  const other = await openDigest(record({
    ...WEDNESDAY, in_progress: [],
    output: { ...record().output, dailies: [{ ...SHOP_DAILY, app: 'web-app', today_done: [], problems: [] }, { ...SHOP_DAILY, today_done: [], next: [], plan: [] }] },
  }));
  assert.deepEqual(digest(other.page).querySelectorAll('.dg-card').map((node) => node.dataset.app), ['web-app', 'shop']);
  assert.equal(part(other.page, 'web-app', 'yesterday').querySelector('h4')!.textContent, 'Вчера · Yesterday');
  assert.deepEqual([texts(part(other.page, 'web-app', 'today').querySelectorAll('h4, h5')), part(other.page, 'web-app', 'problems')], [['Днес · Today'], null]);
  assert.equal(part(other.page, 'shop', 'today'), null);
});

test('digest client: Working now on the app\'s card (state words and when), the pauses of more than a week folded; apps with only jobs get a card without Copy; what a daily was made from, folded', async () => {
  const { page } = await openDigest(record(), { store: storage(new Map([['sf-digest-lang', 'en']])) });
  const working = part(page, 'shop', 'working');
  assert.equal(working.querySelector('h4')!.textContent, 'Working now');
  const shown = working.querySelector('.dg-lines')!.querySelectorAll('li');
  assert.deepEqual(shown.map((row) => [row.querySelector('.dg-key')!.textContent, row.querySelector('.dg-tx')!.textContent, row.querySelector('.dg-state')!.textContent, row.querySelector('.dg-at')!.textContent]), [
    ['SHOP-10', 'The SHOP-10 work', 'Working, iteration 3', '2026-11-08'],
    ['SHOP-15', 'The SHOP-15 work', 'Paused', '2026-11-02'],
  ]);
  const fold = working.querySelector('details')!;
  assert.deepEqual([fold.open === true, fold.querySelector('summary')!.textContent, texts(fold.querySelectorAll('.dg-key'))], [false, '1 paused for more than a week', ['SHOP-14']]);
  // No job waiting on me is Working now.
  assert.equal(digest(page).querySelectorAll('.dg-working .dg-key').some((node) => ['SHOP-9', 'SHOP-11', 'SHOP-12', 'SHOP-13'].includes(node.textContent)), false);
  // The apps with only jobs: their own cards, in the order of their first job.
  assert.deepEqual(texts(card(page, 'docs').querySelectorAll('.dg-key')), ['DOC-1', 'DOC-2']);
  assert.deepEqual([card(page, 'docs').querySelector('.dg-at')!.textContent, card(page, 'tools').querySelector('.dg-state')!.textContent], ['05:00', 'Working, iteration 3']);
  assert.deepEqual([card(page, 'tools').querySelector('[data-dg="copy"]'), card(page, 'tools').querySelector('.dg-yesterday')], [null, null]);
  // The daily's source: commits and jobs counted, the commits listed.
  const source = sourceFold(page);
  assert.equal(source.querySelector('summary')!.textContent, 'Made from 1 commit and 1 job');
  assert.match(source.querySelector('.dg-commits')!.textContent, /^ccc3 SHOP-8: mine api · SHOP-8 · 11-09 06:00$/);
  await choose(page, 'local');
  assert.deepEqual([part(page, 'shop', 'working').querySelector('summary')!.textContent, sourceFold(page).querySelector('summary')!.textContent], ['1 на пауза от над седмица', 'Съставен от 1 комит и 1 изпълнение']);
  // Several commits and jobs, and an older source without jobs.
  const many = await openDigest(record({ daily_sources: [{ app: 'shop', workspaces: ['api'], commits: [1, 2].map((n) => ({ sha: `s${n}`, ref: 'x', date: '2026-11-09T04:00:00.000Z', subject: 'S', why: '', stat: '', workspace: 'api' })), open_branches: [] }] }), { store: storage(new Map([['sf-digest-lang', 'both']])) });
  assert.equal(sourceFold(many.page).querySelector('summary')!.textContent, 'Съставен от 2 комита и 0 изпълнения · Made from 2 commits and 0 jobs');
});

test('digest client: a job at a running workflow step says so in both languages', async () => {
  const running = record({ in_progress: [job('SHOP-10', 'running_step', '2026-11-08T10:00:00.000Z')] });
  const { page } = await openDigest(running, { store: storage(new Map([['sf-digest-lang', 'en']])) });
  const words = (): string => part(page, 'shop', 'working').querySelector('.dg-state')!.textContent;
  assert.equal(words(), 'Running a workflow step');
  await choose(page, 'local');
  assert.equal(words(), 'Изпълнява стъпка от процеса');
});

test('digest client: Merged by colleagues: per followed repository with others\' landings, its name and headline, the newest three, then a closed "<N> more"; none without one', async () => {
  const { page } = await openDigest(record());
  const merged = digest(page).querySelector('.dg-colleagues')!;
  assert.equal(merged.querySelector('h3')!.textContent, 'Слято от колегите · Merged by colleagues');
  const group = merged.querySelector('.dg-repo-group[data-ws="api"]')!;
  assert.deepEqual([group.querySelector('h4')!.textContent, group.querySelector('.dg-headline')!.textContent], ['api', 'Списъкът слезе.The list landed.']);
  // Newest first, mine left out: the model's problem else the subject, the ticket chip, author · time.
  const shown = group.querySelector('.dg-lines')!.querySelectorAll('li');
  assert.deepEqual(shown.map((row) => row.querySelector('.dg-tx')!.textContent), ['SHOP-7: Subject fff6', 'Магазинът показва поръчките.', 'SHOP-7: Subject ddd4']);
  assert.deepEqual(shown[1]!.children.map((node) => classOf(node as FakeElement)), ['chipx', 'dg-tx', 'muted fs12 dg-at', 'dg-en muted fs12']);
  assert.equal(shown[1]!.querySelector('.dg-at')!.textContent, 'Ana · 05:00');
  const more = group.querySelector('details')!;
  assert.deepEqual([more.querySelector('summary')!.textContent, more.querySelectorAll('li').map((row) => row.querySelector('.dg-tx')!.textContent)], ['още 2 · 2 more', ['SHOP-7: Subject eee5', 'Old cleanup']]);
  assert.equal(more.querySelectorAll('li')[1]!.querySelector('.chipx'), null);
  // Only my landings: no section.
  const mine = await openDigest(record({ workspaces: [workspace('api', 'shop', { git: git([landedEntry('ccc3', '2026-11-09T04:00:00.000Z', { mine: true })]) })] }));
  assert.equal(digest(mine.page).querySelector('.dg-colleagues'), null);
});

test('digest client: the folds stay as the user left them across redraws: a ticket list opened, a workspaces event and its Worklog refresh, a tab switch', async () => {
  const worklog = worklogOf(day('2026-11-06', 'pending'));
  const { page } = await openDigest(record(), { worklog });
  // The pauses of more than a week, what the daily was made from, the colleagues' "<N> more".
  const folds = (): FakeElement[] => [part(page, 'shop', 'working').querySelector('details')!, sourceFold(page), digest(page).querySelector('.dg-colleagues details')!];
  const setOpen = (fold: FakeElement, open: boolean): void => {
    fold.open = open;
    fold.dispatch('toggle');
  };
  assert.deepEqual(folds().map((fold) => fold.open), [false, false, false]);
  folds().forEach((fold) => setOpen(fold, true));
  part(page, 'shop', 'yesterday').querySelector('.dg-keys-btn')!.click();
  await page.flush();
  assert.equal(part(page, 'shop', 'yesterday').querySelector('.dg-keys-btn')!.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(folds().map((fold) => fold.open), [true, true, true]);
  // One closed again stays closed; a workspaces event redraws, then its Worklog read does.
  setOpen(sourceFold(page), false);
  const before = waits(page).querySelector('.dg-wait-worklog')!.textContent;
  worklog.open.push(day('2026-11-05', 'pending'));
  page.streams.at(-1)!.emit('workspaces', { workspaces: FOLLOWED, handoff_default: 'checkout', digest: SETTINGS });
  await page.flush();
  assert.notEqual(waits(page).querySelector('.dg-wait-worklog')!.textContent, before);
  assert.deepEqual(folds().map((fold) => fold.open), [true, false, true]);
  assert.equal(part(page, 'shop', 'yesterday').querySelector('.dg-keys-btn')!.getAttribute('aria-expanded'), 'true');
  // The Repositories tab's "Earlier in the period" too, and the Brief's after the switches.
  tab(page, 1).click();
  await page.flush();
  const earlier = (): FakeElement => digest(page).querySelector('.dg-repo[data-ws="api"] details')!;
  assert.deepEqual([earlier().open, earlier().querySelector('summary')!.textContent], [false, 'Earlier in the period (2)']);
  setOpen(earlier(), true);
  tab(page, 0).click();
  await page.flush();
  assert.deepEqual(folds().map((fold) => fold.open), [true, false, true]);
  tab(page, 1).click();
  await page.flush();
  assert.equal(earlier().open, true);
});

test('digest client: Copy for the stand-up: Since Friday, Today (done first) and Problems as "- " lines, keys in parentheses (up to three, else "<N> tickets"); in Both the local block, a blank line, then English', async () => {
  const store = storage();
  const { page, copied } = await openDigest(record(), { store });
  const local = [
    'От петък:', '- Поръчките (SHOP-8): Магазинът ги показва.', '- Отчетите (4 задачи): Има нови отчети.', '- Подредба: Кодът е подреден.',
    'Днес:', '- done: Плащания (SHOP-5, SHOP-6, SHOP-7): Картите минават.', '- SHOP-8: довърши.', '- Обнови SHOP-8.',
    'Проблеми:', '- SHOP-8 изостава.',
  ].join('\n');
  const english = [
    'Since Friday:', '- The orders (SHOP-8): The shop shows them.', '- The reports (4 tickets): There are new reports.', '- Tidying: The code is tidy.',
    'Today:', '- done: Payments (SHOP-5, SHOP-6, SHOP-7): Cards go through.', '- SHOP-8: finish.', '- Update SHOP-8.',
    'Problems:', '- SHOP-8 is behind.',
  ].join('\n');
  assert.equal(await copy(page, copied), `${local}\n\n${english}`);
  assert.match(card(page, 'shop').querySelector('.dg-card-head')!.textContent, /Copied\.$/);
  await choose(page, 'local');
  assert.equal(store.items.get('sf-digest-lang'), 'local');
  assert.equal(await copy(page, copied), local);
  await choose(page, 'en');
  assert.equal(await copy(page, copied), english);
  // The switch is kept across a reload; a value it does not know is Both.
  assert.equal(langButtons((await openDigest(record(), { store })).page)[1]!.getAttribute('aria-pressed'), 'true');
  assert.equal(langButtons((await openDigest(record(), { store: storage(new Map([['sf-digest-lang', 'klingon']])) })).page)[2]!.getAttribute('aria-pressed'), 'true');
  // An English record: one block.
  const plain = await openDigest(record({ language: 'English' }));
  assert.doesNotMatch(await copy(plain.page, plain.copied), /\n\n/);
});

// A run of an app that completed without a change, as the digest saves it.
const completedRun = (ticket: string, at: string) => ({ workspace: 'api', ticket, title: `The ${ticket} question`, state: 'completed', at, branch: ticket });
const sourceOf = (app: string, jobs: unknown[], commits: unknown[] = []) => ({ app, workspaces: ['api'], commits, jobs, open_branches: [] });

test('digest client: the runs completed without a change stand after the model\'s items of their day, midnight today alone, and in the copy; an earlier day than yesterday has its date; the fold counts the merged job without them', async () => {
  const merged = record().daily_sources[0]!.jobs[0]!;
  const { page, copied } = await openDigest(record({
    daily_sources: [sourceOf('shop', [
      // Out of order; Friday and Sunday of the window since Friday, then midnight and the digest's own moment.
      completedRun('SHOP-33', '2026-11-08T22:00:00.000Z'), completedRun('SHOP-32', '2026-11-08T21:59:00.000Z'), merged, completedRun('SHOP-31', '2026-11-06T07:05:00.000Z'), completedRun('SHOP-34', '2026-11-09T05:00:00.000Z'),
    ])],
  }));
  const lines = (name: string, selector: string): string[] => part(page, 'shop', name).querySelectorAll(selector).map((node) => node.textContent);
  assert.deepEqual(lines('yesterday', '.dg-tx').slice(3), ['SHOP-31 The SHOP-31 question · завърши без промяна · 06.11 09:05', 'SHOP-32 The SHOP-32 question · завърши без промяна · 23:59']);
  assert.deepEqual(lines('yesterday', '.dg-en').slice(3), ['SHOP-31 The SHOP-31 question · completed without a change · 06.11 09:05', 'SHOP-32 The SHOP-32 question · completed without a change · 23:59']);
  assert.deepEqual(lines('today', '.dg-done .dg-tx').slice(1), ['SHOP-33 The SHOP-33 question · завърши без промяна · 00:00', 'SHOP-34 The SHOP-34 question · завърши без промяна · 07:00']);
  assert.equal(sourceFold(page).querySelector('summary')!.textContent, 'Съставен от 0 комита и 1 изпълнение · Made from 0 commits and 1 job');
  const both = (await copy(page, copied)).split('\n\n');
  assert.equal(both.length, 2);
  assert.match(both[0]!, /^От петък:\n(- .*\n){3}- SHOP-31 .* · завърши без промяна · 06\.11 09:05\n- SHOP-32 .* · 23:59\nДнес:\n- done: Плащания .*\n- done: SHOP-33 .* · завърши без промяна · 00:00\n- done: SHOP-34 .* · 07:00\n- SHOP-8: довърши\./);
  assert.match(both[1]!, /- SHOP-31 The SHOP-31 question · completed without a change · 06\.11 09:05\n/);
  assert.doesNotMatch(both[1]!, /завърши/);
});

test('digest client: an app with only runs completed without a change has a card with them and the copy, no fold; so it is without a model answer; a digest in English has one text', async () => {
  const sources = [...record().daily_sources, sourceOf('docs', [completedRun('DOC-5', '2026-11-09T04:20:00.000Z')]), sourceOf('lab', [completedRun('LAB-1', '2026-11-08T10:00:00.000Z')])];
  const { page, copied } = await openDigest(record({ daily_sources: sources }));
  assert.deepEqual(digest(page).querySelectorAll('.dg-card').map((node) => [node.dataset.app, node.querySelector('[data-dg="copy"]') !== null]), [['shop', true], ['docs', true], ['lab', true], ['tools', false]]);
  // Its work under way stands on the same card.
  assert.deepEqual([part(page, 'docs', 'yesterday'), texts(part(page, 'docs', 'today').querySelectorAll('.dg-done .dg-tx')), texts(card(page, 'docs').querySelectorAll('.dg-key'))],
    [null, ['DOC-5 The DOC-5 question · завърши без промяна · 06:20'], ['DOC-1', 'DOC-2']]);
  assert.equal(await copy(page, copied, 'docs'), 'Днес:\n- done: DOC-5 The DOC-5 question · завърши без промяна · 06:20\n\nToday:\n- done: DOC-5 The DOC-5 question · completed without a change · 06:20');
  assert.deepEqual([part(page, 'lab', 'today'), card(page, 'lab').querySelectorAll('details').length], [null, 0]);
  // The model's own daily changes nothing of the fold: a source of completed runs alone has none.
  const alone = await openDigest(record({ in_progress: [], daily_sources: [sourceOf('shop', [completedRun('SHOP-31', '2026-11-09T04:20:00.000Z')])] }));
  assert.equal(card(alone.page, 'shop').querySelectorAll('details').length, 0);
  // With a commit beside them it has.
  const commit = await openDigest(record({ in_progress: [], daily_sources: [sourceOf('shop', [completedRun('SHOP-31', '2026-11-09T04:20:00.000Z')], record().daily_sources[0]!.commits)] }));
  assert.equal(sourceFold(commit.page).querySelector('summary')!.textContent, 'Съставен от 1 комит и 0 изпълнения · Made from 1 commit and 0 jobs');

  const failed = await openDigest(record({ language: 'English', output: null, error: 'The model failed.', in_progress: [], daily_sources: sources }));
  assert.deepEqual(digest(failed.page).querySelectorAll('.dg-card').map((node) => node.dataset.app), ['docs', 'lab']);
  const english = 'Today:\n- done: DOC-5 The DOC-5 question · completed without a change · 06:20';
  assert.equal(await copy(failed.page, failed.copied, 'docs'), english);
  // A language without words of the page's own has the English line in both texts: one block in Both.
  const german = await openDigest(record({ language: 'Deutsch', in_progress: [], daily_sources: sources }));
  assert.deepEqual([langButtons(german.page)[2]!.getAttribute('aria-pressed'), await copy(german.page, german.copied, 'docs')], ['true', english]);
});

test('digest client: an older record: its plain and {text, en} texts as they are, no today_done, no in_progress, no daily jobs; Copy in Both gives the local block alone for plain strings', async () => {
  const old = record({
    in_progress: undefined,
    daily_sources: [{ app: 'shop', workspaces: ['api'], commits: [], open_branches: [] }],
    output: {
      repos: [{ name: 'api', headline: 'Стар.', merged: [{ sha: 'aaa1', problem: 'Стар проблем.' }], branches: [], impact_on_me: [] }],
      cross_repo: [{ ticket: 'SHOP-7', by_workspace: { api: 'А.' }, for_me: '' }],
      dailies: [{ app: 'shop', workspaces: ['api'], yesterday: ['Вчера работих.'], problems: [], plan: [], next: [] }],
    },
  });
  const { page, copied } = await openDigest(old);
  assert.equal(part(page, 'shop', 'yesterday').querySelector('li')!.textContent, 'Вчера работих.');
  assert.deepEqual([part(page, 'shop', 'today'), part(page, 'shop', 'working'), waits(page).textContent], [null, null, 'Нищо не чака теб · Nothing waits on you']);
  assert.equal(sourceFold(page).querySelector('summary')!.textContent, 'Съставен от 0 комита и 0 изпълнения · Made from 0 commits and 0 jobs');
  assert.equal(await copy(page, copied), 'От петък:\n- Вчера работих.');
  await choose(page, 'en');
  assert.equal(await copy(page, copied), 'Since Friday:\n- Вчера работих.');
  assert.match(digest(page).querySelector('.dg-colleagues')!.textContent, /Стар проблем\./);
  // {text, en} texts of before the themed items.
  const bilingual = await openDigest(record({ output: { ...record().output, dailies: [{ app: 'shop', workspaces: ['api'], yesterday: [t('Работих.', 'Worked.')], problems: [], plan: [], next: [] }] } }));
  assert.equal(part(bilingual.page, 'shop', 'yesterday').querySelector('li')!.textContent, 'Работих.Worked.');
  assert.equal(await copy(bilingual.page, bilingual.copied), 'От петък:\n- Работих.\n\nSince Friday:\n- Worked.');
  tab(page, 1).click();
  await page.flush();
  assert.equal(digest(page).querySelector('.dg-headline')!.textContent, 'Стар.');
});

test('digest client: a digest with neither a card nor a colleague\'s landing says what is missing and where to turn it on', async () => {
  const { page } = await openDigest(record({ output: null, in_progress: [], workspaces: [workspace('api', 'shop', { git: git([]) })], daily_sources: [] }));
  const empty = digest(page).querySelector('.dg-brief .dg-empty')!;
  assert.match(empty.textContent, /^No daily in this digest: no workspace has My daily on \(Digest settings\)/);
  assert.equal(empty.querySelector('a')!.getAttribute('href') ?? empty.querySelector('a')!.href, '#settings/digest');
});

test('digest client: the footer: the next digest from the stream\'s workspaces event, the first and a later one, whatever the worklog does; kept when the stream is lost; the link to the time in Settings', async () => {
  // Before any event: the link only.
  const { page } = await openDigest(record({ language: 'English' }), { settings: null });
  assert.equal(foot(page), 'Change the time in Settings');
  const link = digest(page).querySelector('.dg-foot a')!;
  assert.equal(link.getAttribute('href') ?? link.href, '#settings/digest');
  // The first event (api/worklog never answers): the earliest time after now, 07:00 on Monday.
  page.streams.at(-1)!.emit('workspaces', { workspaces: FOLLOWED, handoff_default: 'checkout', digest: SETTINGS });
  await page.flush();
  assert.equal(foot(page), 'Next digest: Monday 9 November at 08:30 (weekdays). Change the time in Settings');
  // A later event moves it.
  page.streams.at(-1)!.emit('workspaces', { workspaces: FOLLOWED, handoff_default: 'checkout', digest: { ...SETTINGS, times: ['07:30'], weekdays_only: false } });
  await page.flush();
  assert.equal(foot(page), 'Next digest: Monday 9 November at 07:30. Change the time in Settings');
  // The stream is lost: the schedule stays.
  page.streams.at(-1)!.emit('error');
  tab(page, 1).click();
  await page.flush();
  assert.equal(foot(page), 'Next digest: Monday 9 November at 07:30. Change the time in Settings');
  // In the record's language as the switch shows it.
  const bulgarian = await openDigest(record());
  assert.equal(foot(bulgarian.page), 'Следващ обзор: понеделник, 9 ноември в 08:30 (в делнични дни) · Next digest: Monday 9 November at 08:30 (weekdays). Смени часа в Настройки · Change the time in Settings');
  await choose(bulgarian.page, 'local');
  assert.equal(foot(bulgarian.page), 'Следващ обзор: понеделник, 9 ноември в 08:30 (в делнични дни). Смени часа в Настройки');
  // No digest yet: in English.
  assert.equal(foot((await openDigest(record(), { digests: [] })).page), 'Next digest: Monday 9 November at 08:30 (weekdays). Change the time in Settings');
});

test('digest client: the footer: unreadable settings give the link only; no time or no workspace that follows: no digest is scheduled; weekdays roll over the weekend', async () => {
  const english = record({ language: 'English' });
  for (const settings of [{ times: ['8:30'], weekdays_only: true }, { times: ['24:00'], weekdays_only: true }, { times: ['08:30', 7], weekdays_only: true }, { times: ['08:30'] }, 'broken']) {
    assert.equal(foot((await openDigest(english, { settings })).page), 'Change the time in Settings', JSON.stringify(settings));
  }
  // A later event whose times are not a list: the footer drops to the link, and the worklog is
  // read again (Settings' index and form do not stop the event).
  const later = await openDigest(english);
  assert.match(foot(later.page), /^Next digest:/);
  const worklogReads = (): number => later.page.requests.filter((request) => request.path === 'api/worklog').length;
  const before = worklogReads();
  for (const times of ['08:30', { first: '08:30' }, null]) {
    later.page.streams.at(-1)!.emit('workspaces', { workspaces: FOLLOWED, handoff_default: 'checkout', digest: { ...SETTINGS, times } });
    await later.page.flush();
    assert.equal(foot(later.page), 'Change the time in Settings', JSON.stringify(times));
  }
  assert.equal(worklogReads(), before + 3);
  for (const [settings, workspaces] of [
    [{ ...SETTINGS, times: [] }, FOLLOWED],
    [SETTINGS, [{ ...FOLLOWED[0], digest: { track: false, my_work: false } }]],
    [SETTINGS, [{ ...FOLLOWED[0], digest: undefined }]],
    [SETTINGS, []],
  ] as const) {
    assert.equal(foot((await openDigest(english, { settings, workspaces })).page), 'No digest is scheduled. Change the time in Settings');
  }
  // My daily alone follows too.
  assert.match(foot((await openDigest(english, { workspaces: [{ ...FOLLOWED[0], digest: { track: false, my_work: true } }] })).page), /^Next digest:/);
  // Friday 19:00, after the last time: Monday with weekdays only, else Saturday; Sunday: Monday.
  const friday = '2026-11-13T17:00:00.000Z';
  assert.equal(foot((await openDigest(english, { now: friday })).page), 'Next digest: Monday 16 November at 08:30 (weekdays). Change the time in Settings');
  assert.equal(foot((await openDigest(english, { now: friday, settings: { ...SETTINGS, weekdays_only: false } })).page), 'Next digest: Saturday 14 November at 08:30. Change the time in Settings');
  assert.equal(foot((await openDigest(english, { now: '2026-11-15T09:00:00.000Z' })).page), 'Next digest: Monday 16 November at 08:30 (weekdays). Change the time in Settings');
  // A time exactly now is not after it: the next one.
  assert.equal(foot((await openDigest(english, { now: '2026-11-09T06:30:00.000Z' })).page), 'Next digest: Monday 9 November at 10:45 (weekdays). Change the time in Settings');
  // With no digest yet, the empty card links to Digest settings too.
  const empty = await openDigest(english, { digests: [] });
  const emptyLink = digest(empty.page).querySelector('.dg-empty a')!;
  assert.deepEqual([emptyLink.textContent, emptyLink.getAttribute('href') ?? emptyLink.href], ['Digest settings', '#settings/digest']);
  empty.page.location.hash = '#settings/digest';
  empty.page.window.dispatch('hashchange');
  await empty.page.flush();
  assert.deepEqual([empty.page.$('settings').hidden, empty.page.$('digest').hidden, empty.page.$('set-digest').hidden], [false, true, false]);
});

test('digest client: the Repositories tab of a digest that follows no workspace says so and links to Digest settings', async () => {
  const { page } = await openDigest(record({ workspaces: [workspace('api', 'shop', { track: false })] }));
  tab(page, 1).click();
  await page.flush();
  const line = digest(page).querySelectorAll('.dg-empty p').find((node) => node.textContent.startsWith('No workspace'))!;
  assert.equal(line.textContent, 'No workspace is followed in this digest. Follow one in Digest settings.');
  assert.deepEqual(line.querySelectorAll('a').map((node) => [node.textContent, node.href]), [['Digest settings', '#settings/digest']]);
});

test('digest client: the Repositories tab: its headings and the model texts through the switch', async () => {
  const { page } = await openDigest(record());
  tab(page, 1).click();
  await page.flush();
  const repo = digest(page).querySelector('.dg-repo[data-ws="api"]')!;
  assert.equal(digest(page).querySelector('.dg-cross h3')!.textContent, 'Една задача в приложението · One ticket across the app');
  assert.equal(repo.querySelector('.dg-impact h4')!.textContent, 'Ефект върху моята работа · Effect on my work');
  assert.deepEqual(repo.querySelectorAll('.dg-sec h4').map((node) => node.textContent), ['Слято в main · Landed on main', 'Живи клонове · Live branches']);
  assert.equal(repo.querySelector('.dg-headline')!.textContent, 'Списъкът слезе.The list landed.');
  await choose(page, 'en');
  assert.equal(digest(page).querySelector('.dg-cross h3')!.textContent, 'One ticket across the app');
  assert.equal(digest(page).querySelector('.dg-repo[data-ws="api"] .dg-headline')!.textContent, 'The list landed.');
  assert.equal(digest(page).querySelector('.dg-repo[data-ws="api"] .dg-impact li')!.textContent, 'SHOP-8 needs the latest changes.');
  // The schedule is not on the page: no schedule line or Edit.
  assert.deepEqual([digest(page).querySelector('.dg-sched'), digest(page).querySelector('[data-dg="sched-edit"]')], [null, null]);
});
