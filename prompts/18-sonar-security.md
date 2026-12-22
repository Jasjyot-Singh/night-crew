Read `docs/SPEC.md` and `AGENTS.md`. Step 17 switched this repo to CI-based SonarQube analysis with
coverage (94.8% on new code). The deeper analysis found real issues that fail the quality gate. This is
step 18: fix them properly (no suppressions, no `NOSONAR`), with tests.

1. **`tssecurity:S8707` (vulnerability, x3) in `src/state/ledger.ts` lines 20, 22, 23** — "Path
   Traversal via faulty LLM-supplied CLI arguments". Values from the command line (for example
   `once --item <id>`, `report --since`, `dashboard --export <file>`, `--port`) and from external
   data (SonarQube rule keys and file paths become item ids, which become directory names under
   `state/checkpoints/` and `workspace/worktrees/`) reach file-system paths.
   - Add `src/state/safePath.ts`: `safeId(value)` accepts only `^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$`
     without `..` and throws `Unsafe id` otherwise; `within(root, ...parts)` resolves the path and
     throws unless it stays inside `root` (compare resolved, normalised, case-insensitive on
     Windows).
   - Use them wherever an id or argument becomes a path: checkpoint dirs, worktree dirs, the ledger /
     shift / memory / telegram state files (fixed names under `state/`), report files, the dashboard
     export target (must stay inside the repository or the `workspace/` folder; reject others), and
     validate `--item` at the CLI boundary with a clear error. `writeJsonAtomic` itself must refuse
     a target outside the allowed root.
   - Make sure the work-item id builder in the scout/triage code always produces ids that pass
     `safeId` (it already slugs rule and file; add a test with hostile file names such as
     `../../etc/passwd` and `a/..\\b`).
2. **`typescript:S2871` (bug) in `src/dashboard/server.ts:53`** — `sort()` without a compare
   function. Use an explicit comparator (`localeCompare` for strings, numeric for numbers).
3. Run the full suite, typecheck and coverage. Keep coverage at least where it is.

Then finish with a short summary.
