// Check every effective push URL because the factory verifies the project at the fetch URL.
import { type GitResult, runGit } from './git.js';
import { GIT_TIMEOUT_MS, gitFailure, parseOrigin } from './mr.js';

// Git can resolve these forms to a different project than parseOrigin does.
const MISLEADING: readonly RegExp[] = [
  // In an address without a scheme, Git can take the text before the first colon as the SSH host.
  // A double colon invokes a remote helper.
  /^(?![a-z]+:\/\/)[^:]*:(:|.*@)/s,
  // Git decodes escapes before splitting SSH and Git URLs. Brackets can change the host.
  // Git also passes query marks, fragments and dot segments through as path text.
  /^(ssh|git):\/\/(.*([?#]|%2f|%5b)|.*\[.*@|[^/]*\/(.*\[|(.*\/)?(\.|%2e){2}(\/|$)))/is,
];

// Reject ambiguous URLs and parsed parts that could expose credentials in a message.
function project(address: string): { host: string; path: string } | undefined {
  const parsed = MISLEADING.some((form) => form.test(address)) ? undefined : parseOrigin(address);
  return parsed === undefined || /[@%]/.test(parsed.host) || /[@?#]/.test(parsed.path) ? undefined : parsed;
}

function sameProject(one: string, other: string): boolean {
  const [a, b] = [project(one), project(other)];
  const name = ({ host, path }: { host: string; path: string }): string => `${host.replace(/:\d+$/, '')}/${path}`.toLowerCase();
  return a !== undefined && b !== undefined && name(a) === name(b);
}

const onThisMachine = (address: string): boolean => address.startsWith('/') || address.startsWith('file://');

// Show only the parsed host and path. The original URL may contain credentials.
function shown(address: string): string {
  const found = project(address);
  return found === undefined ? 'an address the factory cannot read' : `${found.host}/${found.path}`;
}

// Git can quote a credential from its config. Suppress long diagnostics because truncation can
// hide the @ after a password.
function remoteFailure(args: string[], result: GitResult): string {
  const words = `${result.stderr}${result.stdout.toString('utf8')}`;
  return result.code !== null && (/@|:\/\//.test(words) || words.length > 500)
    ? `git remote failed, and its error may hold a password; run "git ${args.join(' ')}" in your checkout to read it`
    : gitFailure(args, result);
}

// Allow the fetch URL, another URL of the same project, or a local path. get-url applies rewrites.
export async function foreignPushTarget(cwd: string): Promise<string | undefined> {
  const outputs: string[] = [];
  for (const args of [['remote', 'get-url', 'origin'], ['remote', 'get-url', '--push', '--all', 'origin']]) {
    const result = await runGit(cwd, args, 1024 * 1024, GIT_TIMEOUT_MS);
    // Check truncation first. A successful exit can still hide another push URL.
    if (result.truncated) {
      return "git remote gave 1 MiB or more for origin's addresses, too much to check them all";
    }
    if (result.code !== 0) {
      return remoteFailure(args, result);
    }
    outputs.push(result.stdout.toString('utf8').replace(/\n$/, ''));
  }
  const [fetch, push] = outputs as [string, string];
  const foreign = push.split('\n').find((address) => address !== fetch && !onThisMachine(address) && !sameProject(address, fetch));
  return foreign === undefined ? undefined
    : `origin's push address is ${shown(foreign)}, but its fetch address is ${shown(fetch)}. Make both the same project in your checkout, then push again; or push it yourself.`;
}
