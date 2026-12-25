// The environment of an Implementer session's Claude Code (src/session.ts): what the child keeps of
// the host's environment, and the credentials of it that sandboxed commands may not see.
import type { SandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import { jobNodeOptions } from './runner-memory.js';

// Markers a running Claude Code session sets for its children; a session inheriting them acts as
// a child and may not save its transcript.
const CLAUDE_SESSION_MARKERS = new Set([
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_EFFORT',
]);
// No SSH_AUTH_SOCK: the factory fetches and pushes itself, outside the sandbox, so no session needs the user's SSH agent.
const KEPT_NAMES = new Set(['PATH', 'HOME', 'LANG', 'LANGUAGE', 'TERM', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TZ']);
const KEPT_PATTERN = /^(LC_\w+|XDG_\w+|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|ANTHROPIC_\w+|CLAUDE_\w+)$/;
// The cloud providers' credentials: passed only when Claude Code itself runs on Bedrock or
// Vertex, whose provider needs them; a workspace never does.
const CLOUD_PATTERN = /^(AWS_\w+|GOOGLE_\w+|CLOUD_ML_\w+)$/;
const CLOUD_PROVIDER_SWITCHES = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'];
// A provider switch is on unless it is unset or plainly off; an unknown value counts as on, so a
// Bedrock or Vertex setup never loses its credentials.
const switchOn = (value: string | undefined): boolean => value !== undefined && !['', '0', 'false', 'no', 'off'].includes(value.trim().toLowerCase());
// The passed variables sandboxed commands never see: the Anthropic and cloud credentials and the OAuth token Claude Code uses.
const SANDBOX_HIDDEN_PATTERN = /^(ANTHROPIC_\w+|AWS_\w+|GOOGLE_\w+|CLOUD_ML_\w+|CLAUDE_CODE_OAUTH_TOKEN)$/;

// The child's environment: the basics, proxies and the Anthropic/Claude auth variables, and the
// cloud provider's when Claude Code runs on Bedrock or Vertex; nothing of the factory (SF_*) and no
// inherited Claude session markers. NODE_OPTIONS only as a job runner's heap cap (src/runner-memory.ts),
// never the given environment's. SHLVL always 1, whatever the given environment has.
export function sessionEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const cloud = CLOUD_PROVIDER_SWITCHES.some((name) => switchOn(env[name]));
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (KEPT_NAMES.has(name) || KEPT_PATTERN.test(name) || (cloud && CLOUD_PATTERN.test(name))) && !CLAUDE_SESSION_MARKERS.has(name)) {
      result[name] = value;
    }
  }
  // Bash takes itself for a remote shell when its input is a socket and its level is below 2, and then
  // reads ~/.bashrc; where the sandbox hides that file, every command's answer would begin with
  // "Permission denied". A shell the session starts is at level 2 and does not read it.
  result.SHLVL = '1';
  const nodeOptions = jobNodeOptions();
  return nodeOptions === undefined ? result : { ...result, NODE_OPTIONS: nodeOptions };
}

// One credentials.envVars deny entry of the sandbox settings (the installed SDK's shape) for each
// credential of the given environment (sessionEnvironment's result) that sandboxed commands may not see.
export function sandboxEnvDenials(environment: Record<string, string>): Array<{ name: string; mode: 'deny' }> {
  return Object.keys(environment).filter((name) => SANDBOX_HIDDEN_PATTERN.test(name)).map((name) => ({ name, mode: 'deny' as const }));
}

// The sandbox settings with the environment's credentials hidden from sandboxed commands
// (sandboxEnvDenials), after any credentials.envVars entries already there; undefined stays undefined.
export function withSandboxEnvDenials(sandbox: SandboxSettings | undefined, environment: Record<string, string>): SandboxSettings | undefined {
  const denied = sandboxEnvDenials(environment);
  if (sandbox === undefined || denied.length === 0) {
    return sandbox;
  }
  return { ...sandbox, credentials: { ...sandbox.credentials, envVars: [...(sandbox.credentials?.envVars ?? []), ...denied] } };
}
