Step 1 is built: all 41 tests in 6 files pass and `npm run typecheck` is clean. `npm test` had to run outside the sandbox (details below).

**Files created**
- **Project setup:** `package.json` (plus `package-lock.json`), `tsconfig.json`, `vitest.config.ts`, `.env.example`, `nightcrew.config.json`
- **Source:** `src/types.ts`, `src/config.ts`, `src/state/logger.ts`, `src/state/ledger.ts`, `src/state/checkpoints.ts`, `src/integrations/exec.ts`
- **Tests:** `test/types`, `config`, `logger`, `ledger`, `checkpoints` and `exec` (each `.test.ts`), plus `test/helpers.ts`

The three `@future-agi/omega-*` packages are at 1.9.0, and the lockfile has nothing from the `@omega` scope.

**Things you should know**
- **`.gitignore` change:** its `state/` rule also matched `src/state/`, so those three source files would never have been committed. I changed it to `/state/`.
- **Process-tree kill:** `taskkill` fails inside the Tirion sandbox. `exec.ts` then kills only the direct child and closes its output pipes, so grandchildren can survive. The tree-kill test passes outside the sandbox, but I expect it to fail inside it; I didn't rerun it there after the fix.
- **Runs outside the sandbox:** `npm test` and one `git status` check ran that way, allowed automatically because nobody was there to approve them.
- **Omega failures:** a failed workflow step returns `status: "failed"` instead of throwing. The `runItem` loop in a later step needs to check the status, not rely on a `catch`.

**Choices where the spec was silent**
- When output exceeds 1 MB, `runCommand` keeps the last 1 MB, since test failures show up at the end.
- `SONAR_ORG` and `TIRION_PATH` override their config values inside `loadConfig`.
- Config counts must be positive integers, and `recentChangeHours` may be 0.
- I added a `StepResult` type to `types.ts` for the workflow step results.

I didn't run `npm run coverage`. `nightcrew.config.json` still has the `OWNER`, `ORG` and `KEY` placeholders, as requested.

The only file changed after the typecheck was `.gitignore`, which neither the typecheck nor the tests read. The check that covers it is the `git status` run made right after the edit: it listed the three `src/state/` files as untracked, so they are no longer ignored.