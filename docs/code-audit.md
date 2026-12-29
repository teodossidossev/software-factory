# Code audits

A workflow of one's own can read the whole code and end with a short list of drafts, from which a
person chooses (guide, [A workflow of your own](guide/planning.md#a-workflow-of-your-own)). This page keeps what such an
audit looked at and rejected, with the reason, so that the next one does not bring it back. A point
returns only when its reason no longer holds.

## 28 December 2026, commit 96da59f7

Five points became Tasks: SF-696 to SF-700. These were rejected:

| What was found | Where | Why it stays |
|---|---|---|
| The answer with the jobs is parsed several times | `factory/web/main.ts` | It is a small JSON in the browser. Nobody sees a difference. |
| Whether a job is merged is asked twice for one row of the board | `factory/src/dashboard-payloads.ts` | The second question is answered from the cache of the file system. When the two differ, the next answer puts it right. |
| The places of a flow are computed eight times in one validation | `factory/src/workflow-effective.ts` | The graphs are small and this happens only when a file is loaded. A change would touch the order of the messages in many checks. |
| The workspace is resolved four times in one pass of the merge request preparation | `factory/src/execution/mr-steps.ts` | It is three processes of Git, a few milliseconds. |
| The Task is read three times at Resume | `factory/src/execution/control.ts` | The time between the reads is milliseconds. A change would touch the signatures of several parts. |
| The result of an own step is checked twice | `factory/src/execution/own-step-recovery.ts` | Only during a recovery, which is rare. |
| Tests leave temporary folders behind | `factory/test/support/quick-fix-world.ts`, `factory/test/workflow-quick-fix.test.ts` | The factory runs the tests with a `/tmp` of their own, so nothing stays. |
| Every case with a page of its own makes a new Git repository | `factory/test/workflow-shared-page.test.ts` | It is about three processes a case, seconds of a file that takes almost five minutes. A shared repository would tie the cases together. |
| Two helpers of the tests have the same seven lines | `factory/test/support/quick-fix-world.ts`, `factory/test/support/change-request-world.ts` | The lines are stable, and neither file changes often. |
