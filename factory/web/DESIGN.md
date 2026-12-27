# Dashboard design rules

These rules hold for every change to `factory/web/` or `factory/static/`. Reviewers check a
change against them; a screen that breaks one is a finding.

## Colour and themes

- Light is the reference look: design and check every screen in light first.
- Dark must keep working: check that nothing becomes unreadable or invisible.
- Use the tokens in `factory/static/app.css` (`:root`). Before you introduce a new colour, define
  it as a token there, in light and in both dark blocks.

## Names before IDs

- Put the plain-language name first. Show technical IDs (step, job and workflow IDs) only behind
  a toggle or in the detail panel.
- Keep environment variable and setting names off the canvas.
- Show each setting in the detail panel with its current value for the selected workspace and
  where it is set (default, `workspaces.json`, environment).

## Who acts

- Mark who acts in a step with a small tag in the actor's colour: `--a-you` (the user),
  `--a-impl` (Implementer), `--a-claude` (Claude review), `--a-codex` (Codex gate) and
  `--a-factory` (the factory itself). ChatGPT uses `--ws-teal`.
- Mark the user's own steps so they stand out, for example with the prototype's ring dot.

## Sequences and layout

- Draw a sequence on one vertical rail, one step under the other. Do not repeat the steps in a
  second list below the graph.
- Put loop labels and limits in words next to the step they belong to, never floating apart from
  it.
- Show details in a side panel instead of adding columns.
- "Compare workspaces" on the Workflow screen is a table with a column for each workspace, by the
  owner's decision: the rules for the rail and against columns do not hold for it.
- At 1280 px wide, the page has no horizontal overflow and no clipped graph.

Label example:

- Good: "Findings go back to the Implementer, up to 8 rounds."
- Bad: "cap SF_MAX_ITERATIONS".

## Titles and missing data

- Give each page one plain-language title and a one-line lede under it. No long introduction.
- When data is missing, say what is missing and how to get it: the action, command or setting
  that fills it.
- Never fill a table with dashes, zeros and "unknown". Leave out the rows or columns that have no
  data, or replace the table with the message above.

## Board and job view

- The board stays a kanban.
- The job view stays full width, with one chronological stream and the job's files one click
  away.
- A job's tabs (Stream, Changes, Merge request) show at every width, from 360 px in one row. The line
  under the active tab lies on the header's lower edge.

## Process

- Start a large UI change with a clickable prototype, and wait for the user's approval before
  building it.
- Every dashboard change includes screenshots of each affected screen before it is ready.

## Review checklist

For the Workflow screen:

- Steps carry plain names; IDs only behind the toggle or in the detail panel.
- No environment variable or setting names on the canvas; settings show in the detail panel with
  value and source.
- One vertical rail; loop labels in words beside their step; nothing repeated below the graph.
- Actor tags in the actor tokens; the user's steps marked.
- "Compare workspaces": a table with a column for each workspace, without the rail and its actor tags;
  nothing scrolls sideways, with any number of workspaces.

For the Goals screen:

- One title and a one-line lede, no long introduction.
- No table full of dashes, zeros or "unknown"; missing data says what is missing and how to get it.
- No horizontal overflow at 1280 px.

For both: checked in light and in dark, and screenshots of each affected screen attached.
