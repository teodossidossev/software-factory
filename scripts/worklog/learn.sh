#!/usr/bin/env bash
# learn.sh [--weeks N]: drafts the worklog rules file from the user's history of the past N weeks
# (any whole number from 1 up, default 8). It prints one JSON document on stdout and nothing else:
#   {"rules_markdown": "<a draft worklog-rules.md>", "evidence": [{"rule": "…", "support": "…"}]}
#
# It runs `claude -p` as propose.sh does (the same tool settings) with prompts/learn.md, the
# current rules file if there is one, the template worklog-rules.example.md and activity.mjs over
# the weeks; the model reads the user's own Jira worklogs and the calendar. It writes nothing: the
# factory shows the draft and saves it only on the user's yes. On any failure it exits non-zero
# with one line on stderr. The work is done by runScript of activity.mjs.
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
' learn "$here/activity.mjs" "$@"
