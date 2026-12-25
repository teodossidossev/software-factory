// The skills of the work before a job, where the workflow's YAML lists them (ADR 0006, Part 4B): each
// checker's of the plan check (planning.task_check.claude and .codex), the plan revision's
// (planning.plan_revision) and the planner's (planning.planner_session). A list's skills are read from
// the installed ones (skillsSource), because the factory's snapshot holds only the skills of the jobs.
// The list is a settings file's, else the template's; without one the agent has no skill. A skill that
// is not installed is an error in a settings file's list, and passed over in the template's.
// - A checker's and the revision's go into the prompt as <skill> blocks (checkSkills, listSkills); a
//   settings file's skill that is not installed when the run starts fails it before any session.
// - The planner's in a planning copy (sf planner setup) are the workspace's list, copied there
//   (plannerSkills, installPlannerSkills).
// - ChatGPT's (plannerMethod, servedMethod) are the list of the shared settings file, since its endpoint
//   knows no workspace, then SF_PLAN_SKILL, then the template's list; a broken file or a missing skill
//   there is a warning, never the end of it.
import { constants } from 'node:fs';
import { cp, lstat, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { planSkills, planWarning, skillBlocksOf, skillMembers, type SkillNames, skillsSource } from './skills.js';
import { type BuiltWorkflow, buildWorkflow, formatDiagnostic, loadWorkflow, WorkflowError, workflowOverlayPath } from './workflow.js';
import { PLANNER_SESSION_STAGE } from './workflow-schema.js';
import { readTemplate, settingsLabel, SHARED_FILE } from './workflow-source.js';

// The template of ChatGPT's planning where the shared settings file cannot name one.
const CLASSIC = 'classic';

// A list as a workflow gives it: its names (none: no skill), and for a message the settings file that
// set it (workflows/_shared.yaml; null: the template's list) and its field there
// (planning.task_check.claude.skills).
export interface SkillList {
  names: string[];
  file: string | null;
  field: string;
}

// The list of a planning stage of a loaded workflow, a checker's own when provider is given; undefined
// where neither a settings file nor the template sets one.
export function skillListOf({ workflow, setIn, template }: Pick<BuiltWorkflow, 'workflow' | 'setIn' | 'template'>, stageId: string, provider?: 'claude' | 'codex'): SkillList | undefined {
  const index = workflow.planning?.stages.findIndex((stage) => stage.id === stageId) ?? -1;
  const stage = workflow.planning?.stages[index];
  const names = provider === undefined ? stage?.skills : stage?.[provider]?.skills;
  const place = [...(provider === undefined ? [] : [provider]), 'skills'];
  const file = names === undefined ? undefined : setIn(['planning', 'stages', index, ...place]);
  return names === undefined || file === undefined ? undefined : { names, file: file === template ? null : file, field: ['planning', stageId, ...place].join('.') };
}

// The sentence on the first skill of the settings files' lists, in their order, that is not installed;
// undefined when all are. It names the skill, which the user has to install or take out of the list. The
// template's list is not at fault for one (passedOver). own: a skill the run has anyway, installed or
// not (it still counts in the places).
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

// The skills of the template's list that are not installed, which its agent goes without; none of a
// settings file's list, whose skills are checked before it is used or read as they are (missingSkill,
// ChatGPT's method).
async function passedOver(list: SkillList, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  if (list.file !== null || list.names.length === 0) {
    return [];
  }
  const installed = await skillMembers(env);
  return list.names.filter((name) => !installed.has(name));
}

// A session's <skill> blocks and what its record says of them (SkillNames).
export interface SkillBlocks {
  text: string;
  names: SkillNames;
}

// Blocks with both keys on the record, also when they are empty: where a list is in force.
const recorded = ({ text, names }: SkillBlocks): SkillBlocks => ({ text, names: { skills: [], skills_omitted: [], ...names } });

// A list's blocks, read now from the installed skills; a skill that is passed over is among those left out.
async function listedBlocks(list: SkillList): Promise<SkillBlocks> {
  const over = await passedOver(list);
  const { text, names } = recorded(await skillBlocksOf(skillsSource().dir, list.names.filter((name) => !over.includes(name))));
  return { text, names: { ...names, skills_omitted: list.names.filter((name) => !names.skills!.includes(name)) } };
}

// The blocks of one list (the plan revision's), or why its run cannot start (missingSkill).
export async function listSkills(list: SkillList): Promise<SkillBlocks | { error: string }> {
  const error = await missingSkill([list]);
  return error !== undefined ? { error } : listedBlocks(list);
}

// The blocks of the checkers of one plan check, the leading one first: each its list's, none without a
// list. The leading one's names are the record's; the other's, for the
// record's codex part, are given only when at least one of the two has a list. error: a skill of a
// settings file's list of any of them is not installed, and no session may start.
export async function checkSkills(lists: ReadonlyArray<SkillList | undefined>): Promise<SkillBlocks[] | { error: string }> {
  const error = await missingSkill(lists);
  if (error !== undefined) {
    return { error };
  }
  const none: SkillBlocks = { text: '', names: {} };
  const listed = lists.some((list) => list !== undefined);
  return Promise.all(lists.map(async (list, index) => (list !== undefined ? listedBlocks(list) : index > 0 && listed ? recorded(none) : none)));
}

// ------------------------------------------------------------------ the planner in a planning copy

// The planner's skills of a planning copy, own (the factory's skill there) left out: the workspace's
// list, and none without one (list undefined).
export interface PlannerSkills {
  names: string[];
  list: SkillList | undefined;
}

// Read before anything of the copy changes: throws when the workspace's settings files fail their
// checks (but for the installed skills of other lists and the revision's cap, which are not asked) and
// when a skill of a settings file's list is not installed.
export async function plannerSkills(workspace: string, own: string, deps: { env: NodeJS.ProcessEnv; configDir: string }): Promise<PlannerSkills> {
  const list = skillListOf(await loadWorkflow(workspace, deps.configDir), PLANNER_SESSION_STAGE);
  const missing = await missingSkill([list], deps.env, own);
  if (missing !== undefined) {
    throw new Error(missing);
  }
  return { names: (list?.names ?? []).filter((name) => name !== own), list };
}

// The folder source copied to dest, whatever was at dest removed first (rm removes a link there
// itself, never its target). links: followed, so that dest holds their files.
export async function copyAfresh(source: string, dest: string, links = false): Promise<void> {
  await rm(dest, { recursive: true, force: true });
  await cp(source, dest, { recursive: true, ...(links ? { dereference: true } : {}) });
}

// The planner's skills copied into the copy's skills folder from the installed ones. One of the
// template's list that is not installed is a warning, and the copy goes without it: one that an earlier
// setup put there is removed.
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

// ------------------------------------------------------------------ ChatGPT's planning method

// The planner's list of the shared settings file over its template, no workspace's: the file's own, else
// the template's; undefined without either. Throws when the file cannot be read or fails its checks.
const sharedPlannerList = async (configRoot: string): Promise<SkillList | undefined> => skillListOf(await loadWorkflow(undefined, configRoot), PLANNER_SESSION_STAGE);

// The planner's list of the classic template itself, for a shared file that cannot be used.
async function classicPlannerList(): Promise<SkillList | undefined> {
  const text = await readTemplate(CLASSIC);
  return text === undefined ? undefined : skillListOf(buildWorkflow(CLASSIC, text), PLANNER_SESSION_STAGE);
}

// ChatGPT's list for the Workflow page, where a shared file that cannot be read or fails its checks
// counts as none: ChatGPT takes it so too. SF_PLAN_SKILL, a file and no list, is not in it.
export const shownChatGptList = (configRoot: string): Promise<SkillList | undefined> => sharedPlannerList(configRoot).catch(classicPlannerList);

// The planning method (planSkills' fields: the skills' bodies joined, the files missing).
export interface PlannerMethod {
  planSkill: string | undefined;
  planMissing?: string[];
}

// A skill file's body without its front matter, as planSkills gives it, a link followed; undefined for one
// that cannot be read and for anything but a file. Opened without waiting: a pipe's open would wait for a
// writer, and with it the server's start or its next requests.
async function skillBody(file: string): Promise<string | undefined> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  try {
    return (await handle?.stat())?.isFile() === true ? (await handle!.readFile('utf8')).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim() : undefined;
  } catch { // a read that failed: no body
    return undefined;
  } finally {
    await handle?.close();
  }
}

// The method of a list's skills, each from the installed ones; a file that is missing or cannot be read,
// or whose skill is passed over, is left out and named in planMissing.
async function listedMethod(list: SkillList): Promise<PlannerMethod & { planMissing: string[] }> {
  const over = await passedOver(list);
  const files = list.names.map((name) => join(skillsSource().dir, name, 'SKILL.md'));
  const read = await Promise.all(files.map((file, index) => (over.includes(list.names[index]!) ? undefined : skillBody(file))));
  const bodies = read.filter((body) => body !== undefined);
  return { planSkill: bodies.length > 0 ? bodies.join('\n\n') : undefined, planMissing: files.filter((_, index) => read[index] === undefined) };
}

// A warning as one line: a line break or another control character in it, from a quoted key of the
// settings file or from a path, is written as its escape (\n, \u001b), so it cannot start a log line of
// its own.
const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (char) => {
  const escaped = JSON.stringify(char).slice(1, -1); // leaves U+007F and above as they are
  return escaped !== char ? escaped : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
});

// ChatGPT's planning method now, with its warnings, one line each (oneLine): the list of the shared settings file
// in configRoot, else SF_PLAN_SKILL (an empty one: none; planSkills), else the template's list. A shared
// file that cannot be read or fails its checks is a warning, and the template is then the classic one.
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
    // The caller gets no warnings with a failure: the shared file's own is logged here, not lost.
    warnings.forEach((line) => console.error(line));
    throw error;
  });
  const warning = planWarning(method);
  return { ...method, warnings: [...warnings, ...(warning === undefined ? [] : [oneLine(warning)])] };
}

// The planning method as a server serves it: a function that gives the current one, read again when
// the shared settings file in configRoot changed, appeared or went since the
// last reading; each later reading logs its warnings, or that the file changed. The first
// reading is made here, and one that fails (SF_PLAN_SKILL, where no list stands before it)
// stops the start; without configRoot the server serves the method given. A later reading that fails is
// logged, and the method before it stays. Two requests at once share one reading: both wait for it.
export async function servedMethod(given: PlannerMethod, configRoot?: string): Promise<() => Promise<PlannerMethod>> {
  if (configRoot === undefined) {
    return async () => given;
  }
  const shared = workflowOverlayPath(configRoot, SHARED_FILE);
  // What changes with the file: its identity, size and times (a link there itself, which is refused, never its target).
  const stampOf = (): Promise<string | undefined> => lstat(shared).then(({ ino, size, mtimeMs, ctimeMs }) => [ino, size, mtimeMs, ctimeMs].join(':'), () => undefined);
  const changed = `${settingsLabel(SHARED_FILE)} changed`;
  // Taken before each reading, so that a change during one is seen by the next request.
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
