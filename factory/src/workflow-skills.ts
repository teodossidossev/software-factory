// The skills a workflow's steps select (ADR 0006, Part 4B): each agent step's ordered list of
// registered skill IDs (src/workflow-schema.ts's skills; a template, an overlay and a Task each
// replace or clear a step's list), pinned at a workflow claim and given to the step's agent at
// each launch (src/execution/workflow-skill-launch.ts). When a step of the workflow has a list of its
// own (hasSkillList), an empty one included, a step whose selection is absent or empty gets none. When
// no step has one, the claim is pinless and the job uses the skills the user chose for each role
// (src/skills.ts), as its skills event recorded them.
//
// Registry view (skillRegistryView): skill-sources.json read once per claim through
// src/skill-source-registry.ts's loadSkillSourceRegistry (its own validation: an owned regular file
// of mode 0600, the schema, IDs unique), only when a layer names a skill, and used for both the
// membership check (loadWorkflow's members) and the pins, so a bump that lands meanwhile changes
// neither. A registry that cannot be read refuses with a diagnostic of its own, never its bytes.
//
// Pins (resolveWorkflowSkillPins): the snapshot's optional skill_pins, by source ID, each the
// registry's commit, content_sha256 and whole skills map, for the sources that serve at least one
// selected skill ({} for none, and then nothing is read). A claim checks each pinned bundle offline
// (src/skill-source-store.ts's verifyBundle, no Git) and the front matter of each selected SKILL.md
// when it has one (a YAML mapping, no duplicate key). A claim without pins (a classic one, or a
// workflow one without a list at any step) reads neither the registry nor a bundle.
//
// Launch (materializeWorkflowStepSkills): a step's selected skills copied, in their order, from
// their verified bundles (an absent bundle rebuilt from the mirror's exact local Git objects by
// materializeSkillSource) into a private attempt folder, each SKILL.md with
// `disable-model-invocation: true` in its front matter (added when it has none), its body and support
// files as they are. A missing or corrupt pinned content is a SkillUnavailableError.
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Document, isMap, parseDocument } from 'yaml';
import { z } from 'zod';
import { configDir } from './registry.js';
import { loadSkillSourceRegistry, pinSchema, type SkillSourceRegistry, type SkillSourceRoots } from './skill-source-registry.js';
import { materializeSkillSource, verifyBundle } from './skill-source-store.js';
import { type Diagnostic, type SkillMembers, WorkflowError } from './workflow.js';
import { type Group, ID_PATTERN, isGroup, type Template } from './workflow-schema.js';
import { readVerifiedSnapshot, type SkillClaim } from './workflow-snapshot.js';

// The registry's file in diagnostics.
export const REGISTRY_LABEL = 'skill-sources.json';
// The front matter key that keeps a provider from invoking a skill on its own.
export const DISABLE_KEY = 'disable-model-invocation';

// One pin of a snapshot: the registry's commit, content digest and skills map of its source.
export const skillPinSchema = pinSchema.pick({ commit: true, content_sha256: true, skills: true });
export const skillPinsSchema = z.record(z.string().regex(ID_PATTERN), skillPinSchema);
export type SkillPins = z.output<typeof skillPinsSchema>;

// A selected skill a launch could not get: its pinned content is missing or corrupt.
export class SkillUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillUnavailableError';
  }
}

// Every step's nonempty selection, by step ID, in flow order.
export function selectedSkills(workflow: Pick<Template, 'flow'>): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const visit = (group: Group): void => {
    for (const child of group.children) {
      if (isGroup(child)) {
        visit(child);
      } else if ((child.skills ?? []).length > 0 && !found.has(child.id)) {
        found.set(child.id, [...child.skills!]);
      }
    }
  };
  visit(workflow.flow);
  return found;
}

// Whether a step of the workflow has a skills list of its own: an empty one and a disabled step's count.
export function hasSkillList(workflow: Pick<Template, 'flow'>): boolean {
  const listed = (group: Group): boolean => group.children.some((child) => (isGroup(child) ? listed(child) : child.skills !== undefined));
  return listed(workflow.flow);
}

// The registry read once (the file's header): registry() its value (undefined without a file),
// members() its skill IDs; both from the same read.
export interface SkillRegistryView {
  registry(): Promise<SkillSourceRegistry | undefined>;
  members: SkillMembers;
}

// A registry that cannot be read, as one diagnostic without its bytes or the reason's details.
const registryError = (): WorkflowError => new WorkflowError([{ file: REGISTRY_LABEL, path: '(root)', message: 'The skill source registry is unreadable or invalid.' }]);

// The registry of the settings folder, read at most once, on the first call of either function.
export function skillRegistryView(configRoot: string = configDir()): SkillRegistryView {
  let read: Promise<SkillSourceRegistry | undefined> | undefined;
  const registry = (): Promise<SkillSourceRegistry | undefined> => (read ??= loadSkillSourceRegistry(configRoot).catch(() => Promise.reject(registryError())));
  return {
    registry,
    members: async () => new Set((await registry())?.sources.flatMap((source) => Object.keys(source.skills)) ?? []),
  };
}

// A workflow claim's skills (workflow-snapshot.ts's SkillClaim): one registry view for the
// membership check and the pins (asked for only when a step has a list), the bundles under stateRoot.
export function skillClaim(stateRoot: string, configRoot: string = configDir()): SkillClaim {
  const view = skillRegistryView(configRoot);
  return { members: view.members, pins: (workflow) => resolveWorkflowSkillPins(workflow, view, stateRoot) };
}

// Where a pin's sealed bundle is (src/skill-source-store.ts's layout).
export const bundlePath = (stateRoot: string, id: string, pin: { commit: string; content_sha256: string }): string => join(resolve(stateRoot), 'skill-sources', id, pin.commit, pin.content_sha256);

// The pins of a workflow's selection (the file's header); a WorkflowError at the registry's source
// (by its one-based place) when a selected skill is not registered, a bundle is not materialized or
// does not verify, or a selected SKILL.md's front matter is not a mapping.
export async function resolveWorkflowSkillPins(workflow: Pick<Template, 'flow'>, view: SkillRegistryView, stateRoot: string): Promise<SkillPins> {
  const selected = new Set([...selectedSkills(workflow).values()].flat());
  if (selected.size === 0) {
    return {};
  }
  const sources = (await view.registry())?.sources ?? [];
  const problems: Diagnostic[] = [];
  const pins: SkillPins = {};
  for (const skill of selected) {
    const index = sources.findIndex((source) => Object.hasOwn(source.skills, skill));
    if (index < 0) {
      problems.push({ file: REGISTRY_LABEL, path: 'sources', message: 'A selected skill is not registered.' });
      continue;
    }
    const { id, commit, content_sha256, skills } = sources[index]!;
    pins[id] ??= { commit, content_sha256, skills: { ...skills } };
  }
  for (const [id, pin] of Object.entries(pins)) {
    const at = `sources.${sources.findIndex((source) => source.id === id) + 1}`;
    const bundle = bundlePath(stateRoot, id, pin);
    try {
      await verifyBundle(bundle, { id, ...pin });
    } catch { // a missing or corrupt bundle: one diagnostic, without its path or the reason's details
      problems.push({ file: REGISTRY_LABEL, path: at, message: 'The pinned bundle is not materialized or does not verify.' });
      continue;
    }
    for (const skill of Object.keys(pin.skills).filter((name) => selected.has(name))) {
      try {
        disabledSkillText((await readFlat(join(bundle, skill, 'SKILL.md'))).toString('utf8')); // the launch's own transform
      } catch { // its front matter is refused as a whole
        problems.push({ file: REGISTRY_LABEL, path: `${at}.skills`, message: 'A selected skill\'s SKILL.md front matter is not a YAML mapping without duplicate keys.' });
      }
    }
  }
  if (problems.length > 0) {
    throw new WorkflowError(problems);
  }
  return pins;
}

// Why a snapshot's pins do not fit its workflow: a selected skill no pin or more than one pin
// holds, or a pin that serves no selection; undefined when they fit.
export function skillPinsProblem(workflow: Pick<Template, 'flow'>, pins: SkillPins): string | undefined {
  const selected = new Set([...selectedSkills(workflow).values()].flat());
  for (const skill of selected) {
    if (Object.values(pins).filter((pin) => Object.hasOwn(pin.skills, skill)).length !== 1) {
      return 'A selected skill does not resolve to exactly one pin.';
    }
  }
  return Object.values(pins).every((pin) => Object.keys(pin.skills).some((skill) => selected.has(skill))) ? undefined : 'A pin serves no selected skill.';
}

// The job's pins: its verified snapshot's skill_pins; undefined for a pinless job (a classic claim, a
// workflow claim without a list at any step, one claimed before pins) and for a snapshot that does not
// verify.
export async function jobSkillPins(jobDir: string): Promise<SkillPins | undefined> {
  return (await readVerifiedSnapshot(jobDir).catch(() => undefined))?.payload.skill_pins;
}

// Whether the job is pin-bearing (jobSkillPins): its legacy skills (recorded roles, role blocks,
// SF_REVIEW_SKILL, the last review's copy) are left out.
export const pinBearing = async (jobDir: string): Promise<boolean> => (await jobSkillPins(jobDir)) !== undefined;

// A SKILL.md's front matter as its resolved fields (undefined when the text does not open one): a
// mapping (or empty) without duplicate keys or custom tags, every alias resolved, closed by a ---
// line of its own, else an Error.
export function frontMatter(text: string): { fields: Record<string, unknown> | undefined; body: string } {
  // The closing --- stands on a line of its own (a line that only ends in --- is front matter).
  const match = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
  if (match === null) {
    // An opening --- line without its closing line is a front matter left open: refused, never read as body.
    if (/^---[ \t]*(?:\r?\n|$)/.test(text)) {
      throw new Error('unterminated front matter');
    }
    return { fields: undefined, body: text };
  }
  const doc = parseDocument(match[1] ?? '', { uniqueKeys: true, merge: false, version: '1.2', schema: 'core', strict: true });
  if (doc.errors.length > 0 || doc.warnings.length > 0 || (doc.contents !== null && !isMap(doc.contents))) {
    throw new Error('malformed front matter');
  }
  let fields: Record<string, unknown>;
  try {
    fields = (doc.toJS() ?? {}) as Record<string, unknown>;
  } catch { // an alias without its anchor parses cleanly and fails only here: refused as malformed
    throw new Error('malformed front matter');
  }
  return { fields, body: text.slice(match[0].length) };
}

// The text with DISABLE_KEY true in its front matter (one added when it has none; its other keys
// and values kept, written again as YAML), its body as it is.
export function disabledSkillText(text: string): string {
  const { fields, body } = frontMatter(text);
  return `---\n${new Document({ ...fields, [DISABLE_KEY]: true }).toString({ lineWidth: 0 })}---\n${body}`;
}

// A regular file's bytes, opened without following a link.
async function readFlat(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error('not a regular file');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// Copies a verified skill folder (real folders and regular files only) to dest, SKILL.md at its
// root with DISABLE_KEY set; files keep their executable bit, read-only to the owner.
async function copySkill(from: string, dest: string, root = true): Promise<void> {
  await mkdir(dest, { mode: 0o700 });
  for (const name of await readdir(from)) {
    const source = join(from, name);
    const info = await lstat(source);
    if (info.isDirectory()) {
      await copySkill(source, join(dest, name), false);
    } else if (info.isFile()) {
      const bytes = await readFlat(source);
      const text = root && name === 'SKILL.md' ? Buffer.from(disabledSkillText(bytes.toString('utf8')), 'utf8') : bytes;
      await writeFile(join(dest, name), text, { flag: 'wx', mode: (info.mode & 0o111) !== 0 ? 0o500 : 0o400 });
    } else {
      throw new SkillUnavailableError('A pinned skill holds something other than folders and regular files.');
    }
  }
}

// A step's selected skills (ids, in order) copied from their pins' bundles into dest (made, mode
// 0700; each skill at <n>-<id>, n from 1): the copies, in order. An absent bundle is materialized
// from the mirror's exact local Git objects; a missing pin, a bundle that cannot be made or verified,
// or a front matter that is not a mapping is a SkillUnavailableError.
export async function materializeWorkflowStepSkills(pins: SkillPins, ids: readonly string[], roots: SkillSourceRoots, dest: string): Promise<Array<{ id: string; dir: string }>> {
  await mkdir(dest, { mode: 0o700 });
  const ready = new Map<string, Record<string, string>>();
  const copies: Array<{ id: string; dir: string }> = [];
  for (const [index, skill] of ids.entries()) {
    const found = Object.entries(pins).find(([, pin]) => Object.hasOwn(pin.skills, skill));
    if (found === undefined) {
      throw new SkillUnavailableError('A selected skill has no pin.');
    }
    const [id, pin] = found;
    let directories = ready.get(id);
    if (directories === undefined) {
      try {
        // The store verifies a bundle that is there and publishes one that is missing from the mirror.
        directories = (await materializeSkillSource({ id, ...pin }, roots)).directories;
      } catch { // missing or corrupt content: the hold's own words, never the store's details
        throw new SkillUnavailableError('A pinned skill bundle is missing or corrupt.');
      }
      ready.set(id, directories);
    }
    const dir = join(dest, `${index + 1}-${skill}`);
    try {
      await copySkill(directories[skill]!, dir);
    } catch (error) {
      throw error instanceof SkillUnavailableError ? error : new SkillUnavailableError('A pinned skill could not be copied.');
    }
    copies.push({ id: skill, dir });
  }
  return copies;
}
