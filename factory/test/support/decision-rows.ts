import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Waits until the decision row of the job's present state is in the job's folder: job.json shows a
// state before its event and its row are written, so a snapshot taken as soon as the state is seen
// may lack the row that comes a moment later. A row that a cut lost never comes: after 3 seconds
// the files are taken as they are.
export async function rowWritten(dir: string): Promise<void> {
  const text = (name: string): Promise<string> => readFile(join(dir, name), 'utf8').catch(() => '');
  for (const deadline = Date.now() + 3_000; Date.now() < deadline;) {
    const state = /"state":\s*"([a-z_]+)"/.exec(await text('job.json'))?.[1];
    const last = (await text('decisions.jsonl')).trimEnd().split('\n').at(-1)!;
    if (state !== undefined && last.includes(`"to":"${state}"`)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
