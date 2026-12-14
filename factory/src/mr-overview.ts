// The pure rules the host reads use: the pipeline in four words (the status of src/forge.ts), which
// author is a bot and which comment is SonarQube's (src/forge-comments.ts). This module imports
// nothing, so it stays below both.

// The pipeline (GitLab) or the check runs (GitHub) of a merge request: state in four words, text the
// host's own word (GitLab) or the checks' summary (GitHub), url an http(s) page of it or null.
export interface PipelineSummary {
  state: 'passed' | 'failed' | 'running' | 'other';
  text: string;
  url: string | null;
}

// The URL when it is an http(s) one, else null: no other scheme reaches a link on the page.
export const httpUrl = (value: unknown): string | null => {
  const protocol = typeof value === 'string' ? URL.parse(value)?.protocol : undefined;
  return protocol === 'http:' || protocol === 'https:' ? value as string : null;
};

// A whole number from 0, else undefined.
export const countOf = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

// A GitLab pipeline's status in four words (the ones still to finish are running), its page when
// http(s).
const GITLAB_RUNNING = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']);
export function gitlabPipeline(status: string, url: unknown): PipelineSummary {
  const state = status === 'success' ? 'passed' : status === 'failed' ? 'failed' : GITLAB_RUNNING.has(status) ? 'running' : 'other';
  return { state, text: status, url: httpUrl(url) };
}

// From GitHub's check runs: checks, "2 passed, 1 failed, 1 running", and the pipeline (any failed:
// failed, else any running: running, else any passed: passed, else other) whose page is the pull
// request's checks; nothing without a run.
export function checkSummary(runs: ReadonlyArray<Readonly<Record<string, unknown>>>, pullUrl: string): { checks: string; pipeline: PipelineSummary } | undefined {
  if (runs.length === 0) {
    return undefined;
  }
  const counts = new Map<string, number>();
  for (const run of runs) {
    const word = run.status !== 'completed' ? 'running'
      : run.conclusion === 'success' ? 'passed'
        : run.conclusion === 'skipped' || run.conclusion === 'neutral' ? 'skipped'
          : 'failed';
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const checks = ['passed', 'failed', 'running', 'skipped'].filter((word) => counts.has(word)).map((word) => `${counts.get(word)} ${word}`).join(', ');
  const state = (['failed', 'running', 'passed'] as const).find((word) => counts.has(word)) ?? 'other';
  return { checks, pipeline: { state, text: checks, url: httpUrl(`${pullUrl}/checks`) } };
}

const BOT_WORD = /(^|[^a-z0-9])bot([^a-z0-9]|$)/i;
const SONAR = /sonar/i;
const QUALITY_GATE = /quality gate (passed|failed)/i;

// A bot author: flagged by the host (GitHub's user.type "Bot", GitLab's author.bot), a GitHub App's
// login ending in [bot], a name with the word bot in it (project_12_bot_ab12, ci-bot), or SonarQube's.
export function isBotAuthor(name: string, flagged: boolean): boolean {
  return flagged || name.toLowerCase().endsWith('[bot]') || BOT_WORD.test(name) || SONAR.test(name);
}

// A SonarQube comment: its quality gate's verdict, by a bot or naming SonarQube.
export function isSonarComment(body: string, botAuthor: boolean): boolean {
  return QUALITY_GATE.test(body) && (botAuthor || SONAR.test(body));
}

// A bot comment: a bot's, or SonarQube's whoever posted it.
export function isBotComment(name: string, flagged: boolean, body: string): boolean {
  const bot = isBotAuthor(name, flagged);
  return bot || isSonarComment(body, bot);
}
