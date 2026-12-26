// Verify pinned bundles and copy the skills a step selects (ADR 0006, "Skills and pinned sources").
// Rebuild missing bundles only from the pinned commit in the local mirror.
// New claims select installed skills and write no pins.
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
import { readVerifiedSnapshot } from './workflow-snapshot.js';

export const REGISTRY_LABEL = 'skill-sources.json';
// Disable automatic skill invocation so the step controls which skills are used.
export const DISABLE_KEY = 'disable-model-invocation';

export const skillPinSchema = pinSchema.pick({ commit: true, content_sha256: true, skills: true });
export const skillPinsSchema = z.record(z.string().regex(ID_PATTERN), skillPinSchema);
export type SkillPins = z.output<typeof skillPinsSchema>;

export class SkillUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillUnavailableError';
  }
}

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

export interface SkillRegistryView {
  registry(): Promise<SkillSourceRegistry | undefined>;
  members: SkillMembers;
}

// Keep registry contents and underlying read errors out of diagnostics.
const registryError = (): WorkflowError => new WorkflowError([{ file: REGISTRY_LABEL, path: '(root)', message: 'The skill source registry is unreadable or invalid.' }]);

// Both functions share one lazy read. A missing registry has no members.
export function skillRegistryView(configRoot: string = configDir()): SkillRegistryView {
  let read: Promise<SkillSourceRegistry | undefined> | undefined;
  const registry = (): Promise<SkillSourceRegistry | undefined> => (read ??= loadSkillSourceRegistry(configRoot).catch(() => Promise.reject(registryError())));
  return {
    registry,
    members: async () => new Set((await registry())?.sources.flatMap((source) => Object.keys(source.skills)) ?? []),
  };
}

// Match the sealed bundle layout in skill-source-store.ts.
export const bundlePath = (stateRoot: string, id: string, pin: { commit: string; content_sha256: string }): string => join(resolve(stateRoot), 'skill-sources', id, pin.commit, pin.content_sha256);

// Verify bundles offline and cite registered sources by one-based index. An empty selection
// returns empty pins without reading the registry.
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
    } catch { // Report a missing or invalid bundle without its path or error details.
      problems.push({ file: REGISTRY_LABEL, path: at, message: 'The pinned bundle is not materialized or does not verify.' });
      continue;
    }
    for (const skill of Object.keys(pin.skills).filter((name) => selected.has(name))) {
      try {
        // Use the launch rewrite so a pin cannot pass with a header the launch would reject.
        disabledSkillText((await readFlat(join(bundle, skill, 'SKILL.md'))).toString('utf8'));
      } catch { // An unreadable or invalid SKILL.md gives a fixed front-matter diagnostic.
        problems.push({ file: REGISTRY_LABEL, path: `${at}.skills`, message: 'A selected skill\'s SKILL.md front matter is not a YAML mapping without duplicate keys.' });
      }
    }
  }
  if (problems.length > 0) {
    throw new WorkflowError(problems);
  }
  return pins;
}

export function skillPinsProblem(workflow: Pick<Template, 'flow'>, pins: SkillPins): string | undefined {
  const selected = new Set([...selectedSkills(workflow).values()].flat());
  for (const skill of selected) {
    if (Object.values(pins).filter((pin) => Object.hasOwn(pin.skills, skill)).length !== 1) {
      return 'A selected skill does not resolve to exactly one pin.';
    }
  }
  return Object.values(pins).every((pin) => Object.keys(pin.skills).some((skill) => selected.has(skill))) ? undefined : 'A pin serves no selected skill.';
}

// Never throws. Missing pins or a snapshot that cannot be verified return undefined.
export async function jobSkillPins(jobDir: string): Promise<SkillPins | undefined> {
  return (await readVerifiedSnapshot(jobDir).catch(() => undefined))?.payload.skill_pins;
}

// Even empty pins suppress settings and role-based skill fallbacks.
export const pinBearing = async (jobDir: string): Promise<boolean> => (await jobSkillPins(jobDir)) !== undefined;

// An opening --- requires a closing --- on its own line. Undefined fields mean no opening line.
// An empty header yields an empty mapping.
export function frontMatter(text: string): { fields: Record<string, unknown> | undefined; body: string } {
  const match = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
  if (match === null) {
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
  } catch { // Unresolved aliases can pass parsing but fail conversion. Reject the header.
    throw new Error('malformed front matter');
  }
  return { fields, body: text.slice(match[0].length) };
}

// Re-emit the front matter and preserve the body verbatim.
export function disabledSkillText(text: string): string {
  const { fields, body } = frontMatter(text);
  return `---\n${new Document({ ...fields, [DISABLE_KEY]: true }).toString({ lineWidth: 0 })}---\n${body}`;
}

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

// Rewrite only the root SKILL.md. Preserve whether each file is executable.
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

// dest must not exist. Each copy is named <n>-<id>, starting at 1 in selection order.
// Missing pins, invalid bundles or a failed copy raise SkillUnavailableError.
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
        directories = (await materializeSkillSource({ id, ...pin }, roots)).directories;
      } catch { // Missing or invalid bundles give a fixed error without store details.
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
