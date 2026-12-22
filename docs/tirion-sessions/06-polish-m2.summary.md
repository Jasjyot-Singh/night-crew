Both fixes are in. Typecheck passes, and all 184 tests pass across two runs: 176 in the full run, plus the 8 in `test/git.test.ts` rerun on their own. Those 8 failed at first because the sandbox blocked Git's `sh.exe`, so I reran that file outside the sandbox.

**Finding `gh`**
- `resolveGhPath` in `src/integrations/github.ts` checks `GH_PATH`, then `PATH`, then the two Windows install folders.
- `resolveGitHubToken` uses it. If `gh` isn't found, you get `GitHub CLI not found: install it or set GH_PATH / GITHUB_TOKEN`.

**Cost line**
- The receipt and the `tirion_done` log line now use your wording, depending on whether the provider is `claude_code`.
- The receipt's step trail now ends with `handover` and its time.

I also added `GH_PATH` to `.env.example` and updated `docs/SPEC.md` to match. I didn't do a live run.

**Choices I made**
- **Searching `PATH`:** I look through the `PATH` folders directly instead of running `where` or `which`. A `GH_PATH` that points to a missing file is skipped, and the next location is tried.
- **Unknown cost:** under a subscription it reads `Tirion usage: unknown (subscription, not billed)`. Otherwise it reads `Tirion cost: unknown`. The receipt now always shows this line.
- **Log format:** to print your wording exactly, log events have a new optional `message` field. It replaces the old `cost=$0.04` entry on `tirion_done`.