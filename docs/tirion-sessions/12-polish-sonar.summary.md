Both checks now pass when run on their own: `npm run typecheck` is clean, and `test/issueFlow.test.ts` passes (15 of 15).

The earlier typecheck failure was the test fake in that file missing the new `has` method, which I added. The full suite (346 of 346) ran before that one-line change and wasn't rerun.