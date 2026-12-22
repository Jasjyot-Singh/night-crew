Step 10 is built: the two-way Telegram bot, the overnight safety features and the Shift Memory migration. `npm run typecheck` is clean and `npm test` passes (325 tests in 27 files). I ran the final tests outside the sandbox, because the existing git tests can't push to their temp repos inside it.

**What was built**
- **Bot:** approve/reject buttons on the ready-PR alert, the owner commands and the standalone `bot` command (`src/integrations/telegramBot.ts`).
- **Restarts:** `state/shift.json` carries a shift across restarts, and `run --new` starts a fresh one.
- **Log pushes:** `runs/` and `reports/` are committed and pushed every 60 minutes and at shift end.
- **Supervisor:** `scripts/night.ps1`.
- **Memory:** the fallback file is migrated into the real store when symlinks work. They don't on this machine right now, so it will log `memory_backend=fallback` unless you turn on Developer Mode.
- `docs/SPEC.md`, `.env.example` and the CLI usage text are updated.

**Not tried live:** nothing has talked to real Telegram or GitHub, or pushed logs. `night.ps1` was only syntax-checked. Before leaving it unattended, check `/status`, one button press and one log push.

**Choices I made where the spec didn't say**
- A PR with no check runs at all counts as "not green".
- The bot only approves or rejects PRs that are in the ledger.
- The update offset is saved before an update is handled. A crash mid-action can drop that action but never repeats it.
- Merged and rejected items are never queued again and still appear in the morning report.
- A `reports/` folder with no files is left out of the log commit.
- Don't run `bot` alongside `run` or `once`: they already poll, and Telegram allows only one poller.

**Watch out for**
- `/stop` leaves the `STOP` file behind, so delete it before the next shift.
- `/pause` survives restarts until you send `/resume`.

Both checks pass on the current files: `npm run typecheck` is clean and `npm test` passes all 325 tests in 27 files. The test run was outside the sandbox again, for the same git-test reason.