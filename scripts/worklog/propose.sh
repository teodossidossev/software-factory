#!/usr/bin/env bash
# propose.sh <YYYY-MM-DD>: the factory's default worklog proposal command. It prints one JSON
# proposal for the day on stdout and nothing else (see docs/guide/worklog.md for the contract).
#
# It reads the rules file worklog-rules.md of the factory's config dir (SF_CONFIG_DIR, else
# ${XDG_CONFIG_HOME:-~/.config}/software-factory), runs activity.mjs for the day, then
# `claude -p --output-format stream-json` with prompts/propose.md, the day, the rules and the
# activity, checks that the Atlassian server and the calendar's server are connected, and
# validates the model's answer before printing it. claude loads no settings source (the Atlassian
# server `atlassian` is passed with --mcp-config) and runs in dontAsk mode with only the
# calendar's list tool, the Jira search and read tools, Read, Grep and Glob allowed. It writes
# nothing. On any failure it exits non-zero with one line on stderr
# saying what is missing and how to fix it. The work is done by runScript of activity.mjs.
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js (node) is not on PATH: install Node 20 or later, then run again." >&2
  exit 1
fi
exec node --input-type=module -e '
const { pathToFileURL } = await import("node:url");
const [, script, library, ...args] = process.argv;
const { runScript } = await import(pathToFileURL(library).href);
process.exitCode = await runScript(script, args);
' propose "$here/activity.mjs" "$@"
