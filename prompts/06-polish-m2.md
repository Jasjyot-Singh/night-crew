Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–5 are done and a live run took two real SonarQube
issues to ready pull requests (gate passed, 0 new issues), including a resume after a hard kill.
This is step 6: two fixes found in those live runs. Plan briefly, then build:

1. **Find the `gh` CLI reliably.** A run started from a terminal opened before the GitHub CLI was
   installed failed with `spawn gh ENOENT` when getting the token. Add `resolveGhPath(env, exists)`:
   `GH_PATH` env, then `gh` on PATH (check with `where`/`which` via `runCommand`, or just try it), then
   on Windows `C:\Program Files\GitHub CLI\gh.exe` and `%LOCALAPPDATA%\Programs\GitHub CLI\gh.exe`.
   Use it in `resolveGitHubToken`. If none works, throw a clear error: `GitHub CLI not found: install
   it or set GH_PATH / GITHUB_TOKEN`. Test it.
2. **Honest cost line.** The run uses Tirion through a Claude subscription (provider `claude_code`),
   so nothing is billed per call; Tirion's `estimated_usd_micros` is only an estimate. In the receipt
   and in the `tirion_done` log line, show `Tirion usage: est. $0.04 (subscription, not billed)` when
   `tirion.env.TIRION_BUILD_PROVIDER_PROFILE` is `claude_code`, otherwise `Tirion cost: est. $0.04`.
   Unknown cost shows `unknown`. Also add the `handover` step itself (with its time) to the receipt's
   step trail. Test it.

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
