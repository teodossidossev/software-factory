// The page Skills of Settings in skills.js, run under node:vm against the fake page of
// test/support/fake-dom.ts: #settings/skills, the old #skills and Settings from the top bar read it; the
// rows from a fake api/skills with the steps that use each skill, by workspace, each step a link to the
// Workflow page, and a line for each skill that is not simply on for the coordinator; no box, and no
// request but reads; above the filters the listed skills that are not installed and the workspaces not
// counted, below the table the folded help with its two links; the filters by words and by use, In use
// first, with the focus kept; the count in the menu Settings; a skill's SKILL.md in a row under it as text
// (a <script> stays text), its name, Close and Escape, what a redraw keeps, and the late answers dropped;
// the other pages hiding Settings. Script checks, not browser acceptance.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureReply } from '../src/dashboard-fixtures.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);

type Place = { step: string; label: string | null; agent: string | null };
const inJob = (step: string): Place => ({ step, label: null, agent: null });
const inPlan = (step: string, label: string, agent: string | null = null): Place => ({ step: `plan:${step}`, label, agent });
const use = (places: Place[], workspaces: string[], all = false) => ({ places, workspaces, all });

function payload(extra: Record<string, unknown> = {}) {
  return {
    skills: [
      {
        name: 'code-review', source: 'mattpocock/skills', updated: '2026-11-10T08:00:00.000Z', description: 'Review the changes since a fixed point.\nAlong two axes.',
        used_by: [use([inJob('implement'), inJob('fix'), inJob('mr_text')], ['api', 'app', 'web'], true), use([inPlan('task_check', 'Plan check', 'codex'), inJob('human_review')], ['app', 'web'])],
      },
      { name: 'grilling', source: 'mattpocock/skills', updated: null, description: 'Grill the user relentlessly.', used_by: [use([inPlan('planner_session', 'Planner session', 'chatgpt')], ['web'])] },
      { name: 'implement', source: null, updated: '2026-11-01T08:00:00.000Z', description: null, used_by: [] },
      { name: 'tdd', source: 'mattpocock/skills', updated: '2026-11-02T08:00:00.000Z', description: 'Test-driven development.', used_by: [] },
    ],
    missing: [], unread: [],
    coordinator: { workspace: 'software-factory', skills: { 'code-review': 'on', grilling: 'name-only', implement: 'user-invocable-only', tdd: 'off' } },
    ...extra,
  };
}

function job(ticket: string, state: string) {
  return {
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', state, iteration: 1, mr_attempts: 0, updated_at: '2026-11-05T10:00:00.000Z', created_at: '2026-11-05T10:00:00.000Z',
    error: null, prepared_commit: null, worktree: `/wt/${ticket}`, fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: `Ticket ${ticket}`,
    cost_usd: null, review: null, review_ended_at: null, gate: null, now: null, tool_calls: 0, stop: null,
  };
}

function ticketRow(name: string) {
  return {
    workspace: 'app', ticket: name, title: `Ticket ${name}`, base: 'main', draft: false, request: null, job: null, lands_after: [],
    conversation: { message: 'Plan.', url: 'https://chatgpt.com/?q=Plan.' },
    check: { state: 'none', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, nits: 0, ended_at: null, start_note: 'not checked' },
  };
}

// The page at the hash, with the board's data; the skills' requests stay pending for the test. chosen: the
// entry remembered as the one last chosen on the Workflow page.
async function openPage(hash: string, chosen?: string): Promise<Page> {
  const jobs = [job('T-1', 'working')];
  const stored = new Map(chosen === undefined ? [] : [['sf-workflow-workspace', chosen]]);
  const localStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value), removeItem: (key: string) => void stored.delete(key) };
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs } : undefined), undefined, { localStorage });
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs });
  stream.emit('workspaces', { workspaces: [{ name: 'app', path: '/srv/app', liveJobs: 0, problem: null, handoff: null, color: 'teal' }] });
  stream.emit('tickets', { tickets: [ticketRow('P-1')], archived: [] });
  await page.flush();
  return page;
}

const reads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === 'api/skills');
const textReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.path.startsWith('api/skills/') && request.method === 'GET');

// #settings/skills opened and answered with data.
async function openSkills(data: unknown = payload(), chosen?: string): Promise<Page> {
  const page = await openPage('#settings/skills', chosen);
  reads(page).at(-1)!.respond(200, data);
  await page.flush();
  return page;
}

const root = (page: Page): FakeElement => page.$('settings');
const section = (page: Page): FakeElement => page.$('set-skills-body');
const heads = (page: Page): string[] => root(page).querySelectorAll('.sk-table th').map((node) => node.textContent);
const rows = (page: Page): FakeElement[] => root(page).querySelectorAll('.sk-table [data-sk-row]');
const shownRows = (page: Page): Array<string | undefined> => rows(page).filter((row) => !row.hidden).map((row) => row.dataset.skRow);
// What Used by says, a line per entry, and the links of an element: each one's words, address and name.
const usedBy = (row: FakeElement): string[] => row.querySelector('.sk-uses')!.children.map((node) => (node as FakeElement).textContent);
const links = (node: FakeElement): Array<[string, string | null, string | null]> => node.querySelectorAll('a').map((link) => [link.textContent, link.getAttribute('href'), link.getAttribute('aria-label')]);
const choice = (page: Page, name: string): FakeElement => section(page).querySelectorAll('.sk-used button').find((node) => node.textContent.startsWith(name))!;
// The lines in sight, and those of the folded help.
const paragraphs = (page: Page): string[] => section(page).querySelectorAll('p').filter((node) => !node.hidden && node.closest('.sk-help') === null).map((node) => node.textContent);
const help = (page: Page): FakeElement => section(page).querySelector('details.sk-help')!;
const helpLines = (page: Page): string[] => help(page).querySelectorAll('p').map((node) => node.textContent);
const helpLinks = (page: Page): Array<[string, string | null]> => links(help(page)).map(([text, address]) => [text, address]);
const nameOf = (page: Page, skill: string): FakeElement => root(page).querySelector(`[data-sk-open="${skill}"]`)!;
// The rows of an open SKILL.md, each with the skill's row that it stands under.
const readings = (page: Page): Array<[string | undefined, string]> => root(page).querySelectorAll('.sk-read').map((row) => {
  const all = row.parentNode!.children as FakeElement[];
  return [all[all.indexOf(row) - 1]!.dataset.skRow, row.textContent];
});
const goTo = async (page: Page, hash: string): Promise<void> => {
  page.location.hash = hash;
  page.window.dispatch('hashchange');
  await page.flush();
};
const refresh = async (page: Page, data: unknown = payload()): Promise<void> => {
  page.$('skills-refresh').click();
  reads(page).at(-1)!.respond(200, data);
  await page.flush();
};
const skillText = (name: string, text: string) => ({ name, text, truncated: false });

const chosenIn = (settings: string): string => `A step's skills are chosen in its workflow's YAML and shown on ${settings}.`;
const change = (where = 'from this table'): string => `To change a step's skills, open the step ${where} and choose YAML. To change the list that all workspaces share, open Shared settings and choose YAML there; a workspace with a list of its own keeps it. `
  + 'A change counts for the jobs, plan checks and plan revisions that start after it, for ChatGPT at its next request, and for the planner in Claude Code from the next sf planner setup.';
const COORDINATOR = 'Coordinator: what Claude Code has on in the software-factory checkout. Change it there with /skills.';

test('skills client: the old #skills is the page Skills of Settings in the same history entry and reads api/skills; a row per skill with the steps that use it, one line per entry, and a line for each setting of the coordinator but on; no box, nothing sent; the page select opens it too', async () => {
  const page = await openPage('#skills');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash, page.pushed.includes('#skills')], [false, true, '#settings/skills', false]);
  assert.deepEqual(page.document.querySelectorAll('#skills').length, 0);
  assert.deepEqual([reads(page).length, page.document.activeElement], [1, page.$('set-skills-title')]);
  assert.match(section(page).textContent, /Loading the skills…/);
  assert.equal(page.$('menu-skills').textContent, 'Loading…');
  reads(page)[0]!.respond(200, payload());
  await page.flush();

  assert.deepEqual([heads(page), rows(page).map((row) => row.children.length)], [['Skill', 'Used by'], [2, 2, 2, 2]]);
  assert.deepEqual(rows(page).map((row) => row.querySelector('[data-sk-open]')!.textContent), ['code-review', 'grilling', 'implement', 'tdd']);
  assert.deepEqual(rows(page).map(usedBy), [
    ['Implement, Fix, Merge request text · all workspaces', 'Plan check (Codex), Human review · app, web'], ['Planner session (ChatGPT) · web'], ['Not in use'], ['Not in use'],
  ]);
  assert.deepEqual(rows(page).map((row) => row.querySelector('.sk-skill .sk-state')?.textContent), [undefined, 'The coordinator sees its name alone', 'Only the user can call it', 'The coordinator does not use it']);
  // The description's first line, the whole on hover; the source and the updated date, muted.
  const first = rows(page)[0]!;
  const description = first.querySelector('.sk-desc')!;
  assert.deepEqual([description.textContent, description.getAttribute('title')], ['Review the changes since a fixed point.', 'Review the changes since a fixed point.\nAlong two axes.']);
  assert.equal(first.querySelector('.sk-meta.muted')!.textContent, 'mattpocock/skills · 2026-11-10');
  assert.equal(rows(page)[2]!.querySelector('.sk-desc'), null);
  // Everything else is in the help, closed at first.
  assert.deepEqual([paragraphs(page), help(page).open, help(page).querySelector('summary')!.textContent], [[], false, 'How to change the skills of a step']);
  assert.deepEqual(helpLines(page), [chosenIn('Workflow settings'), change(), COORDINATOR]);
  assert.deepEqual([page.$('set-skills').querySelector('.set-note'), section(page).querySelector('.sk-coordinator')], [null, null]);
  assert.equal(page.$('menu-skills').textContent, '2 in use');
  // Nothing to switch: no box, and nothing but reads went out.
  assert.equal(page.$('set-skills').querySelectorAll('input[type="checkbox"]').length, 0);
  assert.deepEqual(page.requests.filter(({ method }) => method !== 'GET'), []);

  // The page select has Skills in its group Settings: its choice opens that part, which reads them.
  const board = await openPage('');
  assert.equal(root(board).hidden, true);
  const pages = board.$('page-select');
  assert.deepEqual([pages.querySelector('optgroup')!.getAttribute('label'), pages.querySelectorAll('optgroup option').map((option) => option.getAttribute('value'))],
    ['Settings', ['settings/workspaces', 'workflows', 'settings/skills', 'settings/checks', 'settings/digest', 'settings/worklog']]);
  pages.value = 'settings/skills';
  pages.dispatch('change');
  await board.flush();
  assert.deepEqual([root(board).hidden, board.location.hash, pages.value, board.document.activeElement, board.$('set-skills').hidden, reads(board).length], [false, '#settings/skills', 'settings/skills', pages, false, 1]);
  // Refresh reads them again; an answer to the read before it is dropped, and the count is the last one's.
  board.$('skills-refresh').click();
  assert.equal(reads(board).length, 2);
  reads(board)[1]!.respond(200, payload({ skills: payload().skills.slice(0, 1) }));
  await board.flush();
  reads(board)[0]!.respond(200, payload());
  await board.flush();
  assert.deepEqual([rows(board).length, board.$('menu-skills').textContent], [1, '1 in use']);
});

test('skills client: the skills are read each time Skills opens, from another page of Settings and from any other one, and by no other page of Settings; its own entry again reads nothing', async () => {
  const page = await openPage('#settings/workspaces');
  const go = async (hash: string): Promise<number> => {
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await page.flush();
    return reads(page).length;
  };
  assert.equal(reads(page).length, 0);
  assert.deepEqual([await go('#settings/digest'), await go('#settings/worklog')], [0, 0]);
  assert.equal(await go('#settings/skills'), 1);
  reads(page)[0]!.respond(200, payload());
  await page.flush();
  assert.deepEqual([await go('#settings/workspaces'), await go('#settings/skills')], [1, 2]);
  // The skills of the last read show while the page reads them again.
  assert.equal(rows(page).length, 4);
  page.$('open-settings').click();
  page.$('menu-skills').closest('a')!.click();
  await page.flush();
  assert.equal(reads(page).length, 2);
  assert.deepEqual([await go('#stats'), await go('#settings/skills')], [2, 3]);
  // A read that fails leaves them too, and says so.
  reads(page)[2]!.respond(500, '');
  await page.flush();
  assert.equal(rows(page).length, 4);
  assert.match(section(page).textContent, /The skills could not be read \(api\/skills: HTTP 500\)\./);
});

test('skills client: the menu Settings reads the skills for its line when no read brought them, once at a time and again after a failed one; Skills chosen before the answer reads them once more, and the last answer counts', async () => {
  const page = await openPage('');
  const line = (): string => page.$('menu-skills').textContent;
  const toggle = (): void => page.$('open-settings').click();
  assert.deepEqual([line(), reads(page).length], ['Loading…', 0]);
  toggle();
  toggle();
  toggle();
  assert.deepEqual([page.$('settings-menu').hidden, line(), reads(page).length], [false, 'Loading…', 1]);
  reads(page)[0]!.respond(500, '');
  await page.flush();
  assert.deepEqual([line(), reads(page).length], ['Could not be read', 1]);
  // Opened again, the menu tries again; Skills reads them besides, and the menu's older answer is dropped.
  toggle();
  toggle();
  assert.equal(reads(page).length, 2);
  page.$('menu-skills').closest('a')!.click();
  assert.deepEqual([page.location.hash, page.$('settings-menu').hidden, page.document.activeElement, reads(page).length], ['#settings/skills', true, page.$('set-skills-title'), 3]);
  reads(page)[2]!.respond(200, payload({ skills: payload().skills.slice(0, 1) }));
  await page.flush();
  reads(page)[1]!.respond(200, payload());
  await page.flush();
  assert.deepEqual([line(), rows(page).length], ['1 in use', 1]);
  // Read once, the menu reads nothing more, and a failed read of the page leaves its line.
  toggle();
  toggle();
  assert.equal(reads(page).length, 3);
  page.$('skills-refresh').click();
  reads(page)[3]!.respond(500, '');
  await page.flush();
  assert.equal(line(), '1 in use');
});

test('skills client: a read under way after a failed one says that the skills load, in place of the failure and its Retry: when Skills opens after the menu\'s failed read, and after Retry, whose focus waits on the heading; the menu\'s line and the last rows stay', async () => {
  const page = await openPage('');
  const line = (): string => page.$('menu-skills').textContent;
  const retry = (): FakeElement | null => section(page).querySelector('[data-sk="retry"]');
  const said = (): string => section(page).textContent;
  const fail = async (index: number): Promise<void> => {
    reads(page)[index]!.respond(500, '');
    await page.flush();
  };
  const failure = 'The skills could not be read (api/skills: HTTP 500).Retry';
  const press = (): void => {
    retry()!.focus();
    retry()!.click();
  };
  page.$('open-settings').click();
  await fail(0);
  assert.equal(line(), 'Could not be read');
  page.$('menu-skills').closest('a')!.click();
  assert.deepEqual([page.location.hash, reads(page).length, said(), line()], ['#settings/skills', 2, 'Loading the skills…', 'Could not be read']);
  await fail(1);
  assert.deepEqual([said(), page.document.activeElement], [failure, page.$('set-skills-title')]);

  // Retry waits in the same way. Its next failure brings the button and its focus back.
  press();
  assert.deepEqual([reads(page).length, said(), line(), page.document.activeElement], [3, 'Loading the skills…', 'Could not be read', page.$('set-skills-title')]);
  await fail(2);
  assert.deepEqual([said(), page.document.activeElement], [failure, retry()]);
  // A focus that moved elsewhere meanwhile stays there.
  press();
  page.$('skills-refresh').focus();
  await fail(3);
  assert.deepEqual([said(), page.document.activeElement], [failure, page.$('skills-refresh')]);

  // An answer to a read before the last one leaves the page waiting.
  press();
  page.$('skills-refresh').click();
  await fail(4);
  assert.equal(said(), 'Loading the skills…');
  reads(page)[5]!.respond(200, payload());
  await page.flush();
  assert.deepEqual([rows(page).length, retry(), said().includes('Loading'), line()], [4, null, false, '2 in use']);

  // With rows from a read before, they stay under the failure and while Retry waits.
  page.$('skills-refresh').click();
  await fail(6);
  assert.deepEqual([rows(page).length, retry() !== null], [4, true]);
  press();
  assert.deepEqual([rows(page).length, retry(), paragraphs(page)[0], line()], [4, null, 'Loading the skills…', '2 in use']);
  reads(page)[7]!.respond(200, payload());
  await page.flush();
  assert.deepEqual([rows(page).length, paragraphs(page), page.document.activeElement], [4, [], page.$('set-skills-title')]);

  // Left during Retry and opened again, the page keeps the focus on its heading when Retry's answer comes last.
  page.$('skills-refresh').click();
  await fail(8);
  press();
  for (const hash of ['#settings/workspaces', '#settings/skills']) {
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await page.flush();
  }
  await fail(10);
  await fail(9);
  assert.deepEqual([retry() !== null, page.document.activeElement], [true, page.$('set-skills-title')]);

  // Closing a SKILL.md gives the focus straight to the skill's name, without the heading, which would scroll the list.
  nameOf(page, 'grilling').click();
  let headed = 0;
  const title = page.$('set-skills-title');
  const focus = title.focus.bind(title);
  title.focus = () => {
    headed += 1;
    focus();
  };
  root(page).querySelector('[data-sk="close"]')!.click();
  assert.deepEqual([headed, page.document.activeElement], [0, nameOf(page, 'grilling')]);
});

test('skills client: another page, of Settings or not, by the menu, the select, the bar or the address, closes an open SKILL.md and drops its read; the choice of the filter stays', async () => {
  const page = await openSkills();
  const panel = (): FakeElement | null => root(page).querySelector('.sk-read');
  choice(page, 'All').click();
  const ways: Array<[string, () => void]> = [
    ['#settings/workspaces', () => { page.$('open-settings').click(); page.$('menu-workspaces').closest('a')!.click(); }],
    ['#settings/worklog', () => { page.$('page-select').value = 'settings/worklog'; page.$('page-select').dispatch('change'); }],
    ['#settings/digest', () => { page.location.hash = '#settings/digest'; page.window.dispatch('hashchange'); }],
    ['#stats', () => page.$('open-stats').click()],
    ['#workflow', () => { page.location.hash = '#workflow'; page.window.dispatch('hashchange'); }],
    ['#workflows', () => { page.$('page-select').value = 'workflows'; page.$('page-select').dispatch('change'); }],
  ];
  for (const [index, [hash, choose]] of ways.entries()) {
    page.location.hash = '#settings/skills';
    page.window.dispatch('hashchange');
    await page.flush();
    assert.equal(panel(), null, hash);
    root(page).querySelector('[data-sk-open="grilling"]')!.click();
    await page.flush();
    assert.notEqual(panel(), null, hash);
    choose();
    const closed = (): boolean => root(page).hidden || panel() === null;
    assert.deepEqual([page.location.hash, closed()], [hash, true]);
    textReads(page)[index]!.respond(200, { name: 'grilling', text: 'late', truncated: false });
    await page.flush();
    assert.equal(closed(), true, hash);
  }
  page.location.hash = '#settings/skills';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([panel(), choice(page, 'All').getAttribute('aria-pressed')], [null, 'true'], 'opened again');
});

test('skills client: a step\'s name leads to the step in the workspace last chosen on the Workflow page where the entry has it, else in the entry\'s first; its accessible name says which; the steps of a workspace called plan are text', async () => {
  const linksOf = async (chosen?: string): Promise<ReturnType<typeof links>> => links(rows(await openSkills(payload(), chosen))[0]!.querySelector('.sk-uses')!);
  const all = (first: string, second: string): ReturnType<typeof links> => [
    ['Implement', `#workflow/${first}:implement`, `Implement, in the workflow of ${first}`],
    ['Fix', `#workflow/${first}:fix`, `Fix, in the workflow of ${first}`],
    ['Merge request text', `#workflow/${first}:mr_text`, `Merge request text, in the workflow of ${first}`],
    ['Plan check (Codex)', `#workflow/${second}:plan:task_check`, `Plan check (Codex), in the workflow of ${second}`],
    ['Human review', `#workflow/${second}:human_review`, `Human review, in the workflow of ${second}`],
  ];
  assert.deepEqual(await linksOf(), all('api', 'app'));
  assert.deepEqual(await linksOf('web'), all('web', 'web'));
  assert.deepEqual(await linksOf('api'), all('api', 'app'));
  assert.deepEqual(await linksOf('_shared'), all('api', 'app'));

  // A click follows the link: the Workflow page reads that workspace, and Back returns to Settings.
  const page = await openSkills();
  page.location.hash = rows(page)[0]!.querySelectorAll('.sk-uses a')[4]!.getAttribute('href')!;
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([root(page).hidden, page.$('workflow').hidden, page.requests.at(-1)!.path], [true, false, 'api/workflows?workspace=app']);

  const skill = (used_by: unknown) => ({ name: 'tdd', source: null, updated: null, description: null, used_by });
  // The workspace is chosen first, from all of the entry's: where it is plan, remembered or the entry's
  // first, the steps are text and lead to no other workspace.
  const withPlan = payload({
    skills: [skill([use([inJob('fix')], ['plan']), use([inJob('implement')], ['plan', 'web']), use([inJob('mr_text')], ['app', 'plan'])])],
    unread: ['plan'], missing: [{ name: 'gone', used_by: [use([inJob('fix')], ['plan'])] }],
  });
  const inApp = ['Merge request text', '#workflow/app:mr_text', 'Merge request text, in the workflow of app'];
  const inWeb = ['Implement', '#workflow/web:implement', 'Implement, in the workflow of web'];
  for (const [chosen, expected] of [['plan', []], [undefined, [inApp]], ['web', [inWeb, inApp]]] as const) {
    const plan = await openSkills(withPlan, chosen);
    assert.deepEqual(usedBy(rows(plan)[0]!), ['Fix · plan', 'Implement · plan, web', 'Merge request text · app, plan'], chosen);
    assert.deepEqual(links(section(plan)).slice(0, -2), expected, chosen);
  }
});

test('skills client: the two reviews have the names of who reads, unless the server names the step', async () => {
  const skill = (name: string, places: Place[]) => ({ name, source: null, updated: null, description: null, used_by: [use(places, ['app'])] });
  const page = await openSkills(payload({
    skills: [skill('own', [inJob('codex_gate'), inJob('claude_review')]), skill('named', [{ ...inJob('codex_gate'), label: 'Codex gate' }, { step: 'claude_review', label: null, agent: 'claude' }])],
  }));
  assert.deepEqual(rows(page).map(usedBy), [['Codex check, Claude\'s review · app'], ['Codex gate, Claude\'s review (Claude) · app']]);
  assert.deepEqual(links(rows(page)[0]!)[0], ['Codex check', '#workflow/app:codex_gate', 'Codex check, in the workflow of app']);
});

test('skills client: the help names the settings that #workflow opens, by the workflow that is known to be the default there, and leads to the shared ones; a visit of the shared settings changes neither name', async () => {
  const page = await openSkills(payload(), 'app');
  const answer = async (workspace: string): Promise<void> => {
    const reply = fixtureReply('/api/workflows', new URLSearchParams({ workspace: workspace === 'app' ? 'fixture' : workspace }));
    assert.equal(reply?.kind, 'json');
    const request = page.requests.filter(({ path }) => path === `api/workflows?workspace=${workspace}`).at(-1)!;
    request.respond(200, JSON.parse(JSON.stringify((reply as { body: unknown }).body).replaceAll('"fixture"', '"app"')));
    await page.flush();
  };
  const back = async (): Promise<void> => {
    await goTo(page, '#settings/skills');
    reads(page).at(-1)!.respond(200, payload());
    await page.flush();
  };
  const SHARED = ['Shared settings', '#workflow?ws=_shared'];
  assert.deepEqual(helpLinks(page), [['Default workflow in app', '#workflow'], SHARED]);
  await goTo(page, SHARED[1]!);
  assert.deepEqual([page.$('workflow').hidden, root(page).hidden], [false, true]);
  await answer('_shared');
  await back();
  assert.deepEqual(helpLinks(page), [['Default workflow in app', '#workflow'], SHARED]);
  // Its own page read, the link has the same name as that page.
  await goTo(page, '#workflow');
  await answer('app');
  assert.match(page.$('workflow').querySelector('h2')!.textContent, /^Classic in app/);
  await back();
  assert.deepEqual([helpLinks(page), helpLines(page)[0]], [[['Classic in app', '#workflow'], SHARED], chosenIn('Classic in app')]);

  // Without an installed skill there is no table to start from, and the help has both links.
  const none = await openSkills(payload({ skills: [] }), 'app');
  assert.deepEqual([helpLinks(none), helpLines(none)], [[['Default workflow in app', '#workflow'], SHARED], [chosenIn('Default workflow in app'), change('there'), COORDINATOR]]);
});

test('skills client: above the filters the listed skills that are not installed, with their steps and how to install one, then the workspaces not counted, each a link', async () => {
  const one = await openSkills(payload({ unread: ['api'] }));
  assert.deepEqual(paragraphs(one), ['Not counted here: api. Its workflow has a problem, which Workflows shows.']);
  assert.deepEqual(links(section(one).querySelector('.sk-unread')!), [['api', '#workflow/api:implement', 'Implement, in the workflow of api']]);
  assert.equal(section(one).querySelector('.sk-missing'), null);

  const page = await openSkills(payload({
    unread: ['api', 'web'],
    missing: [
      { name: 'prototype', used_by: [use([inPlan('planner_session', 'Planner session')], ['api', 'app'], true)] },
      { name: 'resolving', used_by: [use([inJob('fix')], ['app']), use([inJob('implement'), inJob('mr_text')], ['web'])] },
    ],
  }));
  assert.deepEqual(paragraphs(page), ['npx skills add <source> installs one.', 'Not counted here: api, web. Their workflows have a problem, which Workflows shows.']);
  assert.deepEqual(section(page).querySelectorAll('.sk-missing li').map((node) => node.textContent), [
    'prototype is not installed, so these steps go without it: Planner session · all workspaces', 'resolving is not installed, so these steps go without it: Fix · app; Implement, Merge request text · web',
  ]);
  assert.deepEqual(links(section(page).querySelector('.sk-missing')!)[0], ['Planner session', '#workflow/api:plan:planner_session', 'Planner session, in the workflow of api']);
  const parts = (section(page).children[0] as FakeElement).children.map((node) => (node as FakeElement).className || (node as FakeElement).tagName);
  assert.deepEqual(parts, ['sk-missing', 'fs13 sk-unread', 'sk-filters', 'sk-box', 'muted fs13 sk-none', 'sk-help']);
});

test('skills client: when the coordinator\'s state could not be read, the reason stands below the closed help, no skill has a line about it and the help says nothing of it', async () => {
  const message = 'No coordinator workspace (SF_COORDINATOR_WORKSPACE): "software-factory" is not registered.';
  const page = await openSkills(payload({ coordinator: { error: { code: 'no_coordinator_workspace', message } } }));
  assert.deepEqual([heads(page), rows(page).map((row) => row.children.length), section(page).querySelectorAll('.sk-state').length], [['Skill', 'Used by'], [2, 2, 2, 2], 0]);
  assert.deepEqual([paragraphs(page), help(page).open, helpLines(page)], [[`Coordinator: ${message}`], false, [chosenIn('Workflow settings'), change()]]);
  assert.equal((section(page).children[0] as FakeElement).children.at(-1), section(page).querySelector('.sk-coordinator'));
});

test('skills client: Skills shows the skills in use at first; the filter by words and the one by use hide the rows together, each choice with its count; they and the focus stay through a read, and the choice also when the page is left; no row left says so; no skill installed says how one is', async () => {
  const page = await openSkills();
  const choices = (): Array<[string, string | null]> => section(page).querySelectorAll('.sk-used button').map((node) => [node.textContent, node.getAttribute('aria-pressed')]);
  assert.deepEqual([choices(), shownRows(page)], [[['All 4', 'false'], ['In use 2', 'true'], ['Not in use 2', 'false']], ['code-review', 'grilling']]);
  choice(page, 'All').click();
  assert.deepEqual([choices()[0], shownRows(page)], [['All 4', 'true'], ['code-review', 'grilling', 'implement', 'tdd']]);
  const filter = (): FakeElement => section(page).querySelector('input[type="search"]')!;
  const type = (words: string): void => {
    filter().value = words;
    filter().dispatch('input');
  };
  type('GRILL');
  assert.deepEqual(shownRows(page), ['grilling']);
  type('driven');
  assert.deepEqual(shownRows(page), ['tdd']);
  type('');
  choice(page, 'In use').focus();
  choice(page, 'In use').click();
  assert.deepEqual([shownRows(page), choices(), page.document.activeElement === choice(page, 'In use')], [['code-review', 'grilling'], [['All 4', 'false'], ['In use 2', 'true'], ['Not in use 2', 'false']], true]);
  choice(page, 'Not in use').click();
  assert.deepEqual(shownRows(page), ['implement', 'tdd']);
  // Both at once, the counts of all the skills; a line where nothing is left.
  assert.equal(section(page).querySelector('.sk-none')!.hidden, true);
  type('grill');
  assert.deepEqual([shownRows(page), choices()[0], section(page).querySelector('.sk-none')!.hidden, paragraphs(page)[0]], [[], ['All 4', 'false'], false, 'No skill passes the filter.']);

  // Both filters and the focus stay across a read.
  filter().focus();
  type('driven');
  page.$('skills-refresh').click();
  reads(page).at(-1)!.respond(200, payload());
  await page.flush();
  assert.deepEqual([shownRows(page), filter().value, page.document.activeElement === filter(), choice(page, 'Not in use').getAttribute('aria-pressed')], [['tdd'], 'driven', true, 'true']);
  // Not in use stays the choice on another page and back.
  type('');
  await goTo(page, '#stats');
  await goTo(page, '#settings/skills');
  reads(page).at(-1)!.respond(200, payload());
  await page.flush();
  assert.deepEqual([shownRows(page), choice(page, 'Not in use').getAttribute('aria-pressed')], [['implement', 'tdd'], 'true']);
  // A read that fails leaves the rows and the choice; Retry reads the list again.
  page.$('skills-refresh').click();
  reads(page).at(-1)!.respond(500, '');
  await page.flush();
  assert.deepEqual([shownRows(page), choice(page, 'Not in use').getAttribute('aria-pressed'), paragraphs(page)], [['implement', 'tdd'], 'true', ['The skills could not be read (api/skills: HTTP 500).']]);
  const before = reads(page).length;
  section(page).querySelector('[data-sk="retry"]')!.click();
  assert.equal(reads(page).length, before + 1);
  reads(page).at(-1)!.respond(200, payload());
  await page.flush();
  assert.deepEqual([shownRows(page), paragraphs(page)], [['implement', 'tdd'], []]);
  // The focus stays on a step's link too.
  choice(page, 'All').click();
  const link = (): FakeElement => rows(page)[0]!.querySelectorAll('.sk-uses a')[3]!;
  link().focus();
  page.$('skills-refresh').click();
  reads(page).at(-1)!.respond(200, payload());
  await page.flush();
  assert.equal(page.document.activeElement, link());

  const none = await openSkills(payload({ skills: [], missing: [{ name: 'tdd', used_by: [use([inJob('fix')], ['app'])] }] }));
  assert.deepEqual([paragraphs(none), none.$('menu-skills').textContent], [['npx skills add <source> installs it.', 'No skills installed: npx skills add <source> installs one.'], '0 in use']);
  assert.deepEqual([section(none).querySelector('.sk-filters'), section(none).querySelector('.sk-missing li')!.textContent], [null, 'tdd is not installed, so these steps go without it: Fix · app']);
});

test('skills client: a skill\'s name opens its SKILL.md in a row under it, across both columns, as text (a <script> stays text), and closes it; Close and Escape, also from the filter, close it with the focus on the name, the next Escape goes back', async () => {
  const page = await openSkills();
  const name = (skill: string): FakeElement => nameOf(page, skill);
  choice(page, 'All').click();
  name('grilling').focus();
  name('grilling').click();
  await page.flush();
  assert.deepEqual(textReads(page).map((request) => request.path), ['api/skills/grilling']);
  const panel = (): FakeElement | null => root(page).querySelector('.sk-read');
  assert.match(panel()!.textContent, /Loading…/);
  assert.deepEqual([readings(page).map(([under]) => under), panel()!.querySelectorAll('td').map((cell) => cell.getAttribute('colspan')), name('grilling').getAttribute('aria-expanded'), name('tdd').getAttribute('aria-expanded'), page.document.activeElement],
    [['grilling'], ['2'], 'true', 'false', name('grilling')]);
  const text = '---\nname: grilling\n---\n<script>alert(1)</script><b>bold</b>';
  textReads(page)[0]!.respond(200, { name: 'grilling', text, truncated: false });
  await page.flush();
  const pre = panel()!.querySelector('pre.sk-text')!;
  assert.equal(pre.textContent, text);
  assert.deepEqual([pre.querySelectorAll('script').length, pre.querySelectorAll('b').length, pre.getAttribute('tabindex')], [0, 0, '0']);
  panel()!.querySelector('[data-sk="close"]')!.click();
  assert.deepEqual([panel(), page.document.activeElement], [null, name('grilling')]);
  // Its name again closes it as well.
  name('grilling').click();
  assert.notEqual(panel(), null);
  name('grilling').click();
  assert.deepEqual([panel(), name('grilling').getAttribute('aria-expanded'), page.document.activeElement], [null, 'false', name('grilling')]);

  // A failed read, a cut file; Escape closes the row first, then goes back to the board.
  name('tdd').click();
  await page.flush();
  textReads(page).at(-1)!.respond(404, '');
  await page.flush();
  assert.match(panel()!.textContent, /The skill could not be read \(api\/skills\/tdd: HTTP 404\)\./);
  const filter = section(page).querySelector('input[type="search"]')!;
  filter.focus();
  assert.equal(page.key('Escape').defaultPrevented, true);
  assert.deepEqual([panel(), root(page).hidden, page.document.activeElement], [null, false, name('tdd')]);
  name('code-review').click();
  await page.flush();
  textReads(page).at(-1)!.respond(200, { name: 'code-review', text: 'x', truncated: true });
  await page.flush();
  assert.match(panel()!.textContent, /only its first 256 KB are shown/);
  page.key('Escape');
  assert.deepEqual([panel(), page.document.activeElement], [null, name('code-review')]);
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash], [true, false, '#board']);
});

test('skills client: one SKILL.md is open at a time, and an answer that comes late shows nowhere: after another skill was opened, and after Escape, Close, either filter, a list without the skill, a skill that left the filter\'s choice, or Back', async () => {
  const page = await openSkills();
  nameOf(page, 'code-review').click();
  nameOf(page, 'grilling').click();
  textReads(page)[1]!.respond(200, skillText('grilling', 'the second'));
  await page.flush();
  textReads(page)[0]!.respond(200, skillText('code-review', 'the first'));
  await page.flush();
  assert.deepEqual(readings(page), [['grilling', 'SKILL.mdClosethe second']]);
  page.key('Escape');

  const search = (): FakeElement => section(page).querySelector('input[type="search"]')!;
  const type = (words: string): void => {
    search().focus();
    search().value = words;
    search().dispatch('input');
  };
  const without = payload().skills.filter(({ name }) => name !== 'grilling');
  const unused = payload().skills.map((skill) => (skill.name === 'grilling' ? { ...skill, used_by: [] } : skill));
  // Each way, then what has the focus, where the way says it.
  const ways: Array<[string, () => void | Promise<void>, (() => FakeElement)?]> = [
    ['Escape', () => void page.key('Escape'), () => nameOf(page, 'grilling')],
    ['Close', () => section(page).querySelector('[data-sk="close"]')!.click(), () => nameOf(page, 'grilling')],
    ['the words', () => type('axes'), search],
    ['the choice', () => { choice(page, 'Not in use').focus(); choice(page, 'Not in use').click(); }, () => choice(page, 'Not in use')],
    ['a list without it', () => refresh(page, payload({ skills: without })), search],
    ['no list at all', () => refresh(page, payload({ skills: [] })), () => page.$('set-skills-title')],
    ['not in use any more', () => refresh(page, payload({ skills: unused })), search],
    ['Back', () => goTo(page, '#settings/workspaces')],
  ];
  for (const [way, close, focused] of ways) {
    nameOf(page, 'grilling').focus();
    nameOf(page, 'grilling').click();
    assert.deepEqual(readings(page).map(([under]) => under), ['grilling'], way);
    const late = textReads(page).at(-1)!;
    await close();
    const row = shownRows(page).includes('grilling');
    assert.deepEqual([readings(page), root(page).querySelectorAll('[aria-expanded="true"][data-sk-open]').length], [[], 0], way);
    if (focused !== undefined) {
      assert.equal(page.document.activeElement, focused(), way);
      assert.equal(row, way === 'Escape' || way === 'Close', way);
    }
    late.respond(200, skillText('grilling', 'late'));
    await page.flush();
    assert.deepEqual(readings(page), [], way);
    // The way back to a page that shows the skill: it stays closed.
    await goTo(page, '#settings/skills');
    await refresh(page);
    choice(page, 'In use').click();
    type('');
    assert.deepEqual([readings(page), shownRows(page)], [[], ['code-review', 'grilling']], way);
  }
});

test('skills client: a redraw, by an update of the dashboard or a Refresh that keeps the skill, leaves the text where it was scrolled, the help open and the focus on the same control', async () => {
  // The same step on two lines of the skill, for other workspaces each.
  const twice = payload({ skills: [{ ...payload().skills[0], used_by: [use([inJob('implement'), inJob('fix')], ['app']), use([inJob('implement')], ['web'])] }, ...payload().skills.slice(1)] });
  const page = await openSkills(twice);
  nameOf(page, 'code-review').click();
  textReads(page)[0]!.respond(200, skillText('code-review', 'long\n'.repeat(500)));
  await page.flush();
  const box = (): FakeElement => section(page).querySelector('.sk-text')!;
  const update = async (): Promise<void> => {
    page.streams.at(-1)!.emit('workspaces', { workspaces: [{ name: 'app', path: '/srv/app', liveJobs: 1, problem: null, handoff: null, color: 'teal' }] });
    await page.flush();
  };
  help(page).open = true;
  box().scrollTop = 420;
  const controls = ['text', 'close', 'open:grilling', 'filter', 'used:used', 'help', 'help:shared', 'use:code-review:implement::web'];
  for (const key of controls) {
    const control = (): FakeElement => section(page).querySelectorAll('[data-sk]').find((node) => node.dataset.sk === key)!;
    for (const [how, redraw] of [['an update', update], ['a refresh', () => refresh(page, twice)]] as const) {
      control().focus();
      const old = box();
      await redraw();
      assert.notEqual(box(), old, 'the page was drawn anew');
      assert.deepEqual([box().scrollTop, help(page).open, page.document.activeElement === control(), readings(page).length, textReads(page).length], [420, true, true, 1, 1], `${key}: ${how}`);
    }
  }
  // Another skill begins at its start.
  nameOf(page, 'grilling').click();
  textReads(page)[1]!.respond(200, skillText('grilling', 'short'));
  await page.flush();
  assert.deepEqual([box().textContent, box().scrollTop], ['short', 0]);
  // The skill whose step had the focus goes: the filter takes it, and the heading where there is none.
  section(page).querySelectorAll('[data-sk]').find((node) => node.dataset.sk === 'use:code-review:implement::web')!.focus();
  await refresh(page, payload({ skills: payload().skills.slice(1) }));
  assert.equal(page.document.activeElement, section(page).querySelector('input[type="search"]'));
  await refresh(page, payload({ skills: [] }));
  assert.equal(page.document.activeElement, page.$('set-skills-title'));
});

test('skills client: a failed read with Retry; the board, job, ticket, digest and stats pages hide Settings; no element has a style attribute', async () => {
  const page = await openPage('#settings/skills');
  reads(page)[0]!.respond(500, '');
  await page.flush();
  assert.match(root(page).textContent, /The skills could not be read \(api\/skills: HTTP 500\)\.Retry/);
  assert.equal(page.$('menu-skills').textContent, 'Could not be read');
  root(page).querySelectorAll('button').find((node) => node.textContent === 'Retry')!.click();
  await page.flush();
  reads(page)[1]!.respond(200, payload());
  await page.flush();
  assert.equal(rows(page).length, 4);
  assert.deepEqual(root(page).querySelectorAll('[style]'), []);

  for (const [hash, shown] of [['#app/T-1', 'job'], ['#app/P-1/ticket', 'ticket'], ['#digest', 'digest'], ['#stats', 'stats'], ['', 'board']] as const) {
    page.location.hash = '#settings/skills';
    page.window.dispatch('hashchange');
    await page.flush();
    assert.equal(root(page).hidden, false, hash);
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await page.flush();
    assert.deepEqual([root(page).hidden, page.$(shown).hidden], [true, false], hash);
  }
});
