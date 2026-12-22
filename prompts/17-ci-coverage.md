Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–16 are done. This is step 17 (milestone M7): the SonarQube
quality gate of THIS repository must pass on `main` with real test coverage. Today SonarQube Cloud
analyses it automatically, which cannot import coverage. Plan briefly, then build:

1. **Coverage**: add the dev dependency `@vitest/coverage-v8` (same major as `vitest`), configure
   coverage in `vitest.config.ts` (provider v8, reporters `text-summary` and `lcov`, include `src/**`,
   exclude `src/dashboard/page.html` and test helpers), and an npm script `test:coverage`. Run it
   and report the total.
2. **`sonar-project.properties`**: `sonar.organization=jasjyot-singh`,
   `sonar.projectKey=Jasjyot-Singh_night-crew`, `sonar.sources=src`, `sonar.tests=test`,
   `sonar.javascript.lcov.reportPaths=coverage/lcov.info`, exclusions for `docs/**`, `runs/**`,
   `reports/**`, `prompts/**`.
3. **`.github/workflows/ci.yml`** on push to `main` and on pull requests: Ubuntu, Node 24,
   `npm ci`, `npm run typecheck`, `npm run test:coverage`, then
   `SonarSource/sonarqube-scan-action@v5` with `SONAR_TOKEN` from secrets (checkout with
   `fetch-depth: 0`). Set `git config --global user.name/email` in the job before the tests (the git
   tests commit). Make every test pass on Linux too: look for Windows-only assumptions (paths,
   `taskkill`, `.exe`, line endings, `C:\` defaults) and guard or parameterise them; do not delete
   tests.
4. Raise coverage where it is weakest with meaningful tests (aim for 80%+ overall on new code;
   at least the CLI wiring and the dashboard server's error paths).

Then run `npm test`, `npm run test:coverage` and `npm run typecheck`, fix everything, and finish with
a short summary including the coverage total.
