// The skills of the work before a job, where the workflow's YAML lists them (ADR 0006, Part 4B): each
// checker's of the plan check (planning.task_check.claude and .codex), the plan revision's
// (planning.plan_revision) and the planner's (planning.planner_session). A list's skills are read from
// the installed ones (skillsSource), because the factory's snapshot holds only the skills of the roles
// and of the jobs. A place without a list keeps what it had: the check's and the planner's role
// (src/skill-roles.ts), the revision nothing.
// - A checker's and the revision's go into the prompt as <skill> blocks (checkSkills, listSkills); a
//   listed skill that is not installed when the run starts fails it before any session.
// - The planner's in a planning copy (sf planner setup) are the workspace's list, copied there
//   (plannerSkills, installPlannerSkills).
// - ChatGPT's (plannerMethod, servedMethod) are the list of the shared settings file, since its endpoint
//   knows no workspace; a broken file or a missing skill there is a warning, never the end of it.
import { constants } from 'node:fs';
import { cp, lstat, open, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readRoles, rolesFile } from './skill-roles.js';
import { planSkills, planWarning, roleSkillBlocks, skillBlocksOf, skillMembers, type SkillNames, skillsSnapshot, skillsSource } from './skills.js';
import { type BuiltWorkflow, formatDiagnostic, loadWorkflow, WorkflowError, workflowOverlayPath } from './workflow.js';
import { PLANNER_SESSION_STAGE } from './workflow-schema.js';
import { settingsLabel, SHARED_FILE } from './workflow-source.js';

// A list as a settings file gives it: its names (none: no skill), and for a message the file that set
// it (workflows/_shared.yaml) and its field there (planning.task_check.claude.skills).
export interface SkillList {
  names: string[];
  file: string;
  field: string;
}

// The list of a planning stage of a loaded workflow, a checker's own when provider is given; undefined
// where no file sets one.
export function skillListOf({ workflow, setIn }: Pick<BuiltWorkflow, 'workflow' | 'setIn'>, stageId: string, provider?: 'claude' | 'codex'): SkillList | undefined {
  const index = workflow.planning?.stages.findIndex((stage) => stage.id === stageId) ?? -1;
  const stage = workflow.planning?.stages[index];
  const names = provider === undefined ? stage?.skills : stage?.[provider]?.skills;
  const place = [...(provider === undefined ? [] : [provider]), 'skills'];
  const file = names === undefined ? undefined : setIn(['planning', 'stages', index, ...place]);
  return names === undefined || file === undefined ? undefined : { names, file, field: ['planning', stageId, ...place].join('.') };
}

// The sentence on the first skill of the lists, in their order, that is not installed; undefined when
// all are. It names the skill, which the user has to install or take out of the list. own: a skill the
// run has anyway, installed or not (it still counts in the places).
export async function missingSkill(lists: ReadonlyArray<SkillList | undefined>, env: NodeJS.ProcessEnv = process.env, own?: string): Promise<string | undefined> {
  if (!lists.some((list) => list !== undefined && list.names.length > 0)) {
    return undefined;
  }
  const installed = await skillMembers(env);
  for (const list of lists) {
    const index = list?.names.findIndex((name) => name !== own && !installed.has(name)) ?? -1;
    if (list !== undefined && index >= 0) {
      return `${list.file}: ${list.field}: Skill ${index + 1} ("${list.names[index]}") is not installed (sf skills lists the installed ones). Install it, or take it out of the list.`;
    }
  }
  return undefined;
}

// A session's <skill> blocks and what its record says of them (SkillNames).
export interface SkillBlocks {
  text: string;
  names: SkillNames;
}

// Blocks with both keys on the record, also when they are empty: where a list is in force.
const recorded = ({ text, names }: SkillBlocks): SkillBlocks => ({ text, names: { skills: [], skills_omitted: [], ...names } });

// A list's blocks, read now from the installed skills.
const listedBlocks = async (list: SkillList): Promise<SkillBlocks> => recorded(await skillBlocksOf(skillsSource().dir, list.names));

// The blocks of one list (the plan revision's), or why its run cannot start (missingSkill).
export async function listSkills(list: SkillList): Promise<SkillBlocks | { error: string }> {
  const error = await missingSkill([list]);
  return error !== undefined ? { error } : listedBlocks(list);
}

// The blocks of the checkers of one plan check, the leading one first: each its list's, else those of
// the role task_check from the snapshot. The leading one's names are the record's; the other's, for the
// record's codex part, are given only when at least one of the two has a list. error: a listed skill of
// any of them is not installed, and no session may start.
export async function checkSkills(stateDir: string, lists: ReadonlyArray<SkillList | undefined>): Promise<SkillBlocks[] | { error: string }> {
  const error = await missingSkill(lists);
  if (error !== undefined) {
    return { error };
  }
  const role = lists.includes(undefined) ? await roleSkillBlocks(stateDir, 'task_check') : undefined;
  const listed = lists.some((list) => list !== undefined);
  return Promise.all(lists.map(async (list, index) => {
    if (list !== undefined) {
      return listedBlocks(list);
    }
    return index === 0 ? role! : listed ? recorded(role!) : { text: role!.text, names: {} };
  }));
}

// ------------------------------------------------------------------ the planner in a planning copy

// The planner's skills of a planning copy, own (the factory's skill there) left out: the workspace's
// list, or the role planner's without one (list undefined).
export interface PlannerSkills {
  names: string[];
  list: SkillList | undefined;
}

// Read before anything of the copy changes: throws when the workspace's settings files fail their
// checks (but for the installed skills of other lists and the revision's cap, which are not asked) and
// when a listed skill is not installed.
export async function plannerSkills(workspace: string, own: string, deps: { env: NodeJS.ProcessEnv; stateDir: string; configDir: string }): Promise<PlannerSkills> {
  const list = skillListOf(await loadWorkflow(workspace, deps.configDir), PLANNER_SESSION_STAGE);
  const missing = await missingSkill([list], deps.env, own);
  if (missing !== undefined) {
    throw new Error(missing);
  }
  return { names: (list?.names ?? (await readRoles(deps.stateDir)).planner).filter((name) => name !== own), list };
}

// The folder source copied to dest, whatever was at dest removed first (rm removes a link there
// itself, never its target). links: followed, so that dest holds their files.
export async function copyAfresh(source: string, dest: string, links = false): Promise<void> {
  await rm(dest, { recursive: true, force: true });
  await cp(source, dest, { recursive: true, ...(links ? { dereference: true } : {}) });
}

// The planner's skills copied into the copy's skills folder: a list's from the installed ones; the
// role's from the skills snapshot as it is (its link read once), one it lacks a warning, and the copy
// keeps what it has at that path.
export async function installPlannerSkills({ names, list }: PlannerSkills, skills: string, deps: { env: NodeJS.ProcessEnv; stateDir: string }): Promise<{ installed: string[]; lacking: string[] }> {
  const installed: string[] = [];
  const lacking: string[] = [];
  const source = list !== undefined ? skillsSource(deps.env).dir : await realpath(skillsSnapshot(deps.stateDir)).catch(() => undefined);
  for (const skill of names) {
    if (list !== undefined || (source !== undefined && (await stat(join(source, skill)).then((info) => info.isDirectory(), () => false)))) {
      await copyAfresh(join(source!, skill), join(skills, skill), list !== undefined);
      installed.push(skill);
    } else {
      lacking.push(`warning: the planner's skill ${skill} is not in the factory's skills snapshot; the copy goes without it (sf skills shows what is installed).`);
    }
  }
  return { installed, lacking };
}

// ------------------------------------------------------------------ ChatGPT's planning method

// The planner's list of the shared settings file alone; undefined without the file or a list in it.
// Throws when the file cannot be read or fails its checks.
export const sharedPlannerList = async (configRoot: string): Promise<SkillList | undefined> => skillListOf(await loadWorkflow(undefined, configRoot), PLANNER_SESSION_STAGE);

// Its names for the Workflow page, where a file that cannot be read or fails its checks counts as one
// without a list: ChatGPT takes it so too.
export const shownSharedSkills = async (configRoot: string): Promise<string[] | undefined> => (await sharedPlannerList(configRoot).catch(() => undefined))?.names;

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

// The method of a list's skills, each from the installed ones; a file that is missing or cannot be read
// is left out and named in planMissing.
async function listedMethod(list: SkillList): Promise<PlannerMethod & { planMissing: string[] }> {
  const files = list.names.map((name) => join(skillsSource().dir, name, 'SKILL.md'));
  const read = await Promise.all(files.map(skillBody));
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
// in configRoot, else SF_PLAN_SKILL, else the role planner's skills (planSkills). A shared file that
// cannot be read or fails its checks is a warning and counts as one without a list. Without configRoot
// there is no shared file.
export async function plannerMethod(stateDir: string, configRoot?: string): Promise<PlannerMethod & { warnings: string[] }> {
  let list: SkillList | undefined;
  const warnings: string[] = [];
  try {
    list = configRoot === undefined ? undefined : await sharedPlannerList(configRoot);
  } catch (error) {
    const first = error instanceof WorkflowError ? error.diagnostics[0] : undefined;
    const problem = first !== undefined ? formatDiagnostic(first) : `${settingsLabel(SHARED_FILE)}: ${error instanceof Error ? error.message : String(error)}`;
    warnings.push(oneLine(`warning: ${problem}; ChatGPT plans as without a list in the shared settings`));
  }
  const method = list !== undefined ? await listedMethod(list) : await planSkills(stateDir).catch((error: unknown) => {
    // The caller gets no warnings with a failure: the shared file's own is logged here, not lost.
    warnings.forEach((line) => console.error(line));
    throw error;
  });
  // An empty list is a choice, not a missing skill.
  const warning = list === undefined || method.planMissing.length > 0 ? planWarning(method) : undefined;
  return { ...method, warnings: [...warnings, ...(warning === undefined ? [] : [oneLine(warning)])] };
}

// The planning method as a server serves it: a function that gives the current one, read again when
// skill-roles.json or, with configRoot, the shared settings file changed, appeared or went since the
// last reading; each later reading logs its warnings, or which file changed. With configRoot the first
// reading is made here, and one that fails (SF_PLAN_SKILL or the roles, where no list stands before them)
// stops the start; without it the server starts with the method given. A later reading that fails is
// logged, and the method before it stays. Two requests at once share one reading: both wait for it.
export async function servedMethod(stateDir: string, given: PlannerMethod, configRoot?: string): Promise<() => Promise<PlannerMethod>> {
  const shared = configRoot === undefined ? undefined : workflowOverlayPath(configRoot, SHARED_FILE);
  // What changes with each of the two files: the roles' time, the shared file's identity, size and times
  // (a link there itself, which is refused, never its target).
  const stamps = async (): Promise<Array<[name: string, stamp: string | undefined]>> => [
    ['skill-roles.json', await stat(rolesFile(stateDir)).then(({ mtimeMs }) => String(mtimeMs), () => undefined)],
    [settingsLabel(SHARED_FILE), shared === undefined ? undefined : await lstat(shared).then(({ ino, size, mtimeMs, ctimeMs }) => [ino, size, mtimeMs, ctimeMs].join(':'), () => undefined)],
  ];
  // Taken before each reading, so that a change during one is seen by the next request.
  let read = await stamps();
  let method = given;
  if (configRoot !== undefined) {
    const { warnings, ...first } = await plannerMethod(stateDir, configRoot);
    warnings.forEach((line) => console.error(line));
    method = first;
  }
  const readAgain = async (): Promise<void> => {
    const now = await stamps();
    const changed = now.filter(([, stamp], index) => stamp !== read[index]![1]).map(([name]) => name);
    if (changed.length === 0) {
      return;
    }
    read = now;
    try {
      const { warnings, ...next } = await plannerMethod(stateDir, configRoot);
      method = next;
      (warnings.length > 0 ? warnings : [`mcp: the planning method was read again (${changed.join(' and ')} changed)`]).forEach((line) => console.error(line));
    } catch (error) {
      console.error(oneLine(`warning: the planning method could not be read again (${changed.join(' and ')} changed): ${error instanceof Error ? error.message : String(error)}; the one read before stays`));
    }
  };
  let reading: Promise<void> = Promise.resolve();
  return async () => {
    reading = reading.then(readAgain);
    await reading;
    return method;
  };
}
