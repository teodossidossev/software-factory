# Software Factory

Software Factory is a local tool that helps one developer carry several tickets at the same time
in their own Git repositories. You put the plan for a ticket in a Markdown Task file, and at the
end you look at the result. In between, the factory runs a coding agent, reviews its changes,
sends review findings back for fixes and tests the change. It prepares the merge request text and
hands the reviewed change over to your own checkout so you can inspect it before pushing.

This page describes what works today. Where the factory is going is in the
[vision](docs/VISION.md).

## Why it works this way

- **You make the decisions.** You plan the work and review the result. If the job needs a
  decision, it stops for you. You can ask for more changes or approve the push.
- **Review happens in separate sessions.** The Claude review and the Codex gate are independent,
  read-only reviewers from different vendors. The Codex gate reviews alone by default. You can
  request the Claude review with `review: claude`. When both run, the factory combines their
  findings into one fix round. If the gate is off, the Claude review runs on its own.
- **The factory runs the checks itself.** After a clean review, it runs the workspace's test
  command and then its end-to-end command, when configured. Failures can send the job back for
  fixes. The check results go into the merge request text.
- **Each job gets its own Git worktree.** The coding agent works in a sandbox there. The factory
  handles Git operations such as committing and pushing outside the sandbox.

## How a job flows

1. **Task file.** Describe the goal, the scope, and what the reviewers should check.
2. **Task check.** When a check is needed, a read-only session flags gaps, contradictions, and
   decisions left open in the plan.
3. **Implement.** Start the job. The agent makes the change in the job's worktree.
4. **Review.** The reviewers check the change against the Task file and the repository's rules.
5. **Fix rounds.** The factory adds blocker and major findings to the Task file. The agent
   works through them and the change goes back to review.
6. **Tests and end-to-end checks.** The factory runs the configured commands before marking
   the job ready.
7. **Merge request text.** The agent writes the title and description. The factory prepares
   one commit and rebases it onto the target branch.
8. **Hand-over.** By default, the factory checks out the job's branch in your checkout with
   uncommitted changes and a prefilled commit message. You review the result there.
   Only the factory's own workspace can be set to merge a ready change by itself (`auto_land` in
   [Configuration](docs/guide/configuration.md)).

## Quick start

1. **Clone and build.** Replace `REPOSITORY_URL` with this repository's clone URL.

   ```sh
   git clone 'REPOSITORY_URL' ~/work/software-factory
   cd ~/work/software-factory
   npm run setup
   ```

2. **Start the factory.** Run `npm start` in the clone and leave it running. It prints the
   dashboard URL and opens it in your browser if `xdg-open` can launch it. Run
   `npm run dashboard` in another terminal to open it again.
3. **Add a workspace.** Open **Workspaces** on the dashboard and enter a name and the path to
   a clean Git checkout with a fetchable `origin`. Select **Add workspace**, or run
   `npm run sf -- workspace add my-app --read ~/work/my-app` from the factory clone.
4. **Plan a ticket.** In **New ticket**, choose a workflow. For one with an Implementer, write the
   Task file on the ticket's page, use a connected planner, or take the plan from Jira if the
   workspace is set up for it. For one without an Implementer, fill in the goal and outcome and
   press **Create and start** to put it in the queue.
   [Planning a ticket](docs/guide/planning.md)
5. **Run a Task with an Implementer.** If the Task needs a check, wait for it to say `ready`.
   Press **Start** on the board. Review the handed-over changes in your checkout.
   Commit and push them yourself, or choose **Approve** to let the factory push.

Run `npm run sf -- smoke` to try the full flow on a temporary repository.
[What the smoke test does](docs/guide/install.md#check-that-it-works)

## Requirements

Use Linux with Node.js 24 or later, npm, Git, bubblewrap, and socat. Set your Git identity
and sign in to the coding agent's CLI. The gate and live smoke test also need a signed-in
review CLI. Pushing from the dashboard uses your Git credentials for `origin`.
The install guide lists the sign-in steps and agent skills, including `implement`.
[Full prerequisites](docs/guide/install.md#prerequisites)

## Where to read next

- [Vision](docs/VISION.md)
- [User guide](docs/guide/README.md)
- [Concepts](docs/guide/concepts.md)
- [Install](docs/guide/install.md)
- [Configuration](docs/guide/configuration.md)
- [Running jobs](docs/guide/running-jobs.md)
- [Review and merge](docs/guide/review-and-merge.md)
- [Trust model](docs/guide/trust-model.md)
- [When a job stops](docs/guide/when-a-job-stops.md)
- [Operations](docs/guide/operations.md)

## Status

This is a personal project in active development, used daily on real work. Issues and pull
requests are welcome, and replies may take time.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
