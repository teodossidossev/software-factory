#!/usr/bin/env python3
"""A Claude Code PreToolUse hook that guards Jira worklog writes. It only ever denies.

Copy it to ~/.claude/hooks/ and add it to PreToolUse in ~/.claude/settings.json with the matcher
mcp__.*atlassian.*__execute(Write|Destructive) (see docs/guide/worklog.md).

It looks only at executeWrite and executeDestructive calls of an Atlassian MCP server (a server
whose name contains "atlassian", in any case) whose operation name (tool_input.name) contains
"worklog". Every other call passes through: no output, exit 0. It never grants a permission, so
the user's other Jira and Confluence tools work as before.

A worklog call may have only the top-level keys name, inputs and cloudId. The one worklog
operation it lets through is an add: addOrEditJiraIssueWorklog without a worklogId, whose inputs
are only cloudId, issueIdOrKey, timeSpent, started and comment, each valid; timeSpent is "<H>h",
"<M>m" or "<H>h <M>m" (H 1 to 12, M 1 to 59, no leading zero), 1 to 720 minutes in all; started
is a real date and time, with an offset from -14:00 to +14:00 if it has one; a cloudId, wherever
it is given, is a non-empty id or host name (null is not). Every
other worklog call (an update, a delete, any other operation) and every invalid add is denied
with the reason. Input it cannot read is denied too (exit 2). Python 3.10+, standard library only.
"""

import datetime
import json
import re
import sys

TOOL = re.compile(r"mcp__(.+)__(executeWrite|executeDestructive)")
ADD = "addOrEditJiraIssueWorklog"
TOP_KEYS = {"name", "inputs", "cloudId"}
ADD_KEYS = {"cloudId", "issueIdOrKey", "timeSpent", "started", "comment"}
HOURS = r"([1-9]|1[0-2])h"
MINUTES = r"([1-9]|[1-5][0-9])m"
TIME_SPENT = re.compile(rf"(?:{HOURS}|{MINUTES}|{HOURS} {MINUTES})")
ISSUE = re.compile(r"[A-Z][A-Z0-9_]+-[0-9]+|[0-9]+")
CLOUD_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9.:_-]{0,199}")
# Jira's started: a local date and time with an optional offset, such as 2026-03-02T09:30:00.000+0100.
# The groups: year, month, day, hour, minute, second, fraction, offset.
STARTED = re.compile(r"(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?", re.ASCII)
MAX_OFFSET_MINUTES = 14 * 60  # offsets from -14:00 to +14:00 cover every time zone in use
MAX_COMMENT = 500


def is_started(value):
    """Whether value is a started of a real date and time, with a real offset when it has one."""
    if not isinstance(value, str):
        return False
    match = STARTED.fullmatch(value)
    if match is None:
        return False
    year, month, day, hour, minute = (int(match.group(index)) for index in range(1, 6))
    try:
        datetime.datetime(year, month, day, hour, minute, int(match.group(6) or "0"))
    except ValueError:  # no such date or time, such as 2026-02-30 or 24:00: an invalid started
        return False
    offset = match.group(8)
    if offset is None or offset == "Z":
        return True
    hours, minutes = int(offset[1:3]), int(offset[-2:])
    return minutes <= 59 and hours * 60 + minutes <= MAX_OFFSET_MINUTES


def time_spent_minutes(value):
    """The minutes of a valid timeSpent, else None."""
    if not isinstance(value, str):
        return None
    match = TIME_SPENT.fullmatch(value)
    if match is None:
        return None
    hours = match.group(1) or match.group(3) or "0"
    minutes = match.group(2) or match.group(4) or "0"
    total = int(hours) * 60 + int(minutes)
    return total if 1 <= total <= 720 else None


def problem_of_add(tool_input, inputs):
    """The reason an add is refused, or None when it is valid."""
    unknown = sorted(set(inputs) - ADD_KEYS)
    if unknown:
        return f"inputs {', '.join(unknown)} not allowed; an add takes only {', '.join(sorted(ADD_KEYS))}"
    # A cloudId given (at the top level or in inputs) must be valid, null included.
    for holder in (tool_input, inputs):
        if "cloudId" in holder and not (isinstance(holder["cloudId"], str) and CLOUD_ID.fullmatch(holder["cloudId"])):
            return "cloudId must be the site's id or host name"
    issue = inputs.get("issueIdOrKey")
    if not (isinstance(issue, str) and ISSUE.fullmatch(issue)):
        return "issueIdOrKey must be an issue key such as ABC-12 or a numeric id"
    if "timeSpent" not in inputs:
        return "timeSpent is missing"
    if time_spent_minutes(inputs["timeSpent"]) is None:
        return 'timeSpent must be "<H>h", "<M>m" or "<H>h <M>m" (H 1-12, M 1-59, no leading zero), 1 to 720 minutes'
    if "started" in inputs and not is_started(inputs["started"]):
        return "started must be a real date and time, with an offset from -14:00 to +14:00 if any, such as 2026-03-02T09:30:00.000+0100"
    if "comment" in inputs and not (isinstance(inputs["comment"], str) and len(inputs["comment"]) <= MAX_COMMENT):
        return f"comment must be a string of up to {MAX_COMMENT} characters"
    return None


def problem_of(call):
    """The reason the call is refused; None when it passes."""
    if not isinstance(call, dict):
        return "the hook input is not a JSON object"
    tool = call.get("tool_name")
    match = TOOL.fullmatch(tool) if isinstance(tool, str) else None
    if match is None or "atlassian" not in match.group(1).lower():
        return None
    tool_input = call.get("tool_input")
    if not isinstance(tool_input, dict) or not isinstance(tool_input.get("name"), str):
        return "cannot tell the operation: tool_input.name is missing"
    name = tool_input["name"]
    if "worklog" not in name.lower():
        return None
    extra = sorted(set(tool_input) - TOP_KEYS)
    if extra:
        return f"keys {', '.join(extra)} not allowed in a worklog call; only name, inputs and cloudId"
    inputs = tool_input.get("inputs")
    if not isinstance(inputs, dict):
        return "inputs must be an object"
    if name != ADD:
        return f"{name} is not allowed: only {ADD} adding a new worklog is"
    if "worklogId" in inputs:
        return "updating a worklog (worklogId) is not allowed: only adding a new one is"
    return problem_of_add(tool_input, inputs)


def main():
    try:
        call = json.load(sys.stdin)
    except (ValueError, UnicodeDecodeError) as error:
        print(f"jira-worklog-hook: the hook input is not JSON ({error})", file=sys.stderr)
        return 2
    reason = problem_of(call)
    if reason is not None:
        json.dump({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": f"Worklog guard: {reason}.",
            },
        }, sys.stdout)
        sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
