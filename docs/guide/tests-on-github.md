# The whole test on GitHub's machines

A push to a branch `sf-tests/<a name>` of this repository runs the factory's whole test on ten of
GitHub's machines at once, each with its own part of the test files. The workflow file is
[.github/workflows/whole-test.yml](../../.github/workflows/whole-test.yml). The factory does not push
such branches itself: you push one by hand.

## What the workflow keeps to

- It starts only on a push to a branch `sf-tests/**`.
- It may only read the repository, and it uses no secret: the code it runs is code nobody has
  approved yet. Never add a secret or a write permission to it.
- Every machine runs the whole test command, `npm run typecheck && npm test`, on its part of the test
  files ([`SF_TEST_PART`](configuration.md#for-running-the-tests)). The change passes when every
  machine passes.
- A step that only prepares the machine is named `Set up ...`. Its failure says nothing about the
  change; a failure of the step `Tests` does.

## Try it by hand

**Everybody can read a branch of a public repository**, and what was pushed once can be copied before
you delete it. In a [guarded workspace](configuration.md#the-guard), check the commits first (with
`--branch sf-tests/<a name>` the branch name too), and push only when there are no hits:

```bash
sf guard <workspace> <base>..<commit>            # for example origin/main..HEAD
git push origin <commit>:refs/heads/sf-tests/<a name>
```

Look at the run `Whole test` under **Actions** on GitHub. When it has ended, delete the branch:

```bash
git push origin --delete sf-tests/<a name>
```

## Change the number of machines

In the workflow file, change the list `part: [1, 2, ...]` and the number after the `/` in
`SF_TEST_PART` together. With nine machines and ten parts, a tenth of the tests would run nowhere, so
a test in `factory/test/run-tests.test.ts` fails when the two differ.

## Renew the times

`factory/test/file-times.json` holds the seconds of the long test files, by name without folder and
extension; a file that is not in it counts as 12 seconds. The times decide which part a file goes to
and which files a run starts first. Old times make the parts uneven; they never leave a file out.

Take them from a whole run, from the step `Tests` of every machine: the line
`run-tests: dist/test/<name>.test.js (exit 0, 75.2 s)` gives the time of one file. Write down each file
of a minute and more, in whole seconds, and remove the entries of the files that now take less.
