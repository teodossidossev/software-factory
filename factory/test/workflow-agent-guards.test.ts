// The guards of a workflow agent step: the write grant of the approved Task (taskWriteFiles), the
// protected path policy and its mounts (src/protected-paths.ts) and the agent's private scratch
// (src/agent-scratch.ts). The real bubblewrap checks run where bwrap starts (bubblewrapStarts) and
// skip with BWRAP_CANNOT_START elsewhere.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  AGENT_SCRATCH_DIR, IMPLEMENTER_SCRATCH_KEY, ownedImplementerSession, ownedState, pickUpAgentScratch, prepareAgentScratch, readScratchReferences, reconcileAgentScratch, recordScratchSession, releaseAgentScratch, type ScratchOwner,
} from '../src/agent-scratch.js';
import { bindableFile, claimWriteGrant, GuardRefusal, hiddenRoots, type ProtectedPathInput, protectedMounts, protectedPaths } from '../src/protected-paths.js';
import type { PinnedPolicy } from '../src/execution/workflow-skill-launch.js';
import { pathDenials } from '../src/sandbox-denials.js';
import { taskSha256, taskWriteFiles } from '../src/task-file.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { BWRAP_CANNOT_START, bubblewrapStarts } from './support/fake-bwrap.js';

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const SHA = 'a'.repeat(64);
const refused = (reason: string) => (error: unknown): boolean => error instanceof GuardRefusal && error.code === 'sandbox_unavailable' && error.reason === reason;

test('taskWriteFiles: the Create and Modify bullets of the single top-level ## Files section, outside fences, normalized; Delete, globs, absolute paths and traversal left out', () => {
  const body = [
    '---', 'ticket: T-1', '---', '# T-1', '## Basis', '- Create `not/files.ts`.', '## Files',
    '- Create `factory/src/protected-paths.ts`.', '- Modify `factory/workflows/classic.yaml` for the guard.', '- Modify `./factory/./src/a.ts`.', '- Modify `factory/workflows/other/../hidden.yaml`.',
    '- Delete `factory/src/old.ts`.', '- Modify `factory/src/*.ts`.', '- Modify `/etc/passwd`.', '- Modify `../outside.ts`.', '- Modify `a\\b.ts`.',
    '- Modify `docs/with space.md` and `docs/second.md`.', '* Create `factory/src/protected-paths.ts`.', '### Notes', '- Modify `factory/test/x.test.ts`.',
    '```', '- Modify `in/fence.ts`.', '```', '## Verification', '- Modify `after/files.ts`.',
  ].join('\n');
  assert.deepEqual(taskWriteFiles(body), ['factory/src/protected-paths.ts', 'factory/workflows/classic.yaml', 'factory/src/a.ts', 'docs/with space.md', 'factory/test/x.test.ts']);
  assert.deepEqual(taskWriteFiles('# T\n## Files\n- Modify `a.ts`.\n## Files\n- Modify `b.ts`.\n'), []);
  assert.deepEqual(taskWriteFiles('# T\n## Scope\n- Modify `a.ts`.\n'), []);
  // A ## Files heading inside a fence is no section.
  assert.deepEqual(taskWriteFiles('# T\n~~~\n## Files\n- Modify `x.ts`.\n~~~\n## Files\n- Create `y.ts`.\n'), ['y.ts']);
});

test('the claim freezes a grant only for a workflow claim of the exact approved Task text: none for a classic, an unapproved or a stale approval', async () => {
  const body = '# T-1\n## Files\n- Modify `factory/workflows/classic.yaml`.\n- Create `src/new.ts`.\n';
  const approved = taskSha256(body);
  const history = (shas: string[]) => async (sha256: string): Promise<string | undefined> => (shas.includes(sha256) ? '2026-12-14T09:00:00.000Z' : undefined);
  assert.deepEqual(await claimWriteGrant('workflow', body, history([approved])), { task_sha256: approved, paths: ['factory/workflows/classic.yaml', 'src/new.ts'] });
  assert.equal(await claimWriteGrant('classic', body, history([approved])), undefined, 'classic');
  assert.equal(await claimWriteGrant(undefined, body, history([approved])), undefined, 'a claim before the engine switch');
  assert.equal(await claimWriteGrant('workflow', body, history([])), undefined, 'unapproved');
  assert.equal(await claimWriteGrant('workflow', `${body}\nEdited after the approval.\n`, history([approved])), undefined, 'a stale approval of an earlier text');
});

interface Fixture {
  root: string;
  input: ProtectedPathInput;
}

// A job's folders as the factory lays them out: the worktree inside the state folder, the job's
// folder with its verified snapshot, the settings folder, a home with provider folders.
async function fixture(role: ProtectedPathInput['role'] = 'implementer', snapshot = true): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sf-guards-')));
  roots.push(root);
  const home = join(root, 'home');
  const stateDir = join(home, '.local', 'state', 'software-factory');
  const worktree = join(stateDir, 'worktrees', 'app', 'T-1');
  const jobDir = join(stateDir, 'jobs', 'app', 'T-1');
  const configDir = join(home, '.config', 'software-factory');
  for (const dir of [join(worktree, 'factory', 'workflows'), join(worktree, 'src'), jobDir, join(configDir, 'workflows'), join(home, '.claude'), join(home, '.codex')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(configDir, 'auth.env'), 'SF_TOKEN=secret\n');
  await writeFile(join(home, '.claude', '.credentials.json'), '{"token":"t"}');
  await writeFile(join(worktree, 'factory', 'workflows', 'a.yaml'), 'a\n');
  await writeFile(join(worktree, 'factory', 'workflows', 'b.yaml'), 'b\n');
  await writeFile(join(worktree, 'src', 'x.ts'), 'x\n');
  if (snapshot) {
    const template = { schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null }, bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } }, flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] } };
    const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
    await writeWorkflowSnapshot(jobDir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  }
  const skills = join(stateDir, 'skills', 'implement');
  await mkdir(skills, { recursive: true });
  const scratch = join(jobDir, AGENT_SCRATCH_DIR, 'implementer-implementer');
  await mkdir(scratch, { recursive: true });
  return {
    root,
    input: {
      workspace: 'app', worktree, jobDir, stateDir, configDir, home, env: { HOME: home }, role, scratch,
      restore: [{ source: skills, target: join(scratch, 'config', 'skills', 'implement') }], skillSources: [skills],
      grant: { task_sha256: SHA, paths: ['factory/workflows/a.yaml', 'src/x.ts', 'factory/workflows/missing.yaml'] },
    },
  };
}

test('protectedPaths: the settings, the state and the provider homes hidden with their aliases; a job without a verified snapshot, a missing input, a replaced source and an overlap refused', async () => {
  const { root, input } = await fixture();
  const policy = await protectedPaths(input);
  for (const hidden of [input.configDir, input.stateDir, join(input.home, '.claude'), join(input.home, '.codex'), join(input.home, '.claude.json')]) {
    assert.ok(policy.hidden.includes(hidden), hidden);
  }
  // A relocated provider home reached through a link: the link and its real folder hidden.
  const elsewhere = join(root, 'elsewhere', 'claude');
  await mkdir(elsewhere, { recursive: true });
  await symlink(elsewhere, join(root, 'claude-link'));
  assert.ok(hiddenRoots({ ...input, env: { HOME: input.home, CLAUDE_CONFIG_DIR: join(root, 'claude-link') } }).includes(elsewhere));
  // The installed skill restored read-only, pinned by its real path.
  assert.deepEqual(policy.restore, [{ source: input.restore[0]!.source, target: input.restore[0]!.target }]);
  await assert.rejects(protectedPaths({ ...(await fixture('implementer', false)).input }), refused('mount_unsafe'));
  await assert.rejects(protectedPaths({ ...input, restore: [{ source: join(root, 'gone'), target: join(input.scratch, 'x') }] }), refused('mount_unsafe'));
  await assert.rejects(protectedPaths({ ...input, worktree: input.home }), refused('mount_unsafe'));
  await assert.rejects(protectedPaths({ ...input, scratch: join(input.worktree, 'scratch') }), refused('mount_unsafe'));
  // The worktree's templates replaced by a link.
  const replaced = await fixture();
  await rm(join(replaced.input.worktree, 'factory', 'workflows'), { recursive: true });
  await symlink(join(replaced.root, 'elsewhere'), join(replaced.input.worktree, 'factory', 'workflows'));
  await assert.rejects(protectedPaths(replaced.input), refused('mount_unsafe'));
  // An overlay replaced by a link.
  const overlay = await fixture();
  await symlink('/etc/hostname', join(overlay.input.configDir, 'workflows', 'app.yaml'));
  await assert.rejects(protectedPaths(overlay.input), refused('mount_unsafe'));
});

test('protectedPaths: the grant makes only existing single-link regular protected files writable, for the approved text it was frozen for, and only for the roles that write', async () => {
  const { input } = await fixture();
  const hard = join(input.worktree, 'factory', 'workflows', 'b.yaml');
  await link(hard, join(input.worktree, 'b-second.yaml'));
  const policy = await protectedPaths({ ...input, grant: { task_sha256: SHA, paths: [...input.grant!.paths, 'factory/workflows/b.yaml'] } });
  // src/x.ts is the writable worktree's own; b.yaml has two links; missing.yaml does not exist.
  assert.deepEqual(policy.grants, [join(input.worktree, 'factory', 'workflows', 'a.yaml')]);
  assert.equal(policy.writable, true);
  // A stale or absent approval froze no grant at the claim (the claimWriteGrant test above): nothing is writable.
  assert.deepEqual((await protectedPaths({ ...input, grant: undefined })).grants, [], 'no approval, no grant');
  // .git, the agent configuration and a write denial inside the writable worktree are read-only again; a read-only role needs none.
  await mkdir(join(input.worktree, '.git'));
  await writeFile(join(input.worktree, '.mcp.json'), '{}\n');
  await writeFile(join(input.worktree, 'src', 'denied.ts'), 'd\n');
  const guarded = await protectedPaths({ ...input, denyWrite: [join(input.worktree, 'src', 'denied.ts'), '/etc/hosts'] });
  for (const path of [join(input.worktree, '.git'), join(input.worktree, '.mcp.json'), join(input.worktree, 'src', 'denied.ts')]) {
    assert.ok(guarded.readOnlyAgain.includes(path), path);
  }
  assert.ok(!guarded.readOnlyAgain.includes('/etc/hosts'));
  const guardedArgs = protectedMounts(guarded);
  const gitAt = guardedArgs.findIndex((_, index) => guardedArgs[index] === '--ro-bind' && guardedArgs[index + 1] === join(input.worktree, '.git'));
  assert.ok(gitAt > guardedArgs.indexOf(input.worktree) && gitAt < guardedArgs.lastIndexOf(join(input.worktree, 'factory', 'workflows')) - 1);
  assert.deepEqual((await protectedPaths({ ...input, role: 'review', denyWrite: [join(input.worktree, 'src', 'denied.ts')] })).readOnlyAgain, []);
  for (const role of ['review', 'gate', 'simplify', 'last_review'] as const) {
    const readOnly = await protectedPaths({ ...input, role });
    assert.deepEqual([readOnly.writable, readOnly.grants], [false, []], role);
  }
  for (const role of ['implementer', 'mr_text', 'rebase'] as const) {
    assert.equal((await protectedPaths({ ...input, role })).writable, true, role);
  }
  // The mounts: hidden roots first, the worktree, its protected folder read-only, then the granted
  // file's folder open, its sibling read-only and the granted file no mount point.
  const args = protectedMounts(policy);
  const at = (needle: string[]): number => args.findIndex((_, index) => needle.every((part, offset) => args[index + offset] === part));
  const workflows = join(input.worktree, 'factory', 'workflows');
  assert.ok(at(['--tmpfs', input.stateDir]) >= 0);
  assert.ok(at(['--bind', input.worktree, input.worktree]) > at(['--tmpfs', input.stateDir]));
  assert.ok(at(['--ro-bind', workflows, workflows]) > at(['--bind', input.worktree, input.worktree]));
  assert.ok(at(['--bind', workflows, workflows]) > at(['--ro-bind', workflows, workflows]));
  assert.ok(at(['--ro-bind', hard, hard]) > at(['--bind', workflows, workflows]));
  assert.ok(!args.includes(policy.grants[0]!));
  assert.ok(at(['--ro-bind', input.restore[0]!.source, input.restore[0]!.target]) > at(['--bind', input.scratch, input.scratch]));
  const reviewArgs = protectedMounts(await protectedPaths({ ...input, role: 'review' }));
  assert.ok(reviewArgs.join(' ').includes(`--ro-bind ${input.worktree} ${input.worktree}`));
  assert.ok(!reviewArgs.join(' ').includes(`--bind ${input.worktree} ${input.worktree}`));
});

test('protectedMounts: only the direct folder of a granted file opens, a nested one after the folder above it; a write denial stays read-only; a folder with a symbolic link stays closed, its granted file written in place', async () => {
  const { input } = await fixture();
  const workflows = join(input.worktree, 'factory', 'workflows');
  const deep = join(workflows, 'sub', 'deep');
  await mkdir(deep, { recursive: true });
  await writeFile(join(deep, 'c.yaml'), 'c\n');
  await writeFile(join(deep, 'd.yaml'), 'd\n');
  const grant = { task_sha256: SHA, paths: ['factory/workflows/sub/deep/c.yaml', 'factory/workflows/a.yaml'] };
  // The mounts from the first one that opens a folder up to the scratch's.
  const opened = async (over: Partial<ProtectedPathInput> = {}): Promise<string[]> => {
    const args = protectedMounts(await protectedPaths({ ...input, grant, ...over }));
    const closed = args.findIndex((arg, index) => arg === '--ro-bind' && args[index + 1] === workflows);
    return args.slice(closed + 3, args.findIndex((arg, index) => arg === '--bind' && args[index + 1] === input.scratch));
  };
  const bind = (path: string): string[] => ['--bind', path, path];
  const readOnly = (path: string): string[] => ['--ro-bind', path, path];
  const nested = [...bind(deep), ...readOnly(join(deep, 'd.yaml'))];
  assert.deepEqual(await opened({ grant: { ...grant, paths: grant.paths.slice(0, 1) } }), nested, 'the folders above stay closed');
  const both = await opened();
  assert.deepEqual(both.slice(0, 3), bind(workflows));
  assert.deepEqual(both.slice(-nested.length), nested, 'the nested folder after the one above it');
  assert.deepEqual(both.slice(3, -nested.length).filter((arg) => arg !== '--ro-bind').sort(), [join(workflows, 'b.yaml'), join(workflows, 'b.yaml'), join(workflows, 'sub'), join(workflows, 'sub')]);
  // A granted file that is a write denial opens nothing.
  const denied = await opened({ denyWrite: [join(workflows, 'a.yaml')] });
  assert.deepEqual(denied, [...readOnly(join(workflows, 'a.yaml')), ...nested]);
  // Neither does one inside a denied folder: its own, or one above it.
  assert.deepEqual(await opened({ denyWrite: [workflows] }), readOnly(workflows), 'a denied folder above both');
  const deniedSub = await opened({ denyWrite: [join(workflows, 'sub')] });
  assert.deepEqual(deniedSub.slice(0, 6), [...readOnly(join(workflows, 'sub')), ...bind(workflows)]);
  assert.ok(!deniedSub.includes(deep), 'a denied ancestor of the nested grant');
  assert.ok(!(await opened({ denyWrite: [deep] })).join(' ').includes(`--bind ${deep} `), 'the denied folder of the nested grant');
  await symlink('b.yaml', join(workflows, 'link.yaml'));
  assert.deepEqual(await opened(), [...bind(join(workflows, 'a.yaml')), ...nested]);
});

test('protectedMounts: a granted skill file inside the agent configuration opens nothing', async () => {
  const { input } = await fixture();
  const skill = join(input.worktree, '.claude', 'skills', 'review');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), 's\n');
  const policy = await protectedPaths({ ...input, skillSources: [skill], grant: { task_sha256: SHA, paths: ['.claude/skills/review/SKILL.md'] } });
  assert.deepEqual(policy.grants, [join(skill, 'SKILL.md')]);
  const args = protectedMounts(policy);
  assert.ok(!args.some((arg, index) => arg === '--bind' && args[index + 1]!.startsWith(join(input.worktree, '.claude'))));
});

test('protectedMounts: a granted file deleted or replaced since the policy was built opens nothing, and is read-only in a folder another grant opens', async () => {
  const changes: Record<string, (path: string, root: string) => Promise<void>> = {
    deleted: (path) => rm(path),
    'a folder': async (path) => { await rm(path); await mkdir(path); },
    'a second link': (path, root) => link(path, join(root, 'second.yaml')),
    'a symbolic link': async (path, root) => { await rm(path); await symlink(join(root, 'home'), path); },
    'reached through a link': async (path, root) => { await rename(join(path, '..'), join(root, 'moved')); await symlink(join(root, 'moved'), join(path, '..')); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const { root, input } = await fixture();
    const policy = await protectedPaths(input);
    const [granted] = policy.grants;
    const workflows = join(input.worktree, 'factory', 'workflows');
    await change(granted!, root);
    const args = protectedMounts(policy);
    assert.ok(!args.some((arg, index) => arg === '--bind' && [workflows, granted].includes(args[index + 1])), name);
  }
  const { input } = await fixture();
  const policy = await protectedPaths({ ...input, grant: { task_sha256: SHA, paths: ['factory/workflows/a.yaml', 'factory/workflows/b.yaml'] } });
  const [replaced, kept] = policy.grants as [string, string];
  await changes['a folder']!(replaced, input.home);
  const args = protectedMounts(policy);
  assert.ok(args.some((arg, index) => arg === '--ro-bind' && args[index + 1] === replaced));
  assert.ok(!args.includes(kept));
});

test('protectedMounts: a sibling whose name is not valid UTF-8 refuses the launch', async () => {
  const { input } = await fixture();
  const policy = await protectedPaths(input);
  await writeFile(Buffer.concat([Buffer.from(join(input.worktree, 'factory', 'workflows', 'x')), Buffer.from([0xff])]), 'x\n');
  assert.throws(() => protectedMounts(policy), refused('mount_unsafe'));
  // Without a grant the folder is bound whole, so the name does not matter.
  assert.ok(protectedMounts(await protectedPaths({ ...input, grant: undefined })).length > 0);
});

test('protectedPaths: a selected skill named through an alias outside the worktree that leads into it is protected by its real folder, read-only after the writable worktree', async () => {
  const { root, input } = await fixture();
  const inside = join(input.worktree, 'skills', 'implement');
  await mkdir(inside, { recursive: true });
  await writeFile(join(inside, 'SKILL.md'), 's\n');
  const alias = join(root, 'skill-alias');
  await symlink(inside, alias);
  const policy = await protectedPaths({ ...input, restore: [{ source: alias, target: join(input.scratch, 'config', 'skills', 'implement') }], skillSources: [alias] });
  assert.ok(policy.protectedInWorktree.includes(inside));
  assert.deepEqual(policy.restore.map((entry) => entry.source), [inside], 'the alias pinned to its real folder');
  const args = protectedMounts(policy);
  const at = (needle: string[]): number => args.findIndex((_, index) => needle.every((part, offset) => args[index + offset] === part));
  assert.ok(at(['--ro-bind', inside, inside]) > at(['--bind', input.worktree, input.worktree]));
  // An alias that leads outside the worktree adds nothing inside it.
  assert.ok(!(await protectedPaths(input)).protectedInWorktree.some((path) => path.includes('skills')));
});

test('bindableFile: a regular file of a single link reached without a link; missing is false; a link or a second link refused', async () => {
  const { root } = await fixture();
  await writeFile(join(root, 'auth.json'), '{}');
  assert.equal(bindableFile(join(root, 'auth.json')), true);
  assert.equal(bindableFile(join(root, 'none.json')), false);
  await symlink(join(root, 'auth.json'), join(root, 'linked.json'));
  assert.throws(() => bindableFile(join(root, 'linked.json')), refused('mount_unsafe'));
  await link(join(root, 'auth.json'), join(root, 'hard.json'));
  assert.throws(() => bindableFile(join(root, 'auth.json')), refused('mount_unsafe'));
});

test('pathDenials: a provider login the environment relocates outside the home is denied, by the path given and by its real path', async () => {
  const { root, input } = await fixture();
  const relocated = join(root, 'relocated-claude');
  const codex = join(root, 'relocated-codex');
  await mkdir(relocated);
  await mkdir(codex);
  await writeFile(join(relocated, '.credentials.json'), '{}');
  await symlink(relocated, join(root, 'claude-alias'));
  const denials = await pathDenials({
    session: 'job', workspace: 'app', checkout: input.worktree, worktree: input.worktree, stateDir: input.stateDir, worktreeRoot: join(input.stateDir, 'worktrees'),
    configDir: input.configDir, env: { HOME: input.home, CLAUDE_CONFIG_DIR: join(root, 'claude-alias'), CODEX_HOME: codex }, tmp: root, systemRoot: root,
  });
  for (const path of [join(root, 'claude-alias', '.credentials.json'), join(relocated, '.credentials.json'), codex]) {
    assert.ok(denials.sandbox.denyRead.includes(path), path);
  }
});

const owner = (created_at = '2026-12-14T10:00:00.000Z'): ScratchOwner => ({ workspace: 'app', ticket: 'T-1', created_at, vendor: 'claude', step_id: 'implementer' });

test('agent scratch: a private run scratch with an empty-object global config; one writer per session; references kept across a runner exit; another run\'s state never resumed', async () => {
  const { input } = await fixture();
  const jobDir = input.jobDir;
  const first = await prepareAgentScratch({ jobDir, key: 'implementer-implementer', owner: owner() });
  assert.equal((await stat(first.dir)).mode & 0o777, 0o700);
  assert.equal(await readFile(join(first.config, '.claude.json'), 'utf8'), '{}');
  for (const name of ['projects', 'todos', 'skills']) {
    assert.ok((await stat(join(first.config, name))).isDirectory(), name);
  }
  // An overlapping attempt of the same session is refused while the first holds the lease.
  await assert.rejects(prepareAgentScratch({ jobDir, key: 'implementer-implementer', owner: owner() }), refused('scratch_unsafe'));
  await recordScratchSession(jobDir, 'implementer-implementer', owner(), 'session-1');
  await writeFile(join(first.config, 'projects', 'transcript.jsonl'), 'kept\n');
  await first.end();
  await first.end();
  // A later attempt (after a runner exit: the references are read from disk again) resumes the session.
  assert.equal(await ownedState(jobDir, 'implementer-implementer', owner()), 'session-1');
  const second = await prepareAgentScratch({ jobDir, key: 'implementer-implementer', owner: owner() });
  assert.equal(await readFile(join(second.config, 'projects', 'transcript.jsonl'), 'utf8'), 'kept\n');
  await second.end();
  // Another run (a Restart's created_at) never resumes it: its state is emptied first.
  assert.equal(await ownedState(jobDir, 'implementer-implementer', owner('2026-12-14T11:00:00.000Z')), undefined);
  const restarted = await prepareAgentScratch({ jobDir, key: 'implementer-implementer', owner: owner('2026-12-14T11:00:00.000Z') });
  await assert.rejects(lstat(join(restarted.config, 'projects', 'transcript.jsonl')));
  assert.equal(await ownedState(jobDir, 'implementer-implementer', owner('2026-12-14T11:00:00.000Z')), undefined, 'no handle until its init is verified');
  await restarted.end();
});

test('owned resume: the Implementer\'s session handle survives a runner exit while its run\'s scratch owns it; missing or another run\'s state starts fresh', async () => {
  const { input } = await fixture();
  const run = { workspace: 'app', ticket: 'T-1', created_at: owner().created_at };
  assert.equal(await ownedImplementerSession(input.jobDir, run), undefined, 'nothing recorded: fresh');
  const attempt = await prepareAgentScratch({ jobDir: input.jobDir, key: IMPLEMENTER_SCRATCH_KEY, owner: owner() });
  await recordScratchSession(input.jobDir, IMPLEMENTER_SCRATCH_KEY, owner(), 'session-9');
  await attempt.end();
  // A new runner reads the references from disk.
  assert.equal(await ownedImplementerSession(input.jobDir, run), 'session-9');
  assert.equal(await ownedImplementerSession(input.jobDir, { ...run, created_at: '2026-12-14T12:00:00.000Z' }), undefined, 'another run');
  await pickUpAgentScratch(input.jobDir, { ...run, engine: 'workflow' });
  assert.equal(await ownedImplementerSession(input.jobDir, run), 'session-9', 'the pickup keeps the run\'s own');
  await rm(join(input.jobDir, AGENT_SCRATCH_DIR, IMPLEMENTER_SCRATCH_KEY), { recursive: true });
  assert.equal(await ownedImplementerSession(input.jobDir, run), undefined, 'its folder gone: fresh');
  // A Restart's pickup drops the earlier run's references.
  await pickUpAgentScratch(input.jobDir, { ...run, created_at: '2026-12-14T12:00:00.000Z', engine: 'workflow' });
  assert.deepEqual((await readScratchReferences(input.jobDir)).sessions, {});
});

test('agent scratch: the final release deletes the folder and its reference; reconcile drops other runs\' references and unreferenced folders; a linked scratch folder is refused', async () => {
  const { input } = await fixture();
  const jobDir = input.jobDir;
  // An earlier run's session, then the current run's: the current run's attempt drops the earlier reference.
  const gone = await prepareAgentScratch({ jobDir, key: 'gate-a', owner: { ...owner('2026-12-01T00:00:00.000Z'), vendor: 'codex', step_id: 'a' } });
  await gone.end();
  const kept = await prepareAgentScratch({ jobDir, key: 'review-a', owner: { ...owner(), step_id: 'a' } });
  await kept.end();
  assert.deepEqual(Object.keys((await readScratchReferences(jobDir)).sessions), ['review-a']);
  await mkdir(join(jobDir, AGENT_SCRATCH_DIR, 'orphan'));
  await reconcileAgentScratch(jobDir, { workspace: 'app', ticket: 'T-1', created_at: owner().created_at });
  const references = await readScratchReferences(jobDir);
  assert.ok(Object.hasOwn(references.sessions, 'review-a'));
  assert.ok(!Object.hasOwn(references.sessions, 'gate-a'));
  await assert.rejects(lstat(join(jobDir, AGENT_SCRATCH_DIR, 'gate-a')));
  await assert.rejects(lstat(join(jobDir, AGENT_SCRATCH_DIR, 'orphan')));
  await releaseAgentScratch(jobDir, 'review-a');
  await assert.rejects(lstat(join(jobDir, AGENT_SCRATCH_DIR, 'review-a')));
  assert.deepEqual((await readScratchReferences(jobDir)).sessions, {});
  // A session whose live attempt holds its lease keeps its folder through a release, until that attempt's end deletes it.
  const live = await prepareAgentScratch({ jobDir, key: 'review-b', owner: { ...owner(), step_id: 'b' } });
  await releaseAgentScratch(jobDir, 'review-b');
  assert.ok((await lstat(live.dir)).isDirectory());
  await live.end();
  await assert.rejects(lstat(live.dir));
  // The run scratch reached through a link.
  const linked = await fixture();
  await rm(join(linked.input.jobDir, AGENT_SCRATCH_DIR), { recursive: true });
  await mkdir(join(linked.root, 'other'));
  await symlink(join(linked.root, 'other'), join(linked.input.jobDir, AGENT_SCRATCH_DIR));
  await assert.rejects(prepareAgentScratch({ jobDir: linked.input.jobDir, key: 'review-a', owner: owner() }), refused('scratch_unsafe'));
});

// Runs a shell script in bubblewrap with the system read-only and the policy's mounts.
function inBwrap(mounts: string[], script: string): { status: number | null; out: string } {
  const run = spawnSync('bwrap', ['--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', ...mounts, '/bin/sh', '-c', script], { encoding: 'utf8', timeout: 30_000 });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

test('real bwrap: hidden descendants stay hidden, the grant writes one file and not its sibling, a read-only role writes nothing, a rotated credential is seen fresh and host bytes stay', { skip: bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  const { input } = await fixture();
  await mkdir(join(input.worktree, '.git'));
  const writing = await protectedPaths(input);
  const granted = writing.grants[0]!;
  assert.notEqual(inBwrap(protectedMounts(writing), `touch '${join(input.worktree, '.git', 'config')}'`).status, 0, '.git stays read-only');
  const sibling = join(input.worktree, 'factory', 'workflows', 'b.yaml');
  const secret = join(input.configDir, 'auth.env');
  const credential = join(input.home, '.claude', '.credentials.json');
  const before = await readFile(credential);
  const hiddenRun = inBwrap(protectedMounts(writing), `test ! -e '${secret}' && test ! -e '${credential}' && test ! -e '${join(input.jobDir, 'workflow.snapshot.json')}' && echo hidden`);
  assert.match(hiddenRun.out, /hidden/);
  assert.equal(inBwrap(protectedMounts(writing), `echo more >> '${granted}'`).status, 0);
  assert.notEqual(inBwrap(protectedMounts(writing), `echo more >> '${sibling}'`).status, 0);
  assert.equal(inBwrap(protectedMounts(writing), `echo more >> '${join(input.worktree, 'src', 'x.ts')}'`).status, 0);
  assert.equal(await readFile(sibling, 'utf8'), 'b\n');
  const reading = await protectedPaths({ ...input, role: 'review' });
  assert.notEqual(inBwrap(protectedMounts(reading), `touch '${join(input.worktree, 'new.ts')}'`).status, 0);
  // The credential bound read-only into the scratch: a write fails, a rotation on the host is seen by
  // the next spawn, and the host's bytes are the host's.
  const target = join(input.scratch, 'config', '.credentials.json');
  await mkdir(join(input.scratch, 'config'), { recursive: true });
  const bound = (): string[] => [...protectedMounts(writing), '--ro-bind', credential, target];
  assert.notEqual(inBwrap(bound(), `echo x > '${target}'`).status, 0);
  assert.deepEqual(await readFile(credential), before);
  await writeFile(`${credential}.new`, '{"token":"rotated"}');
  await chmod(`${credential}.new`, 0o600);
  await rename(`${credential}.new`, credential);
  assert.match(inBwrap(bound(), `cat '${target}'`).out, /rotated/);
});

test('real bwrap: a granted file is replaced by a rename, again in the next launch; its siblings and subfolders stay read-only, and so does a file an earlier launch created there; no grant, a reading role and a missing file open nothing', { skip: bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  const { input } = await fixture();
  const workflows = join(input.worktree, 'factory', 'workflows');
  const [granted, sibling, created] = [join(workflows, 'a.yaml'), join(workflows, 'b.yaml'), join(workflows, 'new.yaml')];
  await mkdir(join(workflows, 'sub'));
  await writeFile(join(workflows, 'sub', 'c.yaml'), 'c\n');
  // Each launch builds its policy and mounts anew, as a step does.
  const launch = async (script: string, over: Partial<ProtectedPathInput> = {}): Promise<{ status: number | null; out: string }> => inBwrap(protectedMounts(await protectedPaths({ ...input, ...over })), script);
  const replace = (text: string): string => `echo ${text} > '${granted}.tmp' && mv -f '${granted}.tmp' '${granted}'`;
  // One launch: the rename, a new file, then each forbidden change, which prints its name if it passes.
  const forbidden = {
    write: `echo x >> '${sibling}'`, rename: `echo x > '${workflows}/t' && mv -f '${workflows}/t' '${sibling}'`, remove: `rm -f '${sibling}'`,
    subfolder: `echo x >> '${join(workflows, 'sub', 'c.yaml')}'`, subfolderNew: `touch '${join(workflows, 'sub', 'new.yaml')}'`, subfolderMoved: `mv '${join(workflows, 'sub')}' '${workflows}/moved'`,
  };
  const first = await launch(`${replace('one')} && echo new > '${created}' && echo replaced; ${Object.entries(forbidden).map(([name, script]) => `(${script}) 2>/dev/null && echo passed-${name}`).join('; ')}; rm -f '${workflows}/t'`);
  assert.match(first.out, /replaced/);
  assert.doesNotMatch(first.out, /passed-/);
  assert.equal(await readFile(granted, 'utf8'), 'one\n');
  assert.equal(await readFile(sibling, 'utf8'), 'b\n');
  assert.equal(await readFile(join(workflows, 'sub', 'c.yaml'), 'utf8'), 'c\n');
  await assert.rejects(lstat(join(workflows, 'sub', 'new.yaml')));
  // The next launch: the replaced file is granted again, the file created before is read-only.
  assert.equal((await launch(replace('two'))).status, 0);
  assert.equal(await readFile(granted, 'utf8'), 'two\n');
  assert.notEqual((await launch(`echo x >> '${created}'`)).status, 0);
  assert.notEqual((await launch(`rm -f '${created}'`)).status, 0);
  assert.equal(await readFile(created, 'utf8'), 'new\n');
  const closed: Array<[string, Partial<ProtectedPathInput>]> = [
    ['no grant', { grant: undefined }], ['a reading role', { role: 'review' }], ['a missing file', { grant: { task_sha256: SHA, paths: ['factory/workflows/missing.yaml'] } }],
  ];
  for (const [name, over] of closed) {
    const run = await launch(`echo started; touch '${join(workflows, 'missing.yaml')}'`, over);
    assert.match(run.out, /started/, name);
    assert.notEqual(run.status, 0, name);
    await assert.rejects(lstat(join(workflows, 'missing.yaml')), name);
  }
});

// ---------- Pinned skills (ADR 0006, Part 4B) ----------

// The fixture with a pin-bearing launch's part: the user's installed skills (one reached through a
// link), discovery folders in the worktree and the scratch, a private copy of one skill and its policy.
async function pinnedFixture(): Promise<Fixture & { policy: PinnedPolicy; copies: string; installed: string; linked: string }> {
  const fixed = await fixture();
  const { root, input } = fixed;
  const installed = join(input.home, '.agents', 'skills');
  await mkdir(join(installed, 'secret-skill'), { recursive: true });
  await writeFile(join(installed, 'secret-skill', 'SKILL.md'), 'installed\n');
  const linked = join(root, 'elsewhere-skills');
  await mkdir(linked, { recursive: true });
  await writeFile(join(linked, 'SKILL.md'), 'linked\n');
  await mkdir(join(input.worktree, '.claude', 'skills', 'planted'), { recursive: true });
  await writeFile(join(input.worktree, '.claude', 'skills', 'planted', 'SKILL.md'), 'planted\n');
  await mkdir(join(input.worktree, '.agents'), { recursive: true });
  await symlink(linked, join(input.worktree, '.agents', 'skills'));
  await mkdir(join(input.scratch, 'config', 'skills', 'old'), { recursive: true });
  const copies = join(input.jobDir, 'skill-copies', 'attempt');
  await mkdir(join(copies, '1-tdd'), { recursive: true });
  await writeFile(join(copies, '1-tdd', 'SKILL.md'), '---\ndisable-model-invocation: true\n---\nRed.\n');
  const policy: PinnedPolicy = {
    hide: [installed, join(input.stateDir, 'skill-sources'), join(input.jobDir, 'skill-copies')],
    masks: [join(input.worktree, '.claude', 'skills'), linked, join(input.scratch, 'config', 'skills')],
    mounts: [{ source: copies, target: '/tmp/sf-pinned-skills' }],
  };
  return { ...fixed, input: { ...fixed.input, restore: [], skillPolicy: policy }, policy, copies, installed, linked };
}

test('protectedPaths with pins: the installed skills and the copies hidden with their aliases, the discovery folders masked read-only after the writable binds, only the copies restored, at their mount', async () => {
  const { input, copies, installed, linked } = await pinnedFixture();
  const policy = await protectedPaths(input);
  for (const hidden of [installed, join(input.jobDir, 'skill-copies'), input.stateDir]) {
    assert.ok(policy.hidden.includes(hidden), hidden);
  }
  assert.deepEqual(policy.restore, [{ source: copies, target: '/tmp/sf-pinned-skills' }]);
  assert.deepEqual(policy.masks, [join(input.worktree, '.claude', 'skills'), linked, join(input.scratch, 'config', 'skills')]);
  const mounts = protectedMounts(policy);
  const scratchBind = mounts.findIndex((arg, index) => arg === '--bind' && mounts[index + 1] === policy.scratch);
  const mask = mounts.indexOf(join(input.worktree, '.claude', 'skills'));
  const copiesMount = mounts.indexOf('/tmp/sf-pinned-skills');
  assert.ok(scratchBind >= 0 && scratchBind < mask && mask < copiesMount, 'the masks after the writable binds, the copies last');
  assert.deepEqual(mounts.slice(mask - 1, mask + 3), ['--tmpfs', join(input.worktree, '.claude', 'skills'), '--remount-ro', join(input.worktree, '.claude', 'skills')]);
  // Without pins the policy is as before: no masks.
  assert.equal((await protectedPaths({ ...input, skillPolicy: undefined })).masks, undefined);
});

test('real bwrap with pins: the copy reads at its mount and cannot be written or replaced; the installed skills are hidden; the discovery folders are empty and read-only', { skip: bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  const { input, installed, linked, copies } = await pinnedFixture();
  const mounts = protectedMounts(await protectedPaths(input));
  assert.match(inBwrap(mounts, 'cat /tmp/sf-pinned-skills/1-tdd/SKILL.md').out, /disable-model-invocation: true\n---\nRed\./);
  assert.notEqual(inBwrap(mounts, 'echo x >> /tmp/sf-pinned-skills/1-tdd/SKILL.md').status, 0, 'no write');
  assert.notEqual(inBwrap(mounts, 'touch /tmp/sf-pinned-skills/1-tdd/new').status, 0, 'no new file');
  assert.notEqual(inBwrap(mounts, 'mv /tmp/sf-pinned-skills /tmp/moved').status, 0, 'no replacement');
  assert.notEqual(inBwrap(mounts, 'rm -rf /tmp/sf-pinned-skills/1-tdd').status, 0, 'no removal');
  assert.match(inBwrap(mounts, `test ! -e '${join(installed, 'secret-skill')}' && test ! -e '${join(copies, '1-tdd', 'SKILL.md')}' && echo hidden`).out, /hidden/);
  const planted = join(input.worktree, '.claude', 'skills');
  assert.match(inBwrap(mounts, `test -z "$(ls -A '${planted}')" && test -z "$(ls -A '${join(input.worktree, '.agents', 'skills')}/')" && test -z "$(ls -A '${join(input.scratch, 'config', 'skills')}')" && echo empty`).out, /empty/);
  assert.notEqual(inBwrap(mounts, `mkdir '${join(planted, 'new')}'`).status, 0, 'a masked folder is read-only');
  assert.equal(await readFile(join(planted, 'planted', 'SKILL.md'), 'utf8'), 'planted\n', 'the host keeps its own');
  assert.equal(await readFile(join(linked, 'SKILL.md'), 'utf8'), 'linked\n');
});
