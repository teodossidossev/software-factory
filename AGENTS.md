# Software Factory

If you are the coordinating session in the user's terminal (you write Task files, start factory
jobs, open and merge pull requests), read [docs/runbooks/coordinator.md](docs/runbooks/coordinator.md)
first: it holds the user's working rules.

If you are a factory job (Implementer, Claude review, Codex gate, Task check), ignore that runbook
and follow `factory/HANDBOOK.md` and your Task file.

Any job that changes `factory/web/` or `factory/static/` follows the dashboard design rules in
[factory/web/DESIGN.md](factory/web/DESIGN.md).

## The factory's code

A module of the factory aims to stay under 600 lines. `npm test` runs `check-code`: it warns
past 600 lines (or past a listed module's count in `code-size.json`) and fails past 800 (or
past that count plus 100). A module within those limits is not a fix item for its size; a
split may be a nit.

The dashboard's page code is TypeScript in `factory/web/`; no
script lives in `factory/static/`. It is strict, with no `any`, and each file is a global classic
script, with no `import` or `export`. A new page file goes into `DASHBOARD_SCRIPTS`
(`factory/src/dashboard.ts`), in its load order, and gets its `<script>` in `dashboard.html`.
A payload type of `factory/web/types.d.ts` copies the server's; a new one gets its check in
`factory/test/web-types/check.ts`, or a `PAGE_ONLY` entry with its reason when no server value
carries it (`npm run typecheck` and `npm test` fail otherwise).

Comments in the factory's code describe what the code does now and why, not its history: no
ticket numbers and no "now", "no longer" or "since" about earlier versions. The ticket lives in
the commit and the Task file. `npm run check-code` (part of `npm test`) fails on a comment in
`factory/src/` or `factory/web/` that cites `SF-` and a number.

A `catch` without a binding (`catch {`) in `factory/src/` or `factory/web/` carries, on the `catch`
line itself, why any failure there is fine: `} catch { // missing or not JSON: the job has no record`.
It names the failure it expects and what follows; never a bare "ignore" or "best effort".
`npm run check-code` fails on one without it, naming the file and line; a `catch (error) {` is not
affected.
