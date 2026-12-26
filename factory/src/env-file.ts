// Read the factory's settings files without writing to them or including their contents in errors.
import { lstatSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { FactoryError } from './errors.js';
import { configDir } from './registry.js';

const SETTINGS_FILES = ['secrets.env', 'machine.env'];
const OLD_FILE = 'auth.env';
// Only the process environment can set these names, so loading a file cannot redirect later reads.
const LOCATION_NAMES = new Set(['SF_ENV_FILE', 'SF_CONFIG_DIR', 'XDG_CONFIG_HOME', 'HOME']);

// Env file errors name the basename and may give a line number. They never quote the line.
// An actionable message gives instructions callers can show verbatim.
export class EnvFileError extends FactoryError {
  readonly file: string;
  readonly line: number | undefined;
  readonly actionable: boolean;

  constructor(file: string, message: string, found: { line?: number; actionable?: boolean } = {}) {
    super('invalid_env_file', message);
    this.file = file;
    this.line = found.line;
    this.actionable = found.actionable ?? false;
  }
}

const inFolder = (env: NodeJS.ProcessEnv, names: readonly string[]): string[] => names.map((name) => resolve(join(configDir(env), name)));

// Include auth.env even with SF_ENV_FILE set so planners cannot read secrets from that file.
export function settingsFolderFiles(env: NodeJS.ProcessEnv = process.env): string[] {
  return inFolder(env, [...SETTINGS_FILES, OLD_FILE]);
}

export function envFilePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.SF_ENV_FILE !== undefined) {
    return env.SF_ENV_FILE === '' ? [] : [resolve(env.SF_ENV_FILE)];
  }
  return inFolder(env, SETTINGS_FILES);
}

// A dangling auth.env link counts as an entry.
function hasOldFile(env: NodeJS.ProcessEnv): boolean {
  try {
    lstatSync(join(configDir(env), OLD_FILE));
    return true;
  } catch { // A missing entry is fine. If the directory cannot be searched, loading settings fails.
    return false;
  }
}

// Refuse an unmigrated auth.env on default loads so settings are not silently lost.
function pathsToLoad(env: NodeJS.ProcessEnv): string[] {
  if (env.SF_ENV_FILE === undefined && hasOldFile(env)) {
    throw new EnvFileError(OLD_FILE, `${OLD_FILE} is no longer read. Move its lines to secrets.env (tokens, passwords, keys, SF_NTFY_URL and the addresses of messages) and machine.env (every other setting) in the same folder, then delete it.`, { actionable: true });
  }
  return envFilePaths(env);
}

const badLine = (line: number): string => `Not a KEY=VALUE line: line ${line}.`;

function readLines(text: string): Record<string, string> | number {
  const values: Record<string, string> = {};
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match === null) {
      return index + 1;
    }
    let value = match[2]!.trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    values[match[1]!] = value;
  }
  return values;
}

// The last value for a key wins. Report a malformed line by number because it may contain a secret.
export function parseEnvFile(text: string): Record<string, string> {
  const parsed = readLines(text);
  if (typeof parsed === 'number') {
    throw new FactoryError('invalid_env_file', badLine(parsed));
  }
  return parsed;
}

function readSettings(path: string): Record<string, string> {
  const file = basename(path);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw new EnvFileError(file, `${file} could not be read.`);
  }
  const parsed = readLines(text);
  if (typeof parsed === 'number') {
    throw new EnvFileError(file, `${file}: ${badLine(parsed)}`, { line: parsed });
  }
  const location = Object.keys(parsed).find((name) => LOCATION_NAMES.has(name));
  if (location !== undefined) {
    throw new EnvFileError(file, `${file}: ${location} says where the settings files are. Set it in the environment, not in a file.`, { actionable: true });
  }
  return parsed;
}

// Keep existing environment values, even empty ones. For unset keys, the first file wins.
// Read every file before setting anything so a failed load leaves the environment unchanged.
export function loadEnvFile(env: NodeJS.ProcessEnv = process.env, paths: readonly string[] = pathsToLoad(env)): string[] {
  const set: string[] = [];
  for (const values of paths.map(readSettings)) {
    for (const [name, value] of Object.entries(values)) {
      if (env[name] === undefined) {
        env[name] = value;
        set.push(name);
      }
    }
  }
  return set;
}
