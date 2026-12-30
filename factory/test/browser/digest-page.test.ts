// The Digest page in a real browser over stored records: the empty state and Generate now (polled
// until the new digest appears); the Brief (the default: Waits on you, a card per daily in two
// columns at 1440 px and stacked at 400 px, Copy for the stand-up, Merged by colleagues, the link of
// the head, which opens Digest settings, and the footer); a row and its ticket number opened with the
// mouse and with Enter; the Repositories tab (one ticket across the app, a card per followed
// workspace: the headline, the effect on my work, what landed with the earlier entries folded, the
// live branches); a digest whose model call failed; the earlier digests; and narrow widths without
// horizontal overflow.
import assert from 'node:assert/strict';
import type { DigestRecord, DigestWorkspace } from '../../src/digest-run.js';
import type { LandedEntry, LiveBranch } from '../../src/digest.js';
import { browserTest, eventually, type Fixture, JOBS, PLANNED, WS } from './support.js';

const TO = '2026-11-06T07:00:00.000Z';
const hoursBefore = (hours: number): string => new Date(Date.parse(TO) - hours * 3_600_000).toISOString();

function landed(sha: string, hours: number, extra: Partial<LandedEntry> = {}): LandedEntry {
  return {
    sha, full_sha: `${sha}${'0'.repeat(30)}`, author: 'Colleague', mine: false, date: hoursBefore(hours), subject: `SHOP-7: Change ${sha}`, merge: false, ticket: 'SHOP-7',
    why: 'Because.', files: ['src/orders.ts'], files_total: 1, dirs: ['src'], stat: '1 file changed, 2 insertions(+)', ...extra,
  };
}

function branch(name: string, extra: Partial<LiveBranch> = {}): LiveBranch {
  return { name, local: false, author: 'Colleague', mine: false, date: hoursBefore(5), age_days: 0, ahead: 2, behind: 1, local_only: 0, subject: `Work on ${name}`, ticket: null, landed: false, earlier_merge: false, ...extra };
}

function workspace(name: string, app: string, git: DigestWorkspace['git'], extra: Partial<DigestWorkspace> = {}): DigestWorkspace {
  return {
    name, app, description: null, description_source: null, track: true, my_work: false,
    fetch: { status: 'ok', message: null, last_fetch_ok_at: TO, notes: [] }, git, error: null, ...extra,
  };
}

// A model text of an English record: en repeats text; a themed item of a daily.
function e(text: string): { text: string; en: string } {
  return { text, en: text };
}
const theme = (topic: string, text: string, tickets: string[]) => ({ topic: e(topic), text: e(text), tickets });

function record(id: string, extra: Partial<DigestRecord> = {}): DigestRecord {
  const api = workspace('api', 'shop', {
    main: 'main', me: 'me@example.invalid',
    landed: [landed('a1b2c3d4e5', 2, { author: 'Me Myself', mine: true }), landed('f6a7b8c9d0', 40, { subject: 'SHOP-6: An older change', ticket: 'SHOP-6' })],
    branches: [
      branch('SHOP-8-mine', { mine: true, author: 'Me Myself', behind: 14, overlap: ['src/orders.ts'], hit_by: [{ sha: 'a1b2c3d4e5', files: ['src/orders.ts'] }], files: ['src/orders.ts'], ticket: 'SHOP-8' }),
      branch('SHOP-9-job', { mine: true, local: true, author: 'Me Myself', ticket: 'SHOP-9' }),
      branch('SHOP-2-done', { landed: true }),
    ],
    my_commits: [], notes: [],
  }, { my_work: true, description: 'The shop backend.', description_source: 'workspace' });
  const web = workspace('web', 'shop', { main: 'main', me: null, landed: [landed('0a0b0c0d0e', 3, { ticket: 'SHOP-7' })], branches: [], my_commits: [], notes: [] });
  const tools = workspace('tools', 'tools', null, { fetch: { status: 'skipped', message: 'mirror not created: could not read from the remote', last_fetch_ok_at: null, notes: [] } });
  return {
    id, trigger: 'scheduled', started_at: TO, ended_at: '2026-11-06T07:02:00.000Z', period: { from: '2026-11-05T07:00:00.000Z', to: TO },
    // Yesterday starts 24 hours before the digest: the day before it in any time zone.
    daily_days: { yesterday: { from: hoursBefore(24), to: hoursBefore(7) }, today: { from: hoursBefore(7), to: TO } },
    model: 'sonnet', language: 'English', workspaces: [api, web, tools],
    daily_sources: [{ app: 'shop', workspaces: ['api'], commits: [{ sha: 'a1b2c3d4e5', ref: 'SHOP-8-mine', date: hoursBefore(20), subject: 'SHOP-8: My orders', why: '', stat: '', workspace: 'api' }], jobs: [], open_branches: [] }],
    output: {
      repos: [
        { name: 'api', headline: e('The orders list landed; the work moves to payments.'), merged: [{ sha: 'a1b2c3d4e5', problem: e('The shop can list its orders.') }], branches: [{ ref: 'SHOP-8-mine', what: e('My orders work, behind main.') }], impact_on_me: [e('SHOP-8-mine shares src/orders.ts with a1b2c3d4e5: a rebase is due.')] },
        { name: 'web', headline: e('The orders page follows the API.'), merged: [{ sha: '0a0b0c0d0e', problem: e('The page shows the orders.') }], branches: [], impact_on_me: [] },
      ],
      cross_repo: [{ ticket: 'SHOP-7', by_workspace: { api: e('The list endpoint landed.'), web: e('The page landed.') }, for_me: e('Likely nothing to do.') }],
      dailies: [
        {
          app: 'shop', workspaces: ['api'], yesterday: [theme('The orders', 'the shop lists the orders it took.', ['SHOP-8'])], today_done: [theme('Payments', 'the card form takes cards.', ['SHOP-10'])],
          problems: [e('SHOP-8-mine is 14 commits behind main.')], plan: [e('Rebase SHOP-8-mine on main.')], next: [e('Finish SHOP-8.')],
        },
        { app: 'tools', workspaces: ['tools'], yesterday: [theme('The release script', 'it signs the packages.', ['TL-1', 'TL-2', 'TL-3', 'TL-4', 'TL-5'])], today_done: [], problems: [], plan: [], next: [] },
      ],
    },
    cost_usd: 0.31, error: null, notes: [], counts: { landed: 3, live_branches: 3, impact: 1 },
    in_progress: [
      { workspace: 'api', app: 'shop', ticket: 'SHOP-9', title: 'The payment form', state: 'needs_human', stop_code: 'gate_failed', iteration: 2, since: hoursBefore(1) },
      { workspace: 'api', app: 'shop', ticket: 'SHOP-11', title: 'The receipts', state: 'working', stop_code: null, iteration: 4, since: hoursBefore(1) },
    ],
    ...extra,
  };
}

// The fixture's workspace follows its main branch: a digest is scheduled.
function followed(fx: Fixture): void {
  fx.setup.workspace = { path: '/srv/shop', description: null, app: 'shop', handoff: null, color: null, digest: { track: true, my_work: true } };
}

const repositories = async (fx: Fixture): Promise<void> => fx.page.getByRole('tab', { name: 'Repositories' }).click();

const card = (fx: Fixture, name: string) => fx.page.locator(`#digest .dg-repo[data-ws="${name}"]`);
const daily = (fx: Fixture, app: string) => fx.page.locator(`#digest .dg-card[data-app="${app}"]`);

// What is wider than the screen: the page, the Digest's head and its scroller.
const wide = (fx: Fixture): Promise<string[]> => fx.page.evaluate(() => [document.documentElement, document.querySelector('#digest .jhead')!, document.querySelector('#digest .form2')!]
  .filter((node) => node.scrollWidth > node.clientWidth).map((node) => `${node.tagName}.${node.className}: ${node.scrollWidth} > ${node.clientWidth}`));

browserTest('digest page: no digest yet; Generate now posts once, polls every 10 s and opens the new digest', async (fx) => {
  await fx.page.clock.install();
  await fx.open('digest');
  await fx.page.getByText('No digest yet').waitFor();
  assert.equal(await fx.page.locator('#digest .jhead .title').innerText(), 'Digest');
  // The schedule is set in Digest settings: the empty state says so, the link stands in the head alone.
  assert.match(await fx.page.locator('#digest .dg-empty').innerText(), /at each time set in Digest settings/);
  assert.deepEqual(await fx.page.locator('#digest').getByRole('link', { name: 'Digest settings' }).evaluateAll((links) => links.map((link) => [link.closest('.jhead') !== null, link.getAttribute('href')])), [[true, '#settings/digest']]);
  const request = fx.posted('api/digests/run');
  await fx.page.getByRole('button', { name: 'Generate now' }).click();
  assert.deepEqual((await request).postDataJSON(), {});
  await fx.page.getByRole('button', { name: 'Generating…' }).waitFor();
  assert.equal(await fx.page.getByRole('button', { name: 'Generating…' }).isDisabled(), true);
  assert.deepEqual(fx.digests.starts, ['manual']);
  // The run ends with its record; the next poll opens it.
  fx.digests.records.push(record('20261106T070000Z-manual', { trigger: 'manual' }));
  fx.digests.running = false;
  await fx.page.clock.runFor(10_000);
  await fx.page.locator('#digest .dg-waits').waitFor();
  assert.equal(new URL(fx.page.url()).hash, '#digest/20261106T070000Z-manual');
  await repositories(fx);
  await card(fx, 'api').waitFor();
  assert.deepEqual(fx.problems, []);
});

browserTest('digest page: the Brief at 1440 px: the header, Waits on you, two columns of daily cards, Copy for the stand-up as plain text, Merged by colleagues, the footer, and the link of the head, which opens Digest settings', async (fx) => {
  followed(fx);
  fx.digests.records.push(record('20261106T070000Z-scheduled'));
  await fx.page.setViewportSize({ width: 1440, height: 900 });
  await fx.page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(fx.url).origin });
  await fx.open('digest');
  await daily(fx, 'tools').waitFor();
  assert.deepEqual(await fx.page.locator('#digest [role="tab"]').allInnerTexts(), ['Brief', 'Repositories']);
  assert.equal(await fx.page.locator('#digest [role="tab"][aria-selected="true"]').innerText(), 'Brief');
  assert.match(await fx.page.locator('#digest .dg-period').innerText(), /^\w+day \d{1,2} November · covers \w+day \d{1,2} November \d\d:\d\d to \w+day \d{1,2} November \d\d:\d\d · made at \d\d:\d\d$/);
  assert.equal(await fx.page.locator('#digest .dg-cost').innerText(), 'cost $0.31');
  assert.match(await fx.page.locator('#digest .dg-pick option').innerText(), /^\w{3} \d{1,2} Nov, \d\d:\d\d · scheduled$/);
  // An English record: no language switch; Earlier digests and a secondary Generate now on the right.
  assert.equal(await fx.page.locator('#digest .dg-lang').count(), 0);
  assert.equal(await fx.page.getByRole('button', { name: 'Generate now' }).getAttribute('class'), 'btn');
  // Waits on you: the job that waits for me, then the risks.
  const waits = fx.page.locator('#digest .dg-waits');
  assert.equal(await waits.locator('.dg-count').innerText(), '3');
  assert.match(await waits.locator('.dg-wait').first().innerText(), /^SHOP-9\s+The payment form\s+Decide\s+today$/);
  assert.deepEqual(await waits.locator('.dg-risk .dg-wstate').allInnerTexts(), ['Risk', 'Risk']);
  // Two columns: the cards side by side.
  const [shop, tools] = await Promise.all([daily(fx, 'shop').boundingBox(), daily(fx, 'tools').boundingBox()]);
  assert.ok(shop !== null && tools !== null);
  assert.equal(Math.round(shop.y), Math.round(tools.y));
  assert.ok(tools.x > shop.x + shop.width - 1, `${JSON.stringify(shop)} ${JSON.stringify(tools)}`);
  assert.deepEqual(await wide(fx), []);
  // The shop card: Yesterday, Today with Done by and Next, Problems, Working now, the source folded.
  const shopCard = daily(fx, 'shop');
  assert.deepEqual(await shopCard.locator('h4').allInnerTexts(), ['Yesterday', 'Today', 'Problems', 'Working now']);
  assert.match(await shopCard.locator('.dg-today h5').first().innerText(), /^Done by \d\d:\d\d$/);
  assert.equal(await shopCard.locator('.dg-yesterday li').innerText(), 'SHOP-8, The orders: the shop lists the orders it took.');
  assert.match(await shopCard.locator('.dg-working li').innerText(), /^SHOP-11\s+The receipts\s+Working, round 4\s+(\d\d:\d\d|\d{4}-\d\d-\d\d)$/);
  assert.equal(await shopCard.locator('details summary').last().innerText(), 'Made from 1 commit and 0 jobs');
  // Five keys behind "5 tickets", opened on a click.
  const keys = daily(fx, 'tools').getByRole('button', { name: '5 tickets' });
  assert.equal(await keys.getAttribute('aria-expanded'), 'false');
  await keys.click();
  await daily(fx, 'tools').locator('.dg-keys').waitFor();
  assert.equal(await daily(fx, 'tools').locator('.dg-keys').innerText(), 'TL-1, TL-2, TL-3, TL-4, TL-5');
  // Copy for the stand-up: plain text.
  await shopCard.getByRole('button', { name: 'Copy for the stand-up' }).click();
  await shopCard.getByText('Copied.').waitFor();
  assert.equal(await fx.page.evaluate(() => navigator.clipboard.readText()), [
    'Yesterday:', '- The orders (SHOP-8): the shop lists the orders it took.',
    'Today:', '- done: Payments (SHOP-10): the card form takes cards.', '- Finish SHOP-8.', '- Rebase SHOP-8-mine on main.',
    'Problems:', '- SHOP-8-mine is 14 commits behind main.',
  ].join('\n'));
  // Merged by colleagues: per followed workspace, mine left out.
  const merged = fx.page.locator('#digest .dg-colleagues');
  assert.deepEqual(await merged.locator('.dg-repo-group h4').allInnerTexts(), ['api', 'web']);
  assert.match(await merged.locator('li', { hasText: 'The page shows the orders.' }).innerText(), /^SHOP-7\s*The page shows the orders\.\s*Colleague · (\d\d:\d\d|\d{4}-\d\d-\d\d)$/);
  assert.equal(await merged.locator('li', { hasText: 'The shop can list its orders.' }).count(), 0);
  // The footer: the next digest alone. The page has one link to its time, in the head.
  assert.match(await fx.page.locator('#digest .dg-foot').innerText(), /^Next digest: \w+day \d{1,2} \w+ at 08:00 \(weekdays\)\.$/);
  const link = fx.page.locator('#digest a[href="#settings/digest"]');
  assert.deepEqual(await link.evaluateAll((links) => links.map((node) => [node.textContent, node.closest('.jhead') !== null])), [['Digest settings', true]]);
  await link.click();
  await eventually(async () => new URL(fx.page.url()).hash, '#settings/digest');
  const heading = fx.page.locator('#settings #set-digest-title');
  await heading.waitFor();
  assert.equal(await heading.innerText(), 'Digest settings');
  await eventually(async () => heading.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return node === document.activeElement && box.top >= 0 && box.bottom <= window.innerHeight;
  }), true);
  // The page's own link leads back.
  await fx.page.getByRole('link', { name: 'Open the Digest' }).click();
  await daily(fx, 'tools').waitFor();
  assert.equal(await fx.page.locator('#digest .jhead .title').innerText(), 'Digest');
  assert.deepEqual(fx.problems, []);
});

browserTest('digest page: a click on a row\'s text and Enter on its number open the ticket\'s page, a job or a plan; of several numbers each opens its own; the page uses the window down to its lower edge', async (fx) => {
  const row = (ticket: string, title: string, state: 'ready_for_human_review' | 'working' | 'needs_human') => ({ workspace: WS, app: 'shop', ticket, title, state, stop_code: null, iteration: 2, since: hoursBefore(1) });
  const base = record('20261106T070000Z-scheduled');
  fx.digests.records.push(record('20261106T070000Z-scheduled', {
    in_progress: [row(JOBS.ready, 'The greeting', 'ready_for_human_review'), row(PLANNED.unqueued, 'The plan', 'needs_human'), row(JOBS.working, 'The words', 'working')],
    output: { ...base.output!, dailies: [{ ...base.output!.dailies[0]!, workspaces: [WS], yesterday: [theme('The greetings', 'two are ready.', [JOBS.working, 'SHOP-99', PLANNED.unqueued])] }] },
  }));
  await fx.open('digest');
  const waits = fx.page.locator('#digest .dg-waits');
  const page = (): string => new URL(fx.page.url()).hash;
  const back = async (): Promise<void> => {
    await fx.page.goBack();
    await waits.waitFor();
  };
  await waits.locator(`a[href="#${WS}/${JOBS.ready}"]`).waitFor();
  const scroller = await fx.page.locator('#digest .form2').boundingBox();
  assert.equal(scroller!.y + scroller!.height, 900);
  // The mouse, on the title.
  await waits.getByText('The greeting', { exact: true }).click();
  await fx.page.locator('#job').waitFor();
  assert.equal(page(), `#${WS}/${JOBS.ready}`);
  await back();
  // The keys: the row shows the focus of its number, and Enter opens the plan, which has no job.
  const plan = waits.getByRole('link', { name: PLANNED.unqueued });
  await plan.focus();
  await fx.page.keyboard.press('Shift+Tab');
  await fx.page.keyboard.press('Tab');
  assert.deepEqual(await plan.evaluate((node) => [node === document.activeElement, getComputedStyle(node.closest('li')!).outlineStyle]), [true, 'solid']);
  await fx.page.keyboard.press('Enter');
  await fx.page.locator('#ticket').waitFor();
  assert.equal(page(), `#${WS}/${PLANNED.unqueued}/ticket`);
  await back();
  // The row of a running ticket, from its state at the right.
  await daily(fx, 'shop').locator('.dg-working .dg-state').click();
  await fx.page.locator('#job').waitFor();
  assert.equal(page(), `#${WS}/${JOBS.working}`);
  await back();
  // Several numbers: the button opens the list, the text of the row nothing.
  const item = daily(fx, 'shop').locator('.dg-yesterday li');
  await item.getByRole('button', { name: '3 tickets' }).click();
  await item.locator('.dg-keys').waitFor();
  await item.getByText('two are ready.').click();
  assert.equal(page(), '#digest');
  assert.deepEqual(await item.locator('a').evaluateAll((links) => links.map((node) => node.getAttribute('href'))), [`#${WS}/${JOBS.working}`, `#${WS}/${PLANNED.unqueued}/ticket`]);
  await item.getByRole('link', { name: PLANNED.unqueued }).click();
  await fx.page.locator('#ticket').waitFor();
  assert.equal(page(), `#${WS}/${PLANNED.unqueued}/ticket`);
  assert.deepEqual(fx.problems, []);
});

browserTest('digest page: Repositories: the Worklog row\'s place, one ticket across the app, then a card per followed workspace', async (fx) => {
  fx.digests.records.push(record('20261106T070000Z-scheduled'));
  await fx.open();
  await fx.page.locator('#open-digest').click();
  await repositories(fx);
  await card(fx, 'api').waitFor();
  assert.equal(new URL(fx.page.url()).hash, '#digest');
  // The Brief's panel is not on this tab.
  assert.equal(await fx.page.locator('#digest .dg-waits').count(), 0);
  // One ticket across the app: Ticket | api | web | For me.
  const table = fx.page.locator('#digest table.dgx');
  assert.deepEqual(await table.locator('th').allInnerTexts(), ['Ticket', 'api', 'web', 'For me']);
  assert.deepEqual(await table.locator('tbody td').allInnerTexts(), ['SHOP-7', 'The list endpoint landed.', 'The page landed.', 'Likely nothing to do.']);
  // The followed workspaces, in order; the one without data says why.
  assert.deepEqual(await fx.page.locator('#digest .dg-repo .dg-name').allInnerTexts(), ['api', 'web', 'tools']);
  const api = card(fx, 'api');
  assert.equal(await api.locator('.dg-headline').innerText(), 'The orders list landed; the work moves to payments.');
  assert.equal(await api.locator('.dg-impact li').innerText(), 'SHOP-8-mine shares src/orders.ts with a1b2c3d4e5: a rebase is due.');
  assert.equal(await card(fx, 'web').locator('.dg-impact').count(), 0);
  // Landed on main: what it solves with the ticket, the subject small, mine marked; the earlier one folded.
  const entries = api.locator('.dg-sec').filter({ hasText: 'Landed on main' }).locator('.dg-landed').first().locator('li');
  assert.equal(await entries.count(), 1);
  assert.match(await entries.first().locator('.dg-what').innerText(), /SHOP-7\s*The shop can list its orders\./);
  assert.equal(await entries.first().locator('.dg-subject').innerText(), 'SHOP-7: Change a1b2c3d4e5');
  assert.equal(await entries.first().locator('.tag', { hasText: 'mine' }).count(), 1);
  const fold = api.locator('details.dg-fold');
  assert.equal(await fold.locator('summary').innerText(), 'Earlier in the period (1)');
  assert.equal(await fold.locator('li').isVisible(), false);
  await fold.locator('summary').click();
  assert.match(await fold.locator('li .dg-what').innerText(), /SHOP-6: An older change/);
  // Live branches: not the landed one; behind over 10 flagged; local marked; shared files for mine.
  const branches = api.locator('.dg-branches > li');
  assert.deepEqual(await branches.locator('.dg-ref').allInnerTexts(), ['SHOP-8-mine', 'SHOP-9-job']);
  assert.equal(await branches.first().locator('.dg-behind').innerText(), '−14');
  assert.equal(await branches.first().locator('.dg-overlap').innerText(), 'Shares with main: src/orders.ts');
  assert.equal(await branches.first().locator('.dg-what').innerText(), 'My orders work, behind main.');
  assert.equal(await branches.nth(1).locator('.tag', { hasText: 'local' }).count(), 1);
  assert.equal(await card(fx, 'tools').locator('.notline').innerText(), 'mirror not created: could not read from the remote');
  // Without a workspace that follows, the footer says no digest is scheduled.
  assert.equal(await fx.page.locator('#digest .dg-foot').innerText(), 'No digest is scheduled.');
  assert.deepEqual(fx.problems, []);
});

browserTest('digest page: a failed model call shows the Git data with a note; the Brief keeps Waits on you and the colleagues\' landings by their subjects; the earlier digests by date', async (fx) => {
  fx.digests.records.push(
    record('20261105T070000Z-scheduled', { started_at: '2026-11-05T07:00:00.000Z', ended_at: '2026-11-05T07:01:00.000Z' }),
    record('20261106T070000Z-scheduled', { output: null, error: 'The digest ended with error_during_execution: boom', daily_sources: [], cost_usd: null }),
  );
  await fx.open('digest');
  await fx.page.locator('#digest .dg-waits').waitFor();
  // The Brief: Waits on you (the job still waits), then the note; no daily card but Working now's.
  assert.deepEqual(await fx.page.locator('#digest .dg-body > *').evaluateAll((nodes) => nodes.slice(0, 3).map((node) => node.className)), ['edtabs dg-tabs', 'card2 dg-waits', 'notline bad']);
  assert.equal(await fx.page.locator('#digest .dg-waits .dg-count').innerText(), '1');
  assert.deepEqual(await fx.page.locator('#digest .dg-card').evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.app)), ['shop']);
  assert.equal(await daily(fx, 'shop').getByRole('button', { name: 'Copy for the stand-up' }).count(), 0);
  assert.match(await fx.page.locator('#digest .dg-colleagues li', { hasText: 'SHOP-7: Change 0a0b0c0d0e' }).innerText(), /Colleague/);
  assert.equal(await fx.page.locator('#digest .dg-cost').count(), 0);
  await repositories(fx);
  await card(fx, 'api').waitFor();
  assert.equal(await fx.page.locator('#digest .notline.bad').innerText(), 'The model call failed (The digest ended with error_during_execution: boom); the Git data is shown without its summary.');
  assert.equal(await fx.page.locator('#digest table.dgx').count(), 0);
  assert.match(await card(fx, 'api').locator('.dg-landed li').first().innerText(), /SHOP-7: Change a1b2c3d4e5/);
  // The earlier digest, by date.
  const pick = fx.page.getByLabel('Earlier digests');
  assert.equal((await pick.locator('option').allInnerTexts()).length, 2);
  await pick.selectOption('20261105T070000Z-scheduled');
  await eventually(async () => new URL(fx.page.url()).hash, '#digest/20261105T070000Z-scheduled');
  await fx.page.getByRole('tab', { name: 'Brief' }).click();
  await fx.page.locator('#digest .dg-card[data-app="shop"] [data-dg="copy"]').waitFor();
  // Back to the board with Escape.
  await fx.page.keyboard.press('Escape');
  await fx.page.locator('#board').waitFor();
  assert.equal(await fx.page.locator('#digest').isHidden(), true);
});

// A phone (360, 390 px), 400 px with the cards stacked, and a tablet (768 px).
for (const width of [360, 390, 400, 768] as const) {
  browserTest(`digest page: at ${width} px the cards stack and nothing is wider than the screen, on both tabs`, async (fx) => {
    followed(fx);
    fx.digests.records.push(record('20261106T070000Z-scheduled'));
    await fx.page.setViewportSize({ width, height: 800 });
    await fx.open('digest');
    await daily(fx, 'tools').waitFor();
    assert.deepEqual(await wide(fx), []);
    const [shop, tools] = await Promise.all([daily(fx, 'shop').boundingBox(), daily(fx, 'tools').boundingBox()]);
    assert.ok(shop !== null && tools !== null);
    assert.equal(Math.round(shop.x), Math.round(tools.x));
    assert.ok(tools.y >= shop.y + shop.height - 1, `${JSON.stringify(shop)} ${JSON.stringify(tools)}`);
    await repositories(fx);
    await card(fx, 'api').waitFor();
    assert.deepEqual(await wide(fx), []);
    assert.equal(await fx.page.getByRole('button', { name: 'Generate now' }).isVisible(), true);
  });
}
