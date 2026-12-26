// The settings files every sf command reads before anything else: which they are (envFilePaths), one
// file's lines (parseEnvFile) and their values set in the environment (loadEnvFile), with the error
// that names the file that failed (EnvFileError). The factory writes none of them.
import { lstatSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { FactoryError } from './errors.js';
import { configDir } from './registry.js';

// The settings files, in the order they are read: the secrets, then the machine's other settings.
const SETTINGS_FILES = ['secrets.env', 'machine.env'];
// The old name of a settings file, which may hold secrets. Only SF_ENV_FILE can have a file of this name
// read.
const OLD_FILE = 'auth.env';
// The names that say where the settings files are: refused in a file, so that every later call of
// envFilePaths in the process gives the list that was loaded.
const LOCATION_NAMES = new Set(['SF_ENV_FILE', 'SF_CONFIG_DIR', 'XDG_CONFIG_HOME', 'HOME']);

// A settings file that loadEnvFile refuses: file is its base name; line the number of a line that is
// not KEY=VALUE; actionable whether the message says what to do, so that a caller shows it as it is.
// The message never has a line's text.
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

// Every file of the settings folder that may hold a secret, the old one too, absolute, whatever
// SF_ENV_FILE says.
export function settingsFolderFiles(env: NodeJS.ProcessEnv = process.env): string[] {
  return inFolder(env, [...SETTINGS_FILES, OLD_FILE]);
}

// The settings files of an environment, absolute, in the order they are read: the one SF_ENV_FILE
// names, none when it is empty, else the two of the settings folder.
export function envFilePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.SF_ENV_FILE !== undefined) {
    return env.SF_ENV_FILE === '' ? [] : [resolve(env.SF_ENV_FILE)];
  }
  return inFolder(env, SETTINGS_FILES);
}

// Whether the settings folder has an entry with the old name, whatever it is: a link that leads nowhere
// counts too.
function hasOldFile(env: NodeJS.ProcessEnv): boolean {
  try {
    lstatSync(join(configDir(env), OLD_FILE));
    return true;
  } catch { // no such entry, or a folder that cannot be looked into, which fails at its first file
    return false;
  }
}

// The files to load by default. An old file in the settings folder stops the load, unopened: a setting
// that stands only there and is quietly not read would show much later.
function pathsToLoad(env: NodeJS.ProcessEnv): string[] {
  if (env.SF_ENV_FILE === undefined && hasOldFile(env)) {
    throw new EnvFileError(OLD_FILE, `${OLD_FILE} is no longer read. Move its lines to secrets.env (tokens, passwords, keys, SF_NTFY_URL and the addresses of messages) and machine.env (every other setting) in the same folder, then delete it.`, { actionable: true });
  }
  return envFilePaths(env);
}

const badLine = (line: number): string => `Not a KEY=VALUE line: line ${line}.`;

// The values of a file's text, or the number of its first line that is not KEY=VALUE.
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

// KEY=VALUE lines, "#" comments, an optional "export " prefix, single or double quotes around the
// value; the last line of a name counts. Any other line is refused by its number, never by what it
// holds: it may be a secret pasted without its name.
export function parseEnvFile(text: string): Record<string, string> {
  const parsed = readLines(text);
  if (typeof parsed === 'number') {
    throw new FactoryError('invalid_env_file', badLine(parsed));
  }
  return parsed;
}

// One file's values, none when it is missing.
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
  // The names stand in the order of their lines.
  const location = Object.keys(parsed).find((name) => LOCATION_NAMES.has(name));
  if (location !== undefined) {
    throw new EnvFileError(file, `${file}: ${location} says where the settings files are. Set it in the environment, not in a file.`, { actionable: true });
  }
  return parsed;
}

// Sets each name that the environment does not have (an empty value counts as had) from the first
// file that has it, and returns the names it set. Every file is read before anything is set: the
// first failure, in the files' order, sets nothing (EnvFileError).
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
