// The settings files every sf command reads before anything else: which they are (envFilePaths), one
// file's lines (parseEnvFile) and their values set in the environment (loadEnvFile), with the error
// that names the file that failed (EnvFileError). The factory writes none of them.
import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { FactoryError } from './errors.js';
import { configDir } from './registry.js';

// The files of the settings folder, in the order they are read: the secrets, the machine's other
// settings, and auth.env, which may hold both.
const SETTINGS_FILES = ['secrets.env', 'machine.env', 'auth.env'];
// The names that say where the settings files are: refused in a file, so that every later call of
// envFilePaths in the process gives the list that was loaded.
const LOCATION_NAMES = new Set(['SF_ENV_FILE', 'SF_CONFIG_DIR', 'XDG_CONFIG_HOME', 'HOME']);

// A settings file that loadEnvFile refuses: file is its base name; line the number of a line that is
// not KEY=VALUE; location the name of LOCATION_NAMES that the file sets. With neither, the file could
// not be read. The message has the file and at most one of these two, never a line's text.
export class EnvFileError extends FactoryError {
  readonly file: string;
  readonly line: number | undefined;
  readonly location: string | undefined;

  constructor(file: string, message: string, found: { line?: number; location?: string } = {}) {
    super('invalid_env_file', message);
    this.file = file;
    this.line = found.line;
    this.location = found.location;
  }
}

// The three files of the settings folder, absolute, whatever SF_ENV_FILE says.
export function settingsFolderFiles(env: NodeJS.ProcessEnv = process.env): string[] {
  return SETTINGS_FILES.map((name) => resolve(join(configDir(env), name)));
}

// The settings files of an environment, absolute, in the order they are read: the one SF_ENV_FILE
// names, none when it is empty, else the three of the settings folder.
export function envFilePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.SF_ENV_FILE !== undefined) {
    return env.SF_ENV_FILE === '' ? [] : [resolve(env.SF_ENV_FILE)];
  }
  return settingsFolderFiles(env);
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
    throw new EnvFileError(file, `${file}: ${location} says where the settings files are. Set it in the environment, not in a file.`, { location });
  }
  return parsed;
}

// Sets each name that the environment does not have (an empty value counts as had) from the first
// file that has it, and returns the names it set. Every file is read before anything is set: the
// first failure, in the files' order, sets nothing (EnvFileError).
export function loadEnvFile(env: NodeJS.ProcessEnv = process.env, paths: readonly string[] = envFilePaths(env)): string[] {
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
