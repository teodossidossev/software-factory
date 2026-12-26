// Plan and apply a skill source pin update. Approval names the SHA-256 of the stored plan.json.
// The package under skill-source-plans/<ticket>/<hash>/ holds the plan and the repository diff.
// Publish the verified bundle before updating the registry so the new pin has content to read.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  canonicalPin, checkOwnedDir, checkRoot, exists, fail, LIMITS, loadSkillSourceRegistry, parseJson, pinSchema, privateDirs, readOwnedFile, SHA256_PATTERN, sha256, SkillSourceLimitError, type SkillSourcePin,
  type SkillSourceRoots, withRegistryLock, writeSkillSourceRegistry,
} from './skill-source-registry.js';
import { contentDigest, defaultRoots, limitedGit, materializeSkillSource, type Mirror, openMirror, readSkillFiles, verifyCommit, verifyOrigin } from './skill-source-store.js';
import { TICKET_PATTERN } from './task-file.js';
import { ID_PATTERN } from './workflow-schema.js';

const PLANS_DIR = 'skill-source-plans';
const PLAN_FILE = 'plan.json';
const PATCH_FILE = 'patch.diff';

// Fix the Git diff options so plan and apply can reproduce the same patch bytes.
export const PATCH_ARGS: readonly string[] = [
  'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/',
  '--diff-algorithm=myers', '--ignore-submodules=none', '--submodule=short',
];

export const planSchema = z.strictObject({
  schema_version: z.literal(1),
  ticket: z.string().regex(TICKET_PATTERN),
  registry_revision: z.int().positive(),
  old_pin: pinSchema,
  new_pin: pinSchema,
  patch_sha256: z.string().regex(SHA256_PATTERN),
});
export type SkillSourcePlan = z.output<typeof planSchema>;

export interface PlannedBump {
  plan_sha256: string;
  patch_path: string;
}

const patchBytes = (mirror: Mirror, from: string, to: string): Promise<Buffer> => limitedGit(mirror, [...PATCH_ARGS, from, to, '--'], 'patch', 'the diff failed');

function activePin(sources: readonly SkillSourcePin[], source: string): SkillSourcePin {
  return sources.find((pin) => pin.id === source) ?? fail('the source is not registered');
}

async function bumpMirror(roots: SkillSourceRoots, pin: SkillSourcePin, commit: string): Promise<Mirror> {
  const mirror = await openMirror(roots.configRoot, pin.id);
  await verifyOrigin(mirror, pin.origin);
  await verifyCommit(mirror, pin.commit);
  await verifyCommit(mirror, commit);
  return mirror;
}

// Planning can reuse an identical package and leaves the active pin in place.
export async function planSkillSourceBump(ticket: string, source: string, commit: string, roots: SkillSourceRoots = defaultRoots()): Promise<PlannedBump> {
  if (!TICKET_PATTERN.test(ticket) || !ID_PATTERN.test(source)) {
    fail('invalid ticket or source');
  }
  const registry = (await loadSkillSourceRegistry(roots.configRoot)) ?? fail('no registry');
  const oldPin = activePin(registry.sources, source);
  if (commit === oldPin.commit) {
    fail('the commit is the active one');
  }
  const mirror = await bumpMirror(roots, oldPin, commit);
  const newPin: SkillSourcePin = { ...oldPin, commit, content_sha256: contentDigest(await readSkillFiles(mirror, commit, oldPin.skills)) };
  const patch = await patchBytes(mirror, oldPin.commit, commit);
  const plan: SkillSourcePlan = { schema_version: 1, ticket, registry_revision: registry.revision, old_pin: oldPin, new_pin: newPin, patch_sha256: sha256(patch) };
  const planBytes = Buffer.from(`${JSON.stringify(planSchema.parse(plan), null, 2)}\n`);
  const planSha = sha256(planBytes);
  const ticketDir = await privateDirs(resolve(roots.stateRoot), PLANS_DIR, ticket);
  const target = join(ticketDir, planSha);
  if (!(await exists(target))) {
    const temp = join(ticketDir, `.${planSha}.${randomUUID()}.tmp`);
    try {
      await mkdir(temp, { mode: 0o700 });
      await chmod(temp, 0o700);
      await writePrivate(join(temp, PLAN_FILE), planBytes);
      await writePrivate(join(temp, PATCH_FILE), patch);
      await rename(temp, target).catch((error: NodeJS.ErrnoException) => (['EEXIST', 'ENOTEMPTY'].includes(error.code ?? '') ? undefined : Promise.reject(error)));
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  const stored = await readPackage(target);
  if (!stored.plan.equals(planBytes) || !stored.patch.equals(patch)) {
    fail('a different package has this hash');
  }
  return { plan_sha256: planSha, patch_path: join(target, PATCH_FILE) };
}

async function writePrivate(path: string, bytes: Buffer): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readPackage(dir: string): Promise<{ plan: Buffer; patch: Buffer }> {
  await checkOwnedDir(dir, 0o700);
  if (JSON.stringify((await readdir(dir)).sort()) !== JSON.stringify([PATCH_FILE, PLAN_FILE])) {
    fail('the package holds other files');
  }
  return { plan: await readOwnedFile(join(dir, PLAN_FILE), 0o600), patch: await readOwnedFile(join(dir, PATCH_FILE), 0o600) };
}

// Approval applies only to the registry revision and active pin captured in the plan.
export async function applySkillSourceBump(ticket: string, planSha: string, roots: SkillSourceRoots = defaultRoots()): Promise<number> {
  if (!TICKET_PATTERN.test(ticket) || !SHA256_PATTERN.test(planSha)) {
    fail('invalid ticket or plan hash');
  }
  const stateRoot = resolve(roots.stateRoot);
  const ticketDir = join(stateRoot, PLANS_DIR, ticket);
  await checkRoot(stateRoot);
  for (const dir of [join(stateRoot, PLANS_DIR), ticketDir]) {
    await checkOwnedDir(dir, 0o700);
  }
  const stored = await readPackage(join(ticketDir, planSha));
  if (sha256(stored.plan) !== planSha) {
    fail('the plan\'s hash differs');
  }
  if (stored.patch.length > LIMITS.patch) {
    throw new SkillSourceLimitError('patch');
  }
  const plan = parseJson(stored.plan, planSchema);
  if (plan.ticket !== ticket || sha256(stored.patch) !== plan.patch_sha256) {
    fail('the package does not match');
  }
  const { old_pin: oldPin, new_pin: newPin } = plan;
  const sameSkills = canonicalPin({ ...oldPin, commit: '', content_sha256: '' }) === canonicalPin({ ...newPin, commit: '', content_sha256: '' });
  if (newPin.commit === oldPin.commit || !sameSkills) {
    fail('the pins differ in more than their commit');
  }
  return withRegistryLock(roots.configRoot, async () => {
    const registry = (await loadSkillSourceRegistry(roots.configRoot)) ?? fail('no registry');
    if (registry.revision !== plan.registry_revision || canonicalPin(activePin(registry.sources, oldPin.id)) !== canonicalPin(oldPin)) {
      fail('the registry changed since the plan');
    }
    const mirror = await bumpMirror(roots, oldPin, newPin.commit);
    if (!(await patchBytes(mirror, oldPin.commit, newPin.commit)).equals(stored.patch)) {
      fail('the patch differs');
    }
    const files = await readSkillFiles(mirror, newPin.commit, newPin.skills);
    if (contentDigest(files) !== newPin.content_sha256) {
      fail('the candidate\'s digest differs');
    }
    await materializeSkillSource(newPin, roots, files);
    const revision = registry.revision + 1;
    await writeSkillSourceRegistry(roots.configRoot, { ...registry, revision, sources: registry.sources.map((pin) => (pin.id === oldPin.id ? newPin : pin)) });
    return revision;
  });
}
