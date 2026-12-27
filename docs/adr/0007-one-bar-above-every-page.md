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

It comes in four steps, each a whole dashboard: the bar, with the Board's columns on a phone; the pages
of Settings, with the titles of Digest and Workflow; Goals and Stats as one page; the Board without Home.
What a later step brings stays as it is until then.

## Consequences

- An address that once worked keeps working. `#home` will open the Board, `#goals` Stats, `#settings/workflow`
  the Workflow page; `#skills` opens Skills as before.
- A new page gets one entry in the bar or in the menu, or belongs to a page that has one.
- What only Home showed goes to the Board or away: the day in numbers stands on Stats and in the digest.
- The list of workflows with export, import and delete is another piece of work. Until it comes, Workflows
  opens the page that shows one workspace's workflow.
