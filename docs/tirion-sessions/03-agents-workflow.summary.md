Step 3 is built: the agents, the crash-safe workflow, the loop, the CLI and both hardening changes. `npm test` (148 tests) and `npm run typecheck` pass, and `node src/cli.ts status` runs. Nothing has run against real Tirion, SonarQube or GitHub, and `nightcrew.config.json` still has placeholder values.

The git tests can't run inside the sandbox because it blocks Git's `sh.exe`, so I ran the full suite outside it.

**Choices I made where the spec didn't settle things**
- **Secrets and Tirion:** `inheritEnv: true` can't remove variables, so secret ones reach Tirion as empty strings rather than being absent.
- **Dependencies:** worktrees can't see the clone's `node_modules`, so each worktree also gets its own install, then a reset to undo any lockfile rewrite.
- **Retries:** I added `feedback` to the ledger's `Attempt` type so a resumed attempt still knows why the last one failed.
- **Tirion errors:** a non-zero exit from Tirion counts as a failed attempt, and its partial changes are reset.
- **Stopping:** a `STOP` file or first signal stops after the current workflow step, and the item resumes there later.
- **Paths:** `index.js` in `testedPaths` matches only that file, not `index.jsx`.

**Before an overnight run**
- **GitHub login:** `git push` no longer sees `GITHUB_TOKEN`, so run `gh auth login` and `gh auth setup-git`, or set up another Git credential helper.
- **Ctrl+C on Windows:** it will probably also kill the running Tirion or test process, which would count as a failed attempt. I haven't tested this; use the `STOP` file for a clean stop.
- **`STOP` file:** it isn't deleted automatically, so remove it before the next run.
- **Gate timeouts:** as the spec says, a timeout uses up an attempt. The retry may then end in "no change made".

Both checks pass when run on their own: `npm test` exits 0 with 148 of 148 tests passing across 17 files (run outside the sandbox), and `npm run typecheck` exits 0.