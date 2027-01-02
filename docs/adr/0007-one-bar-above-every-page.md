---
status: accepted
date: 2026-12-27
---

# One bar above every page of the dashboard, and fewer pages under it

The dashboard grew page by page. Home, the Board, Settings, Stats and New ticket had the top bar;
a job, a plan, Goals, Digest, Worklog and Workflow covered it, so the way from one page to another led
over the Board. Settings was one long page with an index of its parts. Home and the Board showed the
same cards twice. Goals and Stats answered one question, how the factory is doing, over two different
periods. The user tried a clickable prototype of another structure on 2026-12-27 and accepted it.

## Decision

- **One bar stands above every page**, always the same and in the same place. Its entries are links.
- **Settings is a menu**: Workspaces, Workflows, Skills, Digest settings and Worklog settings, each a page
  of its own.
- **Recurring findings opens from Stats.** Its address remains `#settings/checks`.
- **The Board says what waits for the user.** Needs you is divided by what they have to do: Answer,
  Decide, Review, In your checkout. The coordinator's open questions stand under Answer. Home goes.
- **Goals and Stats become one page, Stats**, over the last 6 or 12 weeks. The choice applies to
  everything on it but what has a span of its own, which the page says where it stands: the tiles
  compare this week with the last one, unusual jobs and review churn look at seven days, what a scan
  left out is said of the whole scan, and the calibration of budgets keeps the 90 days of ADR 0006. No
  number that either page showed goes away. What the records say of a removed workspace counts under
  All workspaces; such a workspace is no choice of its own.
- **The rules of the pages** stand in `factory/web/DESIGN.md`, "The pages and the top bar": which entry is
  marked, the keys of a menu, the focus after a change of page, unsaved changes, narrow windows, titles.
  They are part of this decision, and that file is where they change.

The four steps are each a whole dashboard. First the bar, with the Board's columns on a phone.
Then the pages of Settings, with the titles of Digest and Workflow. Then Goals and Stats as one
page. Last the Board without Home.

## Consequences

- An address that once worked keeps working. `#home` opens the Board, `#goals` Stats, `#settings/workflow`
  the Workflow page; `#skills` opens Skills as before.
- A new page gets one entry in the bar or in the menu, or belongs to a page that has one.
- The day in numbers stands on Stats and in the digest.
- Workflows opens the list of the registered workspaces and their workflows. The list leads to the
  settings of each workspace, to the shared settings, to the export of a workspace's own workflow, and to
  New ticket with a workflow chosen. The old addresses still open the settings. Every other workflow of
  the list has a page of its own with its steps and its file, to read. Import, a new workflow, its
  editing and its deletion are later pieces of work.

## Amendment 2027-01-02: Stats says whose the actions were

The user's decision. Stats counts messages, settled findings and accepts for each landed ticket, and calls them
“Your actions”. Nearly all of them come from the coordinating chat: of the 59 commands to this repository's jobs
between 27 December and 1 January one was the user's.

- **The number is called “Actions per landed ticket”.** What it counts stays the same.
- **It says how many were the user's and how many the coordinator's**, on the tile's line in the tables, in the
  chart, in the weeks and in a ticket. So every week shows whether the factory needs the coordinator less.
- **The factory records since 2026-12-24 who sent a command.** An action without such a record stands as “not
  recorded”.
- **Quick fixes are the one exception to “No number that either page showed goes away”.** Nobody can ask for one
  any more (ADR 0005, SF-755 to SF-761). They still count in the sums, and they are named only where there were
  some. “0 quick fixes” goes.
