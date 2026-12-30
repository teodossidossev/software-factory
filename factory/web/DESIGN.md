# Dashboard design rules

These rules hold for every change to `factory/web/` or `factory/static/`. Reviewers check a
change against them; a screen that breaks one is a finding.

The prototype that the owner approved on 30 December 2026 changes most pages. Its rules stand here before
their code: Changes comes with SF-732, the Board with SF-733 and SF-734, and the other pages follow one by
one, each with its own ticket. Until its ticket lands, a page keeps what it shows, and that is no finding.
The picture in such a ticket shows the approved look. What it shows is decided, its words too, apart from the
sample names, tickets and numbers. Where a decision of the ticket says something else than its picture, the
decision counts: the picture was drawn before the code was read.

## Colour and themes

- Light is the reference look: design and check every screen in light first.
- Dark must keep working: check that nothing becomes unreadable or invisible.
- Use the tokens in `factory/static/app.css` (`:root`). Before you introduce a new colour, define
  it as a token there, in light and in both dark blocks.

## Names before IDs

- Put the plain-language name first. Show technical IDs (step, job and workflow IDs) only behind a toggle or in the detail panel. In the question at a used-up edge cap, use the workflow's source and destination step IDs as the terminal does.
- Keep environment variable and setting names off the canvas.
- Show each setting in the detail panel with its current value for the selected workspace and
  where it is set (default, `workspaces.json`, environment).

## One word for one thing

- A ticket is what the user orders and follows. Its text is the plan, and who writes it is the planner. One turn of
  the Implementer with its reviews is a round, and one execution of a step or a check is a run. “Task” does not
  stand on a page, and “job” only where runs are counted or in the menu Job ▾. “Task file” stands only for the
  file on disk, for example in the question before Archive.
- A state has the word of the Board on every page: Draft, Waiting, Working, Answer, Decide, Review, In your
  checkout, Results, Landed.
- Codex reads a change in the “Codex check” and Claude in “Claude's review”.

## Who acts

- Mark who acts in a step with a small tag in the actor's colour: `--a-you` (the user),
  `--a-impl` (Implementer), `--a-claude` (Claude's review), `--a-codex` (Codex check) and
  `--a-factory` (the factory itself). ChatGPT uses `--ws-teal`.
- Mark the user's own steps so they stand out, for example with the prototype's ring dot.

## Sequences and layout

- Draw a sequence on one vertical rail, one step under the other. Do not repeat the steps in a
  second list below the graph.
- On Workflows, the job's own readers before Implement stand on the same rail. From SF-674 on the
  rail and their details say that they read the Task and the code before the Implementer begins, and
  what becomes of their comments: they go to the Implementer with the first prompt, or a comment
  that asks for a change stops the job.
- From SF-694 on the form adds, changes and removes such a reader as one after Implement: model,
  effort, what happens with its comments, and on or off where it is optional. It does not reorder
  readers.
- From SF-694 on “Add a step” stands on the rail at each place that the server offers, at the end
  of the readers there: right before Implement, and after Implement while the reviews are on. Its
  accessible name says which of the two. There is no question about the place.
- Put loop labels and limits in words next to the step they belong to, never floating apart from
  it.
- Show the details of a step in a panel beside the rail instead of adding columns. The text of a skill opens
  under its row in the table of Skills, which shows the skills in use at first.
- "Compare workspaces" on the Workflow screen is a table with a column for each workspace, by the
  owner's decision: the rules for the rail and against columns do not hold for it.
- At 1280 px wide, the page has no horizontal overflow and no clipped graph.

Label example:

- Good: "Findings go back to the Implementer, up to 8 rounds."
- Bad: "cap SF_MAX_ITERATIONS".

## Titles and missing data

- Give each page one plain-language title and a one-line lede under it. No long introduction. A job has its
  state beside the title in place of the lede.
- A page uses the window down to its lower edge.
- When data is missing, say what is missing and how to get it: the action, command or setting
  that fills it.
- Never fill a table with dashes, zeros and "unknown". Leave out the rows or columns that have no
  data, or replace the table with the message above.

## The pages and the top bar

- One top bar stands above every page, always in the same place: also above a job, a ticket and the
  New ticket form. A page adds no bar of its own and no "← Board" button.
- The bar leads to the Board, Stats, Digest, Worklog (while the daily worklog is on) and the menu
  Settings. Settings holds Workspaces, Workflows, Skills, Digest settings and
  Worklog settings. Each is a page of its own, and its second line in the menu says how it stands now.
- The second lines: "3 workspaces" at Workspaces and "In 3 workspaces" at Workflows, because each has
  its workflow ("None yet" at both without one), "7 in use" at Skills, the times or "Not scheduled" at
  Digest settings, "On, 8h a day" or "Off" at Worklog
  settings. Before the first read a line says "Loading…", after a failed one "Could not be read". A
  line that could not be read again keeps its last words, without a sign; the page behind it says when
  a read failed. Opening the menu reads the skills when no read has brought them yet; the
  other lines come with the live updates of the page.
- "Recurring findings" is a page under Stats: "Stats › Recurring findings". One line on Stats with their number
  opens it, and so does its old address `#settings/checks`. It shows the workspaces that have recurring kinds
  first, each kind with its evidence and what could catch it. The workspaces without one stand in one line, and
  one that could not be read says so. It covers all workspaces, whatever Stats has chosen.
- The entry of the open page is marked, also for a page that belongs to it: the Board for a job, a
  plan and an archived merge request, Stats for Recurring findings, Settings for every page that its menu
  holds.
- A menu opens with Enter, Space, Up and Down. Up and Down move in it, Home and End go to its ends,
  Escape closes it and gives the focus back, Tab and a click outside close it. It opens on its first
  entry, with Up on its last, and goes round at both ends. Choosing an entry closes the menu and
  puts the focus on the page's heading.
- The bar stays in sight: a panel of a page, the picture of a plan and a short message begin under it,
  and the bar's own menus lie over the page. Only what lies over the whole window, a file or a
  question, lies over the bar too. On a phone the Board scrolls with the window and the bar
  scrolls away with it. A page with its own scrolling keeps the bar in sight there too.
- While a question stands that wants its answer first, before a form is left or before a ticket's
  action, the bar and "Skip to the content" take no click and no key.
- A panel of a page closes when the page is left, also by Back. The settings of a workflow keep the step
  that is open in them, with what was typed there.
  The picture of a plan does not hold the focus yet: the plan's controls and the bar work beside it,
  and a plan that is opened again shows the picture that was open.
- A page has one link in the bar and one name. The name in the bar is the page's title. The
  browser's tab shows the count of what waits for the user, when something does, and then that name:
  "(3) Stats · Software Factory". For a job, a plan and an archived merge request the name is the
  ticket.
- The bar's links are real links with the page's address. An address that once worked keeps
  working: it opens its page, or the page that took over what stood there. A click that opens a new tab
  is the browser's: the page stays and nothing asks; on an entry of an open menu the menu stays open.
- A page of the first level has no crumbs. A page that belongs to another one has them from its
  parent down, in the bar's words: "Board › SF-12".
- The choice of a workspace stands in the bar only on pages that it filters. It offers the registered
  workspaces by their names alone. On the Board the search stands beside it: `/` goes to it and Escape
  clears it.
- Workflows opens at `#workflows` and follows the workspace choice of the bar. Above the list stand "New
  workflow" and "Import" once, with the workspace that they are for, and the link "Shared settings". That
  workspace is the one of the bar. While the bar shows all of them it is the first of the list, and another one can
  be chosen there without a change of the bar. Then come "Your own", the workflows of the user under their
  workspaces, and "Comes with the factory", where a workflow stands once with one description, the first that the
  list gives, and a link for each workspace that offers it. A workspace that describes it in other words has them
  beside its link.
- A row shows the workflow's name, its description, and the same mark of the default and the same reason as
  New ticket. A default opens its settings in that workspace. The other names open the page of that workflow. A
  workflow that can be used offers New ticket with that workflow chosen and the draft kept as on a choice by
  hand. What else its row can do stands behind "More": Export, Make default, Delete. One of these alone, in a
  row without New ticket, stands in the row itself. A workspace's own file can
  be exported, also when it fails its checks. An invalid name is plain text with no actions. On a phone the row
  stacks.
- `#workflow` and the addresses under it open the settings of a workspace's default and the shared
  settings. That page belongs to Workflows. It is called by what it holds, "Classic in garden-app" or
  "Shared settings", in its title, its crumbs, the browser's tab, the select of the narrow bar and every link to
  it. The entry Workflows is marked while it is open. The name follows the default that is saved, not one that
  waits to be saved. Before the default is known the name is "Default workflow in garden-app", and before a
  workspace is known "Workflow settings". Until a step is chosen, the panel beside the rail lists the steps where
  the user acts.
- `#workflows?ws=<workspace>&id=<id>` opens one workflow to read. That page belongs to Workflows too and
  changes nothing. Its title is the workflow's name, also in the browser's tab. Its crumbs are
  "Workflows › Symphony", and the select of the narrow bar shows that line. The workspace and the
  description stand under the title. The page shows the workflow's own steps as the settings of a default do,
  and the file as it is saved, also the file of a workflow that comes with the factory. The planning and
  what follows the merge are the same for every workflow of a workspace: they stand in its settings and
  not here. The first step is open on entry. Its details cannot be closed and name the step's ID. They
  say each value alone, because a complete file has every value itself. The values of an own file that
  holds only differences also say where they come from, in the words of the settings: “set in this
  file”, “set for this workspace”, “from the shared settings”, “from <name>” for an own workflow under
  them, “the factory's own”. A file
  that cannot be used opens at its text, with the reason that the list gives. A click on Steps or YAML
  makes an entry in the browser's history; Back and Forward between the two keep the selected step and
  read nothing again. The address of the default opens its workspace's settings. An address without a
  workspace or without an ID opens the list.
- An own workflow offers “Edit” on its page, also when its readable file fails a check. For an own
  default, “Edit this workflow” stands in the YAML view of its settings in place of the
  instruction to edit the file in the settings folder.
- `#workflows?ws=<ws>&id=<id>&mode=edit` opens the full page “Edit <workflow name>”. The
  workspace stands below the title. The tab uses the title and the crumbs and narrow bar say
  “Workflows › Edit <workflow name>”. Workflows stays marked.
- Focus the first crumb while the file is read. Focus the YAML field when it is ready if focus is
  still on the crumb. Back and Escape return to the opener, or to Workflows on a direct entry.
  Return focus to the opener if it is there, otherwise to the parent’s first crumb or heading.
  Browser Back and Forward follow history.
- The editor keeps drafts in the tab. Reload and close ask before unsaved text is lost. A browser
  reload reads the saved file again.
- Show “Reading the workflow file…”, “Checking the draft…” and “Saving…” while requests run. A
  failed read offers “Retry”. A file that cannot be edited here says why. A failed Check or Save
  keeps the text and names the fault. Only a fault in this file marks a line here.
- A conflict or unknown Save holds further saves and keeps the text. “Reload” changes to “Click
  again to discard”. The second click discards the draft and rereads the saved file. A confirmed
  Save stays in the editor and says what happens to running jobs and plan checks.
- “More” of a usable row other than the default offers “Make default”, but not of a workflow that starts
  from the default; its row says “Starts from the default”.
- “More” of a workflow of your own that is not the default offers “Delete”, also with a fault. The page of
  one workflow and the shared settings have none.
- One question, of either kind, opens in place under its row. It says what changes and that running
  jobs keep their steps. From SF-688 on it also names the waiting Tasks it concerns, from what the
  browser already has: up to five by ticket and title, then “and <n> more”. Drafts, Tasks with a job
  and Tasks whose workflow is unknown are left out.
- Focus the question. Cancel, “Keep it” and Escape close it and return focus to “More”. Leaving
  the list closes it. A write already sent runs to its result.
- Focus stays in its row when the list is read again, on the workflow’s name when the button is
  gone, and on the heading above it when the row is gone. A confirmed change says what happened and
  offers Undo. A tab has one Undo, for its last change of either kind in whatever workspace; its use
  takes it away, whatever the answer is.
- A refusal shows the server’s reason; a fault in the settings links to them in the
  YAML view. After a conflict or an unknown outcome the list is read again before another change of
  either kind.
- A factory workflow offers “New workflow from this” on its page or, for a factory default, in its settings.
- `#workflows?ws=<ws>&mode=new` opens “New workflow” and can carry `&from=<id>` for a factory
  starter. `#workflows?ws=<ws>&mode=import` opens “Import workflow”. Their titles also name their
  tabs. The workspace stands below the title and the crumbs and narrow bar read “Workflows ›
  <title>”.
- New puts “Workflow name” before “Start from” and focuses the name. Import focuses “Choose YAML
  file” and suggests the name from the filename. “Continue” opens the same YAML editor and focuses
  its text. Setup and editor share the address. Reload opens setup again after the unsaved text
  guard.
- “Start from” has the choices “Classic with code”, which is chosen at first, “Own steps without
  code” and “Copy a workflow”. From SF-683 on “The default, with your settings” stands before them
  and is chosen at first. With `from` the copy is chosen with that workflow of the factory; any
  other `from` is left out. The setup keeps nothing when it is left.
- A workspace has one unsaved New and one unsaved Import. Coming back to New or Import shows its
  text, whatever `from` says. “Start over” always stands there in place of Reload: the first click
  changes it to “Click again to discard”, the second opens the setup.
- Back, Escape and focus return follow the Edit rules. An unreadable list or copy offers “Retry”
  with setup kept. A name already in use is refused before editing. A name refused at Check or Save
  offers “Change name” and keeps the text. A confirmed creation whose text is on the screen takes
  the Edit address in the same history entry.
- Waiting counts the plans that wait, and Drafts has a count of its own. On a wide window the column is narrow
  while it shows nothing but the closed Drafts, and as wide as the others when there is a plan to show or when
  Drafts or Queue is open. The button of the queue says “Queue”, and why the queue is held. Open, it shows how
  many jobs run, which ticket is next, and the controls.
- A row of Waiting has only the buttons that move the plan on: Add to queue, Start now, Remove from queue. The
  row of a draft opens its plan, and in the row of a queued plan the ticket's number does. Archive stands on the
  plan's page. To delete a plan, archive it first: the search of the Board finds it in the archive, and there is
  Delete. When the archive cannot be read, the search shows none of its plans and says so with Retry.
- What waits for the user stands on the Board under Needs you, in groups named after what they have
  to do: Answer, Decide, Review, In your checkout. Answer holds every question: of the coordinator, of a
  planner, of a step of a workflow, at a used-up edge cap, and of the Implementer. A stop that the connected
  coordinator answers stands in "With the coordinator" under Working, after the running jobs and before the
  folded Paused. It counts with Working.
  Each of these groups shows the oldest first.
- A card of Needs you says who waits and since when, then the title, then the reason with the facts and one
  button at the right. The age has one unit: minutes, hours or days. The facts are the rounds, or the step of
  the workflow, the measured cost and the comments not sent yet. The button is named after the group: Answer,
  Decide, or Review, also in “In your checkout”; a completed job has Results. The code of an error stands on the
  job's page and not on the card.
- Jobs of one workspace that stopped with the same code and the same recorded message share one card in Decide:
  the headline of the stop once, how many tickets wait for the same thing, and a row for each ticket that opens
  its job. Each of them counts. A search that leaves one of them shows its own card.
- The card of a question at a used-up edge cap shows the whole question, and that of a step's question its first
  sentence; the whole stands on the job's page. Answer leads to Yes, No and the words box. Job ▾ keeps
  Restart… and Abort….
- A question's card says "The coordinator asks". A question whose time cannot be read says
  "waiting" in place of its age and comes after those with one. At the same time a question comes
  before a plan.
- An aborted job asks for a decision for seven days, the last moment included. After that it stands
  among the folded stopped ones. In a workspace that lands by itself the connected coordinator takes
  these aborts too, and every stop but those that only the user may decide.
- A plan whose planner waits for an answer has its card in Answer also beside the card of a failed,
  aborted or completed job of its ticket: they are two things, and each counts where it stands. Beside
  a job in any other state it has none, because that job's card stands for the ticket. So it is for
  any other plan.
- A redraw and a way back keep the focus on the same card, or on the same row of a card with several tickets: a job,
  a plan and a question are told apart, also when the job and the plan have the same ticket. A card that a redraw
  puts into a closed group gives the focus to that group's button. When the focused question goes, the Board's
  heading takes the focus.
- The coordinator's questions show under every workspace and every search: they are few, and one of them
  can hold up all the work. The count at Needs you says how much waits, "2 of 5" when a choice or a
  search hides some. The counts in the bar and in the browser's tab are always the whole. While the
  questions load, Needs you says "Loading coordinator questions…". After a failed read it says
  "Could not read the coordinator's questions." above the last good ones, which stay and count.
  Before their first answer the counts have the jobs and the plans alone.
- A question's card is a card like the others for the keys: `j` and `k` visit it, and Enter opens the
  chat where the coordinator asked, in a new tab, so that the Board stays where it was. Where there is
  no link that the factory accepts, the card says "Answer in the chat where the coordinator asked." and
  Enter does nothing.
- Stats shows the tiles, the open warnings, three charts, the folded tables, the watcher's cards, the line of
  Recurring findings and the tickets, in this order. Its head has the title, the period and when the numbers were
  read, and no other introduction.
- A tile is one number with one line under it. Four tiles compare this week so far with the last week up to
  the same day and time. Another stands before them, "Cost at API prices", for the chosen period and
  workspace. A sum in which a cost is missing begins with "At least". What Implement, the plan checks, the
  reviews with the own steps, and everything else cost stands in a table, which also says that what Codex
  did has no price and is not in the sum. This tile belongs to the tickets and is always there, so nothing
  moves when they come: until then it says that they are read, or that they could not be read; the Retry
  stands with the tickets.
- The count at Warnings is that of the open ones. Those of archived tickets stand folded and are counted
  apart. Without an open one there is no card, and the folded ones stand beside the tables.
- The tickets show their eight newest runs, then "Show all".
- Stats shows the watcher's proposals, then its explanations, between the tables and the tickets. The
  card “Proposals” has at most five, ordered by what they could have saved. Each says its number,
  its title, what it could have saved at most, its tickets, when its cause was last seen, what to
  change and where; its proof is closed at first and after each renewal, and one that the user
  opened stays open until then. The amount leaves out what would show as zero and says when a cost
  is not fully known, and each ticket of a workspace stands once. A ticket leads where it leads in
  the card of the explanations, to the run of the proof that began last, and leads nowhere when that
  run is gone. The last line says when the proposals were renewed, from how many jobs with a cause,
  by which model and at what cost. The card says that it is made from the jobs of the last 30 days
  and does not follow the chosen weeks. With a workspace chosen it shows the proposals that have a
  ticket of it, with their whole amounts, and says so. It comes in the same answer as the
  explanations, whose card alone says that the answer is awaited or did not come. Before the first
  answer it is not there, and after it the last one stays, also when the weeks or the workspace
  change. The card of the explanations, “Expensive and stopped tickets”, follows them. What the readings
  cost stands under its rows and, when both sums are known in full, its share of what those jobs
  cost. It has one closed row for each job: ticket, title, whether the job was expensive or had
  stopped, its cost and the first sentence of the explanation, or why there is none. A reading that
  failed counts in both sums. The newest ten show, then “Show all”. When the explanations are turned
  off, the card says so above what it has. It is a part of its own with its own Retry.
- An open proposal has the buttons “Yes” and “No”. Yes on a change that needs a ticket opens New ticket
  with the text filled in. On a setting, and for a workspace that plans in Jira, it opens a line under the
  proposal that says where the text goes, with “Copy” and “Done”. The answered ones stand below the open
  ones in the closed part “Answered 3”, the newest first, each as it was, with its answer, the day and,
  after a Yes, its ticket. A No has the button “Yes” there. The card counts the open ones, and both lists
  follow the chosen workspace. Without an open one there is no card of proposals: the closed part stands in
  the card of the explanations. After an answer the focus is on the title above the proposals, or on the
  closed part when no open one is left.
- Every other number stands in its table, which is closed at first; there the runs that completed
  without a change have a part of their own: their number, median time and cost over the period, and a
  table with the number of each week. The weeks and the jobs are read apart: each part shows when it
  comes and has a Retry of its own. The head says the time of each read once, and one time when both are the
  same. A part that could not be read again keeps what it showed, with the time of that read, and can still be
  used. The two days can
  differ around midnight, and nothing warns of that; when they fall in different weeks, the older part
  is read again by itself.
- "Reviews and checks" stands among these tables. A check without records in the
  period has no row in it; a line under the table names it. An own step beside the plan check is not
  named there, because without a record nothing says that it exists. The name of a check is a button
  that opens its numbers by the size of the Task and by week as rows under its own row. Nothing opens
  over the page.
- A page asks before it is left when unsaved changes would be lost. The texts of a merge request and
  of a workflow stay until the browser's tab is closed or loaded again, and only that asks. A form on
  Workspaces, Digest settings or Worklog settings has unsaved changes when its Save would send
  something, or would refuse what stands in it. A form that shows what it was opened with, filled
  with or saved last has none. "Discard unsaved settings?" offers "Keep editing" to stay and
  "Discard" to drop the changes and go on. What was already sent is saved; what waited behind it
  is dropped with the rest. Opening another form over one with changes asks the same.
  "Keep editing" puts the focus back on what was
  clicked or chosen, for an entry of a menu on the menu's button; where that is not in sight, on the
  form's first field.
- Digest settings is one form with one Save. While its schedule cannot be read, no Save starts, and what
  was typed stays. A workspace's form without changes stays open when its page is left; Discard closes it.
- After a change of page the focus is on the new page's title, or on its first crumb where it has
  crumbs. Two pages put it where the work starts: a job on the view that it opens, New ticket on its
  first field. The link that opened the page can name another place: a card's action, a part of a page.
  A way back (Escape, a crumb, the browser's Back) goes to the card that opened the page while the Board
  shows it; the entry Board in the bar goes to the Board's title. The
  first tab stop of every page, "Skip to the content", leads to the title or the crumb. A choice in the
  select of the narrow bar leaves the focus on the select, because an arrow key can be a choice there;
  The list of Workflows takes it to its title.
- Escape closes what is open first: a menu, a panel, a job's view. The last Escape leads to the
  Board, from the New ticket form to the page where it was opened.
- Below 1100 px the bar shows the pages as one select in the bar's order, with the settings pages
  as a group at its end.
  A page that is no entry of its own, such as "Board › SF-12" or "New ticket", stands in it as a line
  that cannot be chosen, so that every entry can. The Worklog's address opens its page also while the
  daily worklog is off or not read yet: then it is such a line, and no entry of the bar is marked.
  An entry that goes while it has the focus gives it to Settings.
- The Board opens first. An empty hash and `#home` open `#board` in the same history entry.

## Worklog and Digest

- Days of the Worklog have the same cause when their saved reason and their saved log are the same. They are told
  once: one card with the days, the cause and what to do, and the log folded. The cause is the last line of the
  log that says something. The card knows one of them, a server that needs a sign-in, and says how to sign in.
- That card can run all of these days again or dismiss them together, or do either with the chosen day alone.
  Dismiss asks for a reason. The factory runs the days one after the other, also when the page is left, and a day
  whose turn has not come yet says so in the list. While a run is at work or a day waits for its turn, no other run
  starts from the page. A day that is no longer failed when its turn comes is left alone. So is one that is too old
  for a run. The factory keeps the days that wait in memory. After its restart, and when it cannot begin the next
  day, for example because the Worklog is off, they are failed days as before. A day whose command does not start has
  failed, and the next one runs. What became of a day stands at the day itself.
- A failed day shows its table and its other cards only when they have something in them.
- In the Digest the key of a ticket is a link where its page is known, and a row that leads to one place opens
  from everywhere on it. What did not fit into the Digest stands folded at its end, in plain words. A read that
  failed stays in sight. The row of the Worklog says “Open Worklog”.

## New ticket and the page of a plan

- The usual form of New ticket fits one window of 1280 × 900. Its buttons stay in sight at the lower edge while
  the fields scroll.
- The workflows and the planners are rows of short choices, and only the chosen one is described. One workflow
  that is the only one stands as plain text. A workflow that cannot be used says why.
- The hint of the key says “This is the next free one.” while the suggested key stands in the field, otherwise how
  a key looks.
- What follows is explained once, under “What happens next”, with one link that has the name of the page it opens.
- The page of a plan has its steps in one row at the head, in the Board's words: Draft, Checked, Waiting, Working.
  “Add to queue” and “Remove from queue” stand at Waiting. The saved points stand in the head.
- The page of a draft begins with one card: how the plan stands and what moves it on. What cannot be done yet is
  not offered. “It is ready: check it” ends the draft, as taking its mark out of the text does, and asks for the
  plan check.
- The card of the screenshots has one place to choose, paste and drop, and one line with the limits.

## Board and job view

- The board stays a kanban.
- A check of older inputs is stale. The Board and the ticket use this one word for it from their next
  read on, and the ticket offers Check again.
- A queued plan that only a person can move on (its reason begins with “plan needs you: ”) says so in the
  ticket's Plan check card, from SF-708 on: “The plan needs you: …” with that reason, then how it moves on,
  by a changed text or Start now, and not by an answer alone. The sentence takes the place of the one on
  the plan's start. A required approval, a draft and a running check go before it, a stale check after it.
- The head of a job has three rows and stays in sight: the ticket behind its crumb with the title, the state and
  Job ▾; the steps; the tabs with the facts. A step that is switched off has no cell, and a condition stands only
  in the cell of a step that is still to come. A job that waits for the user says how long it waits, one that ended
  how long ago, and both how long they took.
- The job view stays full width with one chronological Stream. All that stands between the head and the row for
  messages scrolls as one page. It opens at its end while the job works, at the decision when the job waits for
  one, otherwise at the top. A reader who scrolled away keeps the place, and a button “New entries” leads to what
  came since. The opening is the first time that the Stream is seen. Going to another tab and back keeps the
  place, also at the end, and what came meanwhile stands behind the button. When the record could not be read,
  what comes afterwards counts as new. The row for messages is one line at the lower edge and opens for writing.
  What the reader does first, a scroll, a key or a click into a field, cancels the move at the opening. Below
  768 px only the first row of the head and the tabs stay in sight on the Stream, and the steps and the facts
  scroll away with the record. Changes and Merge request keep the whole head in sight at that width.
- The Stream shows the work, the decisions and the outcomes. What the factory notes for itself shows only with
  “Show everything”: the tools and their output, tokens, sessions, lists of skills, notifications and plain
  changes of state.
- A step's files stand under its own visit in the Stream and with its latest result, also when that visit asks for
  changes.
- A stopped job has one card at the end of the Stream that holds the decision: what happened, the choices with
  what each does, and a field for words where the stop takes words. What has to be done on the factory's machine
  first stands before the button that goes on. The factory's message stands folded in the card with its code. There
  is no second sentence and no second row of buttons at the lower edge; while the card is out of sight, a link
  leads back to it. A stop of the past is only to read.
- A question that asks which drafts of a step to take shows them in its card, each with a tick. The button says
  what is chosen, and words are optional. Where the drafts cannot be read, the card has the whole question, Yes, No
  and the words.
- A finished workflow without an Implementer opens at its result: what its last step found, with its comments and
  files, then the earlier steps folded. The kind of a comment is a tag. Such a workflow has no tabs, because it has
  no changes and no merge request. Between the result and the folded steps each other step with comments has one
  line, “Usability: 3 comments”. It is a link that opens the steps and leads to that visit, and plain text while
  the Stream does not have the visit.
- A job that is ready has one row at the lower edge: “Review”, “Review the merge request”, “Ask for a
  change” and “Hand over to my checkout”, with the reason beside it when the hand-over did not happen. The action
  that the workspace prefers is the primary one; while its hand-over cannot be used, the review is. The row stays on
  one line at every width. The state and the three buttons keep their whole words, and a reason that is too long
  ends with “…” there and stands whole beside the hand-over on Merge request. On a phone the reason is not cut and
  the row scrolls sideways by itself. The cell “Merge request” is a link while it is the present step.
- A question in the Actions of the merge request stands alone there. “Open merge request” has this name on the
  button, in the question and in its answer. “Archive as merged…” asks first and says what goes.
- Job ▾ holds what is no answer to the present state: the planning chat and its link, Restart…, Abort….
- Reviews and Rounds are closed parts above the Stream, in one row with its switches where they fit. Their names say
  how much they hold: “Reviews (4)”, “Rounds (2), 1 stop”. Open, Rounds has one table with the cause and the cost of
  each round, “not known” where the records do not say the cause, and one list of the stops with their waits. An
  explanation of the watcher stands at its top and opens the part when the job is opened. A reading that failed says
  there why and opens nothing. It shows the summary, then each claim with its kind, its quote and the round and time
  of the quote, then who read it, after which round and for how much. A claim that is a guess says so. The same
  stands in the opened row of Stats. A redraw of the same job keeps what the user chose.
- A job that is far above the usual before its end says so in one line: on its page above the Stream, in sight
  without a click, and on its card under the state, also in a folded group. The line is “Out of the usual for its
  size: $64.10 so far (usual $19.00) · 4 your message, 2 review findings”. It names each measure that is far above,
  the cost, then the rounds, then the Codex gate tokens, and after them what began the later rounds, the greatest
  number first. It says “for its workspace” when the job was compared with jobs of every size. “so far” stands
  beside the cost of a job that works, and “at least” before one that is not fully known. It is words and not only a
  colour, and it goes when the job ends.
- A step's picture uses the Task picture's thumbnail and size limit and opens in a new tab, as the
  evidence of the job page does. Sound uses the browser's named player. Text starts closed and opens
  as plain text, with a word when some was left out. A file that is there has Download beside its
  name. A file that is gone keeps its name and says so, in every place, until the job's page is
  opened again. A file that cannot be read for another reason says that and keeps its controls; when
  the page could not learn what the file is, it offers Download and Try again. When the page draws
  them again while the job runs, a sound plays on, opened text stays open and a download goes on.
  All of it ends when another job, another run of the ticket or another page is opened.
- The Board is the parent of the archived run's page. Its address keeps the `/mr` ending.
- A run of own steps alone has the heading “<ticket>: results of an archived run”. Its latest step
  results are open in workflow order, with the job page's file controls. The page offers reading and
  downloading; it has no job actions and no message box.
- The row of steps names the exit code of a command that failed. Exit code 0 is no reason for a
  failure: a command that did not write its file says only that it failed there, and its result
  says why.
- After Archive of a completed job the message says that its results stay in Stats, under Tickets. The
  page of results does not open by itself.
- A failed read of an archived run's page offers “Retry”. Leaving the page drops late reads and the
  state of its files.
- Stats → Tickets has a “View results” link on each archived completed row, for that row's run. A saved
  address opens the run also after its row has left the period.
- At a stop of a step after Implement the headline, on the Board and in the card of the decision, says what
  happened: “<Name> could not run”, “The answer of <Name> is saved” or “<n> changes were not sent”. The sentence of
  that card is the last line of the server's message, which tells what Retry review and a message do there. The
  button has the name that the sentence uses, “Retry review”.
- The Stream and the results name Codex on a step that it read, and show the tokens it reported,
  also after a failure. Tokens that it did not report and dollars are left out.
- The steps of a workflow without an Implementer stand in one row above the Stream, also after its
  end, and the own steps before Implement stand there until the hand-over, by the owner's decision
  of 2026-12-27: the rule for the vertical rail holds for the Workflow screen. After the hand-over
  their results stay in “Workflow steps” above Round 1. The row holds 7 cells from 1160 px on, 5
  from 768 px, otherwise 3. A longer workflow is folded around the step in place, or after its end
  around the last step with a visit, the first when none had one. What is hidden at an end takes one
  cell that counts it (“2 earlier”, “14 more”). The middle step always shows, then the one before
  it, then up to three after it, as many as fit; a cell that stays free stays free. A button shows
  every step and folds them again.
- Changes shows the changed files as one tree by folder beside the diff. There is no list without folders, and
  the tree keeps one width: the full path of a file stands in the hint of its row and above the diff.
- The tabs of a job with an Implementer (Stream, Changes, Merge request) show at every width, from 360 px in one row. The line under the
  active tab lies on the head's lower edge.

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

For the weekly delivery on Stats:

- One title with the period and the time of the reads beside it, no introduction.
- No table full of dashes, zeros or "unknown"; missing data says what is missing and how to get it.
- No horizontal overflow at 1280 px.

For both: checked in light and in dark, and screenshots of each affected screen attached.
