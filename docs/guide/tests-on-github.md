# The whole test on GitHub's machines

A push to a branch `sf-tests/<a name>` of this repository runs the factory's whole test on twenty of
GitHub's machines at once, each with its own part of the test files. The workflow file is
[.github/workflows/whole-test.yml](../../.github/workflows/whole-test.yml). The factory pushes such
branches itself for a workspace that turns it on; you can also push one by hand.

## Turn it on for a workspace

In `workflows/<workspace>.yaml` in the settings folder (`~/.config/software-factory`), set `run_on` on
the action of the tests:

```yaml
schema_version: 1
extends: classic
bindings:
  actions:
    tests: {executor: command, handler: tests, settings: {run_on: github}}
```

- This line is your go for the temporary branches of this workspace: the factory then publishes a
  change before you approve its push. So it belongs in the workspace's own file only, and the shared
  file `_shared.yaml` cannot set it.
- `here`, or no line, runs the tests on this machine.
- A job that has started keeps the setting it started with.
- It needs the workflow engine: a job on the classic engine tests on this machine.
- The origin must be on `github.com`, and the repository must have the workflow file.

## What happens then

The jobs take turns on GitHub's machines: a job sends its tests only when no other job of the factory
tests there, whatever its workspace. The waiting job's Stream says `tests: waits for <job>, which tests
on GitHub first`. The jobs that wait have no order among themselves.
[`SF_TEST_LANE=off`](configuration.md#limits) turns the turns off.

At MR preparation the factory makes the change a commit, on the merge with the target where the
workspace has [`test_merged`](configuration.md#the-workspace-registry-workspacesjson). It pushes the
commit to a branch `sf-tests/<ticket>-<12 digits>`, waits for the run `Whole test`, takes its result
and deletes the branch. Meanwhile the test lane of this machine stays free. Then the next job has its
turn. In a workspace that lands its jobs by itself and tests on the merge, that job first waits for the
landing of the one before it, and then tests on a target that has its change. A failure goes back to the
Implementer as any test failure does, with the end of the failed step's log and the run's address.
The job's Stream links to the run, and `sf watch` shows its address.

GitHub never stops a job. The tests run on this machine all the same, and the Stream says why:

- before anything is pushed: when the step has hooks of its own, the job builds on another ticket, the
  change touches `.github` (it could change what the run does), the commit it stands on is not on
  origin, there is no token, the guard refuses the push, or GitHub does not answer the questions
  before it;
- when the push fails, GitHub starts no run within 3 minutes, or it gives no usable answer for
  5 minutes;
- when the run ends without a verdict on the change: a machine that could not be set up, a cancelled
  run, or one that took too long (below).

The merge check before `sf mr merge` and the e2e command always run on this machine.

## The token

The factory uses the token of the merge requests,
[`SF_GITHUB_TOKEN`](configuration.md#push-and-merge-request-providers). For a private repository it also
needs **Actions: read**. The push itself uses your own Git credentials, as every push does.

## What is published, and when

**In a public repository everybody can read the change before you approve its push.** A commit also stays
readable by its id after the branch is deleted, so nothing that was pushed can be taken back.

The guard reads the commits and the branch's name before the push, as at every push: for secrets in
every workspace, for the names on your private list in a [guarded](configuration.md#the-guard) one. LFS
files go along as at every push; a guarded workspace refuses them, and the tests then run here.

## What the workflow file must keep to

- It starts on a push to a branch `sf-tests/**`. Another workflow that starts on every push starts for
  these branches too: keep them out of it when it should not run for them.
- It may only read the repository, and it uses no secret: the code it runs is code nobody has
  approved yet, and the machines have the network. Never add a secret or a write permission to it.
- It runs the workspace's own `test_command`. The factory cannot compare the two: when you change one,
  change the other. Here every machine runs the whole test command, `npm run typecheck && npm test`, on
  its part of the test files ([`SF_TEST_PART`](configuration.md#for-running-the-tests)). The change
  passes when every machine passes.
- A step that only prepares the machine is named `Set up ...`. Its failure says nothing about the
  change; a failure of any other step, here `Tests`, does. Begin no other step's name with `Set up` or
  the word `Post`, and call none `Complete job`: GitHub names its own steps so, and the factory passes
  over them.
- It has at most 100 jobs.
- Its first step ends a part whose branch is gone, and a branch that is pushed again ends its older run
  (`concurrency`). So a run that the factory gave up does not keep the next one waiting.

## How long it takes

With twenty machines per run, one run takes all of GitHub's free machines, and a whole run ends after
about seven minutes. That is why the jobs take turns. A job's wait for its turn does not count toward
[`SF_TEST_TIMEOUT_MS`](configuration.md#limits), which begins when the run appears on GitHub. From then
on a wait for a machine counts: when another run has the machines, one you started
by hand or one of a job that was paused, aborted or gave it up, the parts of this one wait and take each
machine that gets free. A run that has no machine at all 20 minutes after the push is given up, and the
tests run on this machine, with their full time limit. The factory cancels no run on GitHub: one that it
gave up ends by itself.

## A branch that stayed behind

The factory deletes its branch at the end of every try. One stays only when the job's runner was killed
or GitHub refused the deletion. The ticket's next try deletes it. For a ticket without one, look
yourself, and delete it when no job of that ticket is testing:

```bash
git ls-remote origin 'refs/heads/sf-tests/*'
git push origin --delete sf-tests/<ticket>-<12 digits>
```

## Try it by hand

**Everybody can read a branch of a public repository**, and what was pushed once can be copied before
you delete it. In a [guarded workspace](configuration.md#the-guard), check the commits first (with
`--branch sf-tests/<a name>` the branch name too), and push only when there are no hits:

```bash
sf guard <workspace> <base>..<commit>            # for example origin/main..HEAD
git push origin <commit>:refs/heads/sf-tests/<a name>
```

A push of your own takes no turn: it starts at once, and shares the machines with the job that tests there
meanwhile. Look at the run `Whole test` under **Actions** on GitHub. When it has ended, delete the branch:

```bash
git push origin --delete sf-tests/<a name>
```

## Change the number of machines

In the workflow file, change the list `part: [1, 2, ...]` and the number after the `/` in
`SF_TEST_PART` together. With nine machines and ten parts, a tenth of the tests would run nowhere, so
a test in `factory/test/run-tests.test.ts` fails when the two differ.

## Renew the times

`factory/test/file-times.json` holds the processor seconds of the long test files, by name without
folder and extension: what the file and every process it starts use together. A file that is not in it
counts as 12 seconds. The times decide which part a file goes to and which files a run starts first. Old
times make the parts uneven; they never leave a file out.

The seconds on the clock are no measure for this: they depend on the files that run beside it. A file
that waits a lot costs a machine little, and one that keeps four cores busy fills it. Measure each file
in a control group of its own, in `factory/` after `npm run build`, on a machine that is not busy:

```bash
systemd-run --user --scope --quiet bash -c '
  node --test dist/test/<name>.test.js > /dev/null
  grep usage_usec "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/cpu.stat"'
```

The number is in millionths of a second. Write down each file of a minute and more, in whole seconds, and
remove the entries of the files that now take less.
