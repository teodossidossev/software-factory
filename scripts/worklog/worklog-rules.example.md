---
atlassian_server: atlassian
calendar_tool: mcp__claude_ai_Google_Calendar__list_events
projects: [ABC, XYZ]
---
# Worklog rules

Copy this file to `worklog-rules.md` in the factory's config dir (`$SF_CONFIG_DIR`, by default
`~/.config/software-factory/worklog-rules.md`) and make it yours, or let "Learn my rules" draft it.
The proposal script reads it every day; it never writes it.

The front matter above is optional. Its keys:

- `atlassian_server`: the name of your Atlassian MCP server in Claude Code (default `atlassian`).
- `calendar_tool`: the full name of your calendar's tool that lists or searches events (default
  `mcp__claude_ai_Google_Calendar__list_events`). The part after `mcp__<server>__` must say it
  reads and not say it writes: a word such as `list`, `search`, `get` or `read`, and no write word
  such as `create`, `update`, `delete` or `respond`; the guide lists them all. The scripts judge
  only the name, so name a tool that only reads.
- `projects`: the Jira project prefixes that count as tickets. Without it, every key such as
  `ABC-12` counts, except a few that are not tickets (`UTF-8`, `SHA-256` and the like).

## Daily target

- A working day is 8h.
- A half day off is 4h.
- A day off is not logged.

## Meetings

- "Team daily" goes to ABC-2, 15m.
- Every other meeting goes to ABC-1, for the time it took.
- "Lunch" is never logged.
- Declined meetings are never logged.

## Work

- Time goes to the tickets I worked on, split by their activity.
- Test runs count toward the ticket they were run for.
- The factory's own work is never logged.
- Tickets of other projects than ABC and XYZ are never logged.
