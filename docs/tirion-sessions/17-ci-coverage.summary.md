Step 17 is built. `npm test` (401 passed), `npm run typecheck` and `npm run test:coverage` all passed locally on Windows. **Total coverage is 97.55% of lines** (96.29% statements, 90.77% branches, 93.44% functions).

- **Coverage:** `@vitest/coverage-v8` was already installed, at the same major as `vitest`. I set the reporters to `text-summary` and `lcov`, excluded `page.html`, and renamed the `coverage` script to `test:coverage`.
- **Sonar and CI:** I added `sonar-project.properties` and `.github/workflows/ci.yml`.
- **Tests:** the new `test/cliWiring.test.ts` takes `cli.ts` from about 34% to 98% of lines. I also added dashboard error-path tests, and `server.ts` now has every line covered.

**Before the gate can pass on GitHub:**
1. In SonarQube Cloud, turn off **Automatic Analysis** for `Jasjyot-Singh_night-crew` (Administration → Analysis Method). Otherwise the CI scan fails.
2. Add `SONAR_TOKEN` to the repository's Actions secrets.
3. Commit and push. I haven't, as `AGENTS.md` requires.

**Not verified:**
- **Linux:** I couldn't run the tests there, because Docker isn't running and WSL access was denied. Reading through the likely Windows assumptions, I found none that needed a guard, so the first CI run is the real check.
- **Workflow and quality gate:** neither has run yet.

**Choices I made:**
- I added `sonar.coverage.exclusions=src/dashboard/page.html`, so Sonar ignores the same file Vitest does.
- The git tests only pass here outside the command sandbox, which blocks Git for Windows' `sh.exe`, so I ran the full suite outside it.

I re-ran the checks on the final files, and both passed: `npm run typecheck` is clean, and `npm run test:coverage` ran 401 tests with no failures. Line coverage is still 97.55%.