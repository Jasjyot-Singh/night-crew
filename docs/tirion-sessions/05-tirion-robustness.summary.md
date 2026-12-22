All four fixes are in. `npm run typecheck` is clean and `npm test` passes (171/171). I ran that outside the sandbox, because the git tests crash inside it when Git's bundled `sh.exe` starts. No live Tirion run was made.

1. **`tirion.env`:** `config.ts` validates it (default `{}`), and `runTirion` adds it on top of the secret-free environment. SPEC sections 2 and 5.5 are updated, along with 6.3, 7 and 8 for the changes below.
2. **Infrastructure failures:** these now throw `Tirion could not run: <error>`. This covers zero model steps, a binary that can't start, and a timeout with no diff. The attempt stays open, the call isn't counted against the budget, and the item resumes at the fix step.
3. **Error text:** failure reasons and log lines carry the first 300 characters of Tirion's error. `tirion_done` also logs `modelSteps` and `durationMs`.
4. **Early stop:** three such items in a row end the cycle and log `tirion_unavailable`.

Choices I made where the spec was open:
- **Timeout detection:** a run counts as timed out if the runner killed it or it lasted at least `timeoutSec`, since Tirion normally stops itself first.
- **Failed start:** there is no result to report, so it logs `step_error` and `item_error` but no `tirion_done`.
- **Night shift:** `tirion_unavailable` ends only the current cycle. `run` tries again at the next one.

Both checks now pass when run on their own: `npm run typecheck` exits 0, and `npm test` passes 171/171 tests in 18 files. The tests ran outside the sandbox, as before. The summary above stands unchanged.