Read `AGENTS.md`. Step 18 added `safeId`/`within`, but SonarQube's taint analysis still reports
`tssecurity:S8707` (path traversal) 3 times in `src/state/ledger.ts` (lines 23-26, `writeTextAtomic`).
The reported flow: source `src/cli.ts:140` (command-line args) → `--export` value (`cli.ts:167`,
`exportTo` at `cli.ts:472-475`) → `src/dashboard/server.ts:161-162` → `writeTextAtomic(path)` →
`mkdirSync/writeFileSync/renameSync`. SonarQube does not treat our `within()` helper as a sanitizer.

This is step 19. Remove the taint at the source, the way SonarQube recognises:
1. `dashboard --export <name>` no longer takes a path. Use only `path.basename(value)` of the
   argument, require it to match `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.html$` (else a clear CLI error),
   and always write to `exports/<name>` inside the repository (create the folder; add `exports/` to
   `.gitignore`). Do the `basename` + regex check in `cli.ts` right where the argument is parsed,
   and pass only the checked name on.
2. Check every other caller of `writeTextAtomic`/`writeJsonAtomic`: callers must pass constant
   paths (or paths built from constants + `safeId` values). If any other CLI value reaches them,
   apply the same basename + regex treatment at the CLI boundary.
3. Update the tests, `docs/SPEC.md` and the CLI usage text. Run `npm test`, `npm run typecheck`
   and `npm run test:coverage`, fix everything, and finish with a short summary.
