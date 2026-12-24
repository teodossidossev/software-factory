// Where `git push origin` goes. Git lets a remote have push addresses of its own (pushurl, a
// pushInsteadOf rewrite, a second url), while everything the factory checks is about origin's fetch
// address: the host, the merge request, the commits that are public already.
import { type GitResult, runGit } from './git.js';
import { GIT_TIMEOUT_MS, gitFailure, parseOrigin } from './mr.js';

// Addresses that Git may read otherwise than parseOrigin does:
const MISLEADING: readonly RegExp[] = [
  // Without a scheme, an @ after the first colon or a second colon right after it: Git takes what stands
  // before the first colon as the SSH host (user:password@host:path leads to the host "user"), or as the
  // name of a remote helper (<helper>::<address>).
  /^(?![a-z]+:\/\/)[^:]*:(:|.*@)/s,
  // ssh:// and git://, which Git decodes before it looks for the host and the path. An escaped slash
  // ends the host or divides the path. A bracket, escaped or not, can name another host, from the user part
  // and from the path as well; only a host that is itself in brackets ([::1]) is read. A ? or a # belongs
  // to the path there, and Git sends a .. segment as it is, for the server to resolve. Any other escape in
  // the user part (%40, %67) leaves the host where parseOrigin finds it.
  /^(ssh|git):\/\/(.*([?#]|%2f|%5b)|.*\[.*@|[^/]*\/(.*\[|(.*\/)?(\.|%2e){2}(\/|$)))/is,
];

// The host and the path of an address (parseOrigin), or undefined when it cannot be read. A MISLEADING
// address counts as unreadable, because the host or the path found there may not be the one Git asks for.
// So does one with an @ (or, in the host, any escape) or a query left in it, which could hold a password.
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

// An address as a reason may show it: its host and path, never the address itself.
function shown(address: string): string {
  const found = project(address);
  return found === undefined ? 'an address the factory cannot read' : `${found.host}/${found.path}`;
}

// Why `git remote` failed, in Git's words (gitFailure) unless they may hold a password: Git can quote a
// setting such as url.https://user:password@host/.insteadOf. They are left out whole when an @ or a ://
// stands in them, and when they are longer than gitFailure shows: Git cuts a very long message off
// itself, and the @ behind a password may be in the part that is missing. For a Git that was stopped
// (code null), gitFailure shows none of its words.
function remoteFailure(args: string[], result: GitResult): string {
  const words = `${result.stderr}${result.stdout.toString('utf8')}`;
  return result.code !== null && (/@|:\/\//.test(words) || words.length > 500)
    ? `git remote failed, and its error may hold a password; run "git ${args.join(' ')}" in your checkout to read it`
    : gitFailure(args, result);
}

// Why origin may not be pushed to from cwd, or undefined when it may: each of its push addresses is the
// fetch address, another address of the same project, or a folder on this machine. `git remote get-url`
// gives the addresses with the user's insteadOf and pushInsteadOf rewrites applied; when it fails, its
// failure is the reason, and so is an output that was cut off, which may hide an address.
export async function foreignPushTarget(cwd: string): Promise<string | undefined> {
  const outputs: string[] = [];
  for (const args of [['remote', 'get-url', 'origin'], ['remote', 'get-url', '--push', '--all', 'origin']]) {
    const result = await runGit(cwd, args, 1024 * 1024, GIT_TIMEOUT_MS);
    // Whatever the exit code: Git may end well before it is stopped, and gitFailure calls a stopped one a time-out.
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
