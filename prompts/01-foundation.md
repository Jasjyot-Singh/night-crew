Read `docs/SPEC.md` and `AGENTS.md` first. We are building Night Crew step by step; this is step 1.

Plan briefly, then build:

1. Project scaffold: `package.json` (name `night-crew`, `"type": "module"`, `"engines": { "node": ">=22.18" }`,
   the scripts from SPEC section 8), `tsconfig.json` (SPEC section 0), `vitest.config.ts`
   (coverage provider v8, reporters text + lcov, include `src/**`), `.env.example` (SPEC section 2,
   placeholder values only), `nightcrew.config.json` (SPEC section 2 example, keep the placeholders).
   Install the runtime dependencies `@future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory`
   and the dev dependencies `vitest @vitest/coverage-v8 typescript @types/node` with npm.
2. `src/types.ts` (SPEC section 3) including the `itemId(rule, file)` and `branchFor(id)` helpers.
3. `src/config.ts` (SPEC section 2): `loadConfig(path?, env?)` validates every field and throws an
   error naming the bad field.
4. `src/state/logger.ts`, `src/state/ledger.ts`, `src/state/checkpoints.ts` (SPEC section 4).
   For checkpoints, follow the cookbook 39 saver pattern: on a `workflow.checkpointed` event write
   `checkpoint.json` through a `.tmp` file + rename, and append to `checkpoints.jsonl`.
5. `src/integrations/exec.ts` (SPEC section 5.1).
6. Vitest tests for every module above in `test/` (use temp directories; inject `now` for dates).

Then run `npm test` and `npm run typecheck`, fix everything that fails, and finish with a short
summary of the files you created and the test results.
