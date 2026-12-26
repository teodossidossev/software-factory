// Summarize forge checks and classify bot comments.

// Keep the host's status text for GitLab and the check counts for GitHub.
export interface PipelineSummary {
  state: 'passed' | 'failed' | 'running' | 'other';
  text: string;
  url: string | null;
}

// Allow only HTTP(S) links on the page.
export const httpUrl = (value: unknown): string | null => {
  const protocol = typeof value === 'string' ? URL.parse(value)?.protocol : undefined;
  return protocol === 'http:' || protocol === 'https:' ? value as string : null;
};

export const countOf = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

const GITLAB_RUNNING = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']);
export function gitlabPipeline(status: string, url: unknown): PipelineSummary {
  const state = status === 'success' ? 'passed' : status === 'failed' ? 'failed' : GITLAB_RUNNING.has(status) ? 'running' : 'other';
  return { state, text: status, url: httpUrl(url) };
}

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

export function isBotAuthor(name: string, flagged: boolean): boolean {
  return flagged || name.toLowerCase().endsWith('[bot]') || BOT_WORD.test(name) || SONAR.test(name);
}

export function isSonarComment(body: string, botAuthor: boolean): boolean {
  return QUALITY_GATE.test(body) && (botAuthor || SONAR.test(body));
}

export function isBotComment(name: string, flagged: boolean, body: string): boolean {
  const bot = isBotAuthor(name, flagged);
  return bot || isSonarComment(body, bot);
}
