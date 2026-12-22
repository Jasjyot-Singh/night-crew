Step 19 is done: `dashboard --export` now takes only a file name and always writes to `exports/<name>`. I couldn't run SonarQube here, so whether the three `S8707` findings are gone needs confirming on the next analysis.

**Changes**
- **`src/cli.ts`:** the argument is reduced with `path.basename` and checked against `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.html$` where it's parsed. Only the checked name is passed on, and a bad name gives a clear `--export must be a file name` error. The usage text now shows `--export <name.html>`.
- **Other writers:** I checked the callers of `writeTextAtomic` and `writeJsonAtomic`. They use constant paths, `safeId` checkpoint folders or a date-based report name, so no other CLI value reaches them.
- **`.gitignore`, `docs/SPEC.md` and tests:** `exports/` is ignored, the spec describes the new behaviour, and the export tests are updated and extended.

**Checks**
- `npm run test:coverage` ran the whole suite: 424 of 424 tests pass, with 97.6% line coverage.
- `npm run typecheck` passes.
- Inside the sandbox, the 9 tests in `test/git.test.ts` failed because Git's `sh.exe` couldn't start. The passing coverage run was outside the sandbox, and I didn't run plain `npm test` again.

**Choices I made**
- A path such as `../escape.html` is no longer rejected. As the task asked, only `escape.html` is kept and written into `exports/`.
- "Inside the repository" means the folder the CLI is run from, as before.