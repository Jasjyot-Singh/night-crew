# Working in this repo

- The spec is `docs/SPEC.md`. Follow it exactly; if something is ambiguous, choose the simplest
  option that satisfies the spec and note it in your final message.
- TypeScript runs directly on Node 22.18+ (`node src/cli.ts`): erasable syntax only, `.ts`
  extensions in local imports, ESM.
- Import Omega from `@future-agi/omega-core` / `@future-agi/omega-sdk` / `@future-agi/omega-memory`.
  Never install anything from the `@omega` scope.
- Every module gets Vitest tests in `test/`. Tests never touch the network, Tirion, GitHub or git
  remotes: inject fakes.
- Keep SonarQube clean: small functions, no unused code, no empty catch blocks, no hard-coded
  secrets, prefer `node:` imports, `const` over `let`.
- Run `npm test` and `npm run typecheck` before you finish and fix what fails.
- Do not run git commands that change history or remotes (no commit, push, reset).
