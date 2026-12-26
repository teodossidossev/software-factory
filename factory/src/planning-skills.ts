// Select planning skills from workflow YAML (ADR 0006, Part 4B).
// Read them from the installation because the snapshot covers job skills.
import { constants } from 'node:fs';
import { cp, lstat, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { planSkills, planWarning, skillBlocksOf, skillMembers, type SkillNames, skillsSource } from './skills.js';
import { type BuiltWorkflow, buildWorkflow, formatDiagnostic, loadWorkflow, WorkflowError, workflowOverlayPath } from './workflow.js';
import { PLANNER_SESSION_STAGE } from './workflow-schema.js';
import { readTemplate, settingsLabel, SHARED_FILE } from './workflow-source.js';

const CLASSIC = 'classic';

// A null file means the list came from the template.
export interface SkillList {
  names: string[];
  file: string | null;
  field: string;
}

// Return undefined if neither settings nor the template sets a list. An empty list adds no skills.
export function skillListOf({ workflow, setIn, template }: Pick<BuiltWorkflow, 'workflow' | 'setIn' | 'template'>, stageId: string, provider?: 'claude' | 'codex'): SkillList | undefined {
  const index = workflow.planning?.stages.findIndex((stage) => stage.id === stageId) ?? -1;
  const stage = workflow.planning?.stages[index];
  const names = provider === undefined ? stage?.skills : stage?.[provider]?.skills;
  const place = [...(provider === undefined ? [] : [provider]), 'skills'];
  const file = names === undefined ? undefined : setIn(['planning', 'stages', index, ...place]);
  return names === undefined || file === undefined ? undefined : { names, file: file === template ? null : file, field: ['planning', stageId, ...place].join('.') };
}

// Report missing skills from settings lists only. The run supplies its own skill,
// so skip that name without changing the others' positions in diagnostics.
export async function missingSkill(lists: ReadonlyArray<SkillList | undefined>, env: NodeJS.ProcessEnv = process.env, own?: string): Promise<string | undefined> {
  const set = lists.filter((list) => list !== undefined && list.file !== null && list.names.length > 0) as SkillList[];
  const installed = set.length === 0 ? undefined : await skillMembers(env);
  for (const list of installed === undefined ? [] : set) {
    const index = list.names.findIndex((name) => name !== own && !installed!.has(name));
    if (index >= 0) {
      return `${list.file}: ${list.field}: Skill ${index + 1} ("${list.names[index]}") is not installed (sf skills lists the installed ones). Install it, or take it out of the list.`;
    }
  }
  return undefined;
}

// Find missing template skills so the caller can omit them and continue.
async function passedOver(list: SkillList, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  if (list.file !== null || list.names.length === 0) {
    return [];
  }
  const installed = await skillMembers(env);
  return list.names.filter((name) => !installed.has(name));
}

export interface SkillBlocks {
  text: string;
  names: SkillNames;
}

// Record both keys, even when the skill lists are empty.
const recorded = ({ text, names }: SkillBlocks): SkillBlocks => ({ text, names: { skills: [], skills_omitted: [], ...names } });

async function listedBlocks(list: SkillList): Promise<SkillBlocks> {
  const over = await passedOver(list);
  const { text, names } = recorded(await skillBlocksOf(skillsSource().dir, list.names.filter((name) => !over.includes(name))));
  return { text, names: { ...names, skills_omitted: list.names.filter((name) => !names.skills!.includes(name)) } };
}

export async function listSkills(list: SkillList): Promise<SkillBlocks | { error: string }> {
  const error = await missingSkill([list]);
  return error !== undefined ? { error } : listedBlocks(list);
}

// Pass the primary checker first. If any checker has a list, record empty arrays for
// a secondary checker without one. Validate all lists before starting any checker.
export async function checkSkills(lists: ReadonlyArray<SkillList | undefined>): Promise<SkillBlocks[] | { error: string }> {
  const error = await missingSkill(lists);
  if (error !== undefined) {
    return { error };
  }
  const none: SkillBlocks = { text: '', names: {} };
  const listed = lists.some((list) => list !== undefined);
  return Promise.all(lists.map(async (list, index) => (list !== undefined ? listedBlocks(list) : index > 0 && listed ? recorded(none) : none)));
}

export interface PlannerSkills {
  names: string[];
  list: SkillList | undefined;
}

// Validate the workspace workflow and planner's skill list before modifying the copy.
export async function plannerSkills(workspace: string, own: string, deps: { env: NodeJS.ProcessEnv; configDir: string }): Promise<PlannerSkills> {
  const list = skillListOf(await loadWorkflow(workspace, deps.configDir), PLANNER_SESSION_STAGE);
  const missing = await missingSkill([list], deps.env, own);
  if (missing !== undefined) {
    throw new Error(missing);
  }
  return { names: (list?.names ?? []).filter((name) => name !== own), list };
}

// Removing a destination symlink leaves its target intact. Enable links to copy source targets.
export async function copyAfresh(source: string, dest: string, links = false): Promise<void> {
  await rm(dest, { recursive: true, force: true });
  await cp(source, dest, { recursive: true, ...(links ? { dereference: true } : {}) });
}

// Remove copies of missing template skills so the planner cannot load stale versions.
export async function installPlannerSkills({ names, list }: PlannerSkills, skills: string, env: NodeJS.ProcessEnv): Promise<{ installed: string[]; lacking: string[] }> {
  const over = list === undefined ? [] : await passedOver(list, env);
  const [installed, missing] = [names.filter((skill) => !over.includes(skill)), names.filter((skill) => over.includes(skill))];
  for (const skill of installed) {
    await copyAfresh(join(skillsSource(env).dir, skill), join(skills, skill), true);
  }
  for (const skill of missing) {
    await rm(join(skills, skill), { recursive: true, force: true });
  }
  return { installed, lacking: missing.map((skill) => `warning: the planner's skill ${skill} is not installed; the copy goes without it (sf skills shows what is installed).`) };
}

const sharedPlannerList = async (configRoot: string): Promise<SkillList | undefined> => skillListOf(await loadWorkflow(undefined, configRoot), PLANNER_SESSION_STAGE);

async function classicPlannerList(): Promise<SkillList | undefined> {
  const text = await readTemplate(CLASSIC);
  return text === undefined ? undefined : skillListOf(buildWorkflow(CLASSIC, text), PLANNER_SESSION_STAGE);
}

// Show the template list if shared settings fail. SF_PLAN_SKILL is a file, outside this list.
export const shownChatGptList = (configRoot: string): Promise<SkillList | undefined> => sharedPlannerList(configRoot).catch(classicPlannerList);

export interface PlannerMethod {
  planSkill: string | undefined;
  planMissing?: string[];
}

// Open without blocking so a pipe cannot stall the server while waiting for a writer.
async function skillBody(file: string): Promise<string | undefined> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  try {
    return (await handle?.stat())?.isFile() === true ? (await handle!.readFile('utf8')).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim() : undefined;
  } catch { // A stat or read failure leaves the skill without a body.
    return undefined;
  } finally {
    await handle?.close();
  }
}

async function listedMethod(list: SkillList): Promise<PlannerMethod & { planMissing: string[] }> {
  const over = await passedOver(list);
  const files = list.names.map((name) => join(skillsSource().dir, name, 'SKILL.md'));
  const read = await Promise.all(files.map((file, index) => (over.includes(list.names[index]!) ? undefined : skillBody(file))));
  const bodies = read.filter((body) => body !== undefined);
  return { planSkill: bodies.length > 0 ? bodies.join('\n\n') : undefined, planMissing: files.filter((_, index) => read[index] === undefined) };
}

// Escape control characters so a path or a settings key cannot forge a log line.
const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (char) => {
  const escaped = JSON.stringify(char).slice(1, -1);
  return escaped !== char ? escaped : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
});

// ChatGPT has no workspace. Use the list set by shared settings, then SF_PLAN_SKILL, then
// the template list. An empty SF_PLAN_SKILL selects no skills. If shared settings fail,
// warn and use classic.yaml only when SF_PLAN_SKILL is unset.
export async function plannerMethod(configRoot: string): Promise<PlannerMethod & { warnings: string[] }> {
  let list: SkillList | undefined;
  const warnings: string[] = [];
  try {
    list = await sharedPlannerList(configRoot);
  } catch (error) {
    const first = error instanceof WorkflowError ? error.diagnostics[0] : undefined;
    const problem = first !== undefined ? formatDiagnostic(first) : `${settingsLabel(SHARED_FILE)}: ${error instanceof Error ? error.message : String(error)}`;
    warnings.push(oneLine(`warning: ${problem}; ChatGPT plans as without a list in the shared settings`));
  }
  const otherwise = async (): Promise<PlannerMethod & { planMissing: string[] }> => {
    if (process.env.SF_PLAN_SKILL !== undefined) {
      return planSkills();
    }
    const template = warnings.length > 0 ? await classicPlannerList() : list;
    return template === undefined ? { planSkill: undefined, planMissing: [] } : listedMethod(template);
  };
  const method = await (list !== undefined && list.file !== null ? listedMethod(list) : otherwise()).catch((error: unknown) => {
    // Log the shared settings warning here because a rejection cannot return it.
    warnings.forEach((line) => console.error(line));
    throw error;
  });
  const warning = planWarning(method);
  return { ...method, warnings: [...warnings, ...(warning === undefined ? [] : [oneLine(warning)])] };
}

// The initial read can refuse startup. Later failures keep the last good method.
// Serialize requests so a change to shared settings is loaded only once per file stamp.
export async function servedMethod(given: PlannerMethod, configRoot?: string): Promise<() => Promise<PlannerMethod>> {
  if (configRoot === undefined) {
    return async () => given;
  }
  const shared = workflowOverlayPath(configRoot, SHARED_FILE);
  // Stamp the shared file itself because links are refused.
  const stampOf = (): Promise<string | undefined> => lstat(shared).then(({ ino, size, mtimeMs, ctimeMs }) => [ino, size, mtimeMs, ctimeMs].join(':'), () => undefined);
  const changed = `${settingsLabel(SHARED_FILE)} changed`;
  // Stamp before reading so the next request can detect a change during the read.
  let read = await stampOf();
  const { warnings: first, ...started } = await plannerMethod(configRoot);
  first.forEach((line) => console.error(line));
  let method: PlannerMethod = started;
  const readAgain = async (): Promise<void> => {
    const now = await stampOf();
    if (now === read) {
      return;
    }
    read = now;
    try {
      const { warnings, ...next } = await plannerMethod(configRoot);
      method = next;
      (warnings.length > 0 ? warnings : [`mcp: the planning method was read again (${changed})`]).forEach((line) => console.error(line));
    } catch (error) {
      console.error(oneLine(`warning: the planning method could not be read again (${changed}): ${error instanceof Error ? error.message : String(error)}; the one read before stays`));
    }
  };
  let reading: Promise<void> = Promise.resolve();
  return async () => {
    reading = reading.then(readAgain);
    await reading;
    return method;
  };
}
