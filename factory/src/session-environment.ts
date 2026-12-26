// Filter Claude Code's inherited environment and hide credentials from its sandboxed commands.
import type { SandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import { jobNodeOptions } from './runner-memory.js';

// Inherited session markers can make Claude Code skip saving the transcript.
const CLAUDE_SESSION_MARKERS = new Set([
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_EFFORT',
]);
// The factory handles Git transfers outside the sandbox, so the session needs no SSH agent.
const KEPT_NAMES = new Set(['PATH', 'HOME', 'LANG', 'LANGUAGE', 'TERM', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TZ']);
const KEPT_PATTERN = /^(LC_\w+|XDG_\w+|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|ANTHROPIC_\w+|CLAUDE_\w+)$/;
// Pass cloud credentials only when a cloud provider switch is on.
const CLOUD_PATTERN = /^(AWS_\w+|GOOGLE_\w+|CLOUD_ML_\w+)$/;
const CLOUD_PROVIDER_SWITCHES = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'];
// Treat unknown switch values as on so provider setups keep their credentials.
const switchOn = (value: string | undefined): boolean => value !== undefined && !['', '0', 'false', 'no', 'off'].includes(value.trim().toLowerCase());
const SANDBOX_HIDDEN_PATTERN = /^(ANTHROPIC_\w+|AWS_\w+|GOOGLE_\w+|CLOUD_ML_\w+|CLAUDE_CODE_OAUTH_TOKEN)$/;

// Only the runner's heap cap supplies NODE_OPTIONS.
export function sessionEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const cloud = CLOUD_PROVIDER_SWITCHES.some((name) => switchOn(env[name]));
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (KEPT_NAMES.has(name) || KEPT_PATTERN.test(name) || (cloud && CLOUD_PATTERN.test(name))) && !CLAUDE_SESSION_MARKERS.has(name)) {
      result[name] = value;
    }
  }
  // Bash increments SHLVL to 2, so a shell reading from a socket skips ~/.bashrc,
  // which the sandbox can block.
  result.SHLVL = '1';
  const nodeOptions = jobNodeOptions();
  return nodeOptions === undefined ? result : { ...result, NODE_OPTIONS: nodeOptions };
}

export function sandboxEnvDenials(environment: Record<string, string>): Array<{ name: string; mode: 'deny' }> {
  return Object.keys(environment).filter((name) => SANDBOX_HIDDEN_PATTERN.test(name)).map((name) => ({ name, mode: 'deny' as const }));
}

// Append credential denials to an existing sandbox. Undefined leaves the sandbox disabled.
export function withSandboxEnvDenials(sandbox: SandboxSettings | undefined, environment: Record<string, string>): SandboxSettings | undefined {
  const denied = sandboxEnvDenials(environment);
  if (sandbox === undefined || denied.length === 0) {
    return sandbox;
  }
  return { ...sandbox, credentials: { ...sandbox.credentials, envVars: [...(sandbox.credentials?.envVars ?? []), ...denied] } };
}
