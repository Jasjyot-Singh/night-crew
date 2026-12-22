Step 18 is done: both findings are fixed with no suppressions or `NOSONAR`. Typecheck passes and all 412 tests pass. I couldn't run SonarQube here, so the next CI analysis still has to confirm the quality gate clears.

**Path traversal (`S8707`)**
- The new `src/state/safePath.ts` provides `safeId` and `within`. They cover checkpoint and worktree directories, state files, reports, `--item`, `--export` and the drill's write to a Sonar-supplied file path.
- `writeTextAtomic`, and so `writeJsonAtomic`, now refuses targets outside the allowed root, which defaults to the current working directory.
- The work-item id builder now cleans the rule key as well as the file name; ids for normal rules are unchanged.

**Sort bug (`S2871`):** `server.ts` now sorts rule names with `localeCompare`.

**Coverage, before → after**

| Measure | Before | After |
|---|---|---|
| Lines | 97.55% | 97.57% |
| Branches | 90.77% | 90.82% |
| Statements | 96.29% | 96.33% |
| Functions | 93.44% | 93.51% |

**Things to know**
- **Sonar recognition:** the analyser may not recognise `within` as a sanitiser because the check sits in a helper and ignores case on Windows. If `S8707` is still reported, that function is the place to adjust.
- **Running from the repo root:** the "repository" is taken to be the current working directory, so `--export` and all writes are limited to it.
- **Test changes:** tests that write files now run inside their temp directory, using a new `useTempCwd` helper. One CLI test now expects an absolute checkpoint path.
- **Sandbox:** `test/git.test.ts` fails inside the sandbox because it can't push to a local temp repository, even before my change. I ran the full suite outside the sandbox.

I didn't commit anything.

I re-ran both checks on their own and both exited 0. Typecheck is clean, and all 412 tests in 33 files pass with the same coverage figures I reported above.