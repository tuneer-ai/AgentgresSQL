# CLAUDE.md — Project Standards for Agentgres

## CRITICAL — Self-Review Before Reporting Done

Before saying a task is complete, re-read every section of this file and check the actual changes against each rule. Do it explicitly, not from memory, and don't assume you "probably followed it":

1. **§0 Security:** no secrets logged, streamed, returned or committed; no credentials in tool arguments the model sees; secrets decrypted only where used.
2. **§1 Single source of truth:** searched for an existing implementation before writing a helper; one implementation per purpose; fixed at the source, not in a consumer.
3. **§1b Agents:** failures go back to the agent to fix and retry; a person sees a failure only after the retries are spent.
4. **§3 Dead code:** removed names grepped to zero references; no commented-out code or compatibility shims.
5. **§4 Tests:** every new or changed function has a test (golden path and edge cases); a regression test for every bug fix; security changes have attack tests; tests run and pass.
6. **§5 Code style:** no copy-paste duplicates; no comments explaining WHAT; types on signatures.
7. **§6 Git:** one logical change per commit, on its own branch; the message explains WHY; tests and type checks run before committing.
8. **§7 Studio:** UI changes looked at in a browser, not only type-checked.
9. **§8 Agentgres rules:** native SQL for every capability and in the docs; the Pingu template regenerated if Pingu changed.

If a rule was broken, fix it before reporting done. Don't report the violation and move on.

## 0. Security Is Job Zero

- **Credentials never appear as tool arguments** visible to the model. Tools reach credentials through their target configuration (a connection, `{{env:VAR}}` in a connector, an executor's environment), never through arguments the model writes.
- **Secrets** (API keys, OAuth tokens, database passwords, the encryption key) are never logged, streamed in run events or SSE, included in API responses or step results, or committed to git.
- **Stored secrets are encrypted** through `src/secrets.ts` (`encryptSecret` / `decryptSecret`). Decrypt into a local variable where it is used, and let it go out of scope. Never cache decrypted secrets in module-level state or objects that outlive the call.
- **Tokens typed into SQL are refused.** Native statements take `env:NAME` references, never the secret itself: it would sit in SQL history and logs.
- **Validate at system boundaries:** native SQL input, Studio API requests, tool arguments from models, MCP and HTTP responses, uploaded files. Internal code can trust what the database already enforces.
- **Governance lives in the database.** A permission, policy or limit is enforced in SQL (grants, row-level security, the gate), not only in Studio or the executor, where another client could skip it.
- **No `--no-verify`, `--force` or security bypass flags** unless the user explicitly asks and understands the risk.

## 1. Single Source of Truth — Implement Once, Reuse Everywhere

- **One implementation per purpose across the repo.** Before writing a helper, parser or utility, search for an existing one. If one exists, use it. If it doesn't quite fit, extend it rather than writing a second one. Example: `src/visual-spec.ts` reads visual blocks for both Studio (drawing) and the executor (checking), so they can't disagree.
- **Shared code lives in `src/`.** Studio imports it through `@lib/…` (listed in `studio/tsconfig.json`), rather than keeping a copy.
- **Fix problems at the source, not the consumer.** When Studio needs data in another shape, fix the API or the SQL to return it. Studio renders what it receives: no field derivation or reshaping in React.
- **Rules belong to the layer that owns them.** Checks, permissions and state transitions are SQL functions in `sql/repeatable/`; TypeScript calls them rather than re-implementing them.
- When adding a new read or write path (workspace files, connections, the file store, memory), check whether a module already owns it, and extend that module rather than adding inline queries.

## 1b. Agents — Failures Are the Agent's Problem

- **A failed tool call goes back to the agent**, with what went wrong and how to fix it: not swallowed, not logged-and-ignored, not reported to the person as the result. The person sees a failure only when the agent has used up its retries.
- **Messages to the agent say "fix and retry", never "done", while there are errors.** Output checks (`checks`, `visual_blocks`) follow this: the failure is a `check` step the model sees on its next turn.
- **Tools can be called again.** They are idempotent where they write (idempotency keys) and keep no state between calls that would make a retry behave differently.
- **Validate before acting.** A builder (`define_*`, `build_tool`) checks its input and returns problems without side effects, so the agent can fix and resubmit.

## 2. Repo Structure

```
src/                 TypeScript core: client, executor, models, tools and adapters, connections, Studio server (studio.ts)
sql/migrations/      versioned schema changes (V00NN__*.sql)
sql/repeatable/      functions, views, policies and grants (R__NN_*.sql), re-applied when changed
studio/src/          Igloo (Studio) web console: React + Vite; pages/, visual/ (charts, diagrams, whiteboards)
examples/            Pingu (super.ts) and its skills (examples/skills/*/SKILL.md)
proxy/               Rust native-SQL proxy (Postgres wire protocol, DataFusion parser)
desktop/             Electron desktop app (electron-builder.yml)
docs/                user docs (VitePress) and design/ (numbered design docs)
test/                vitest suites, on PGlite (and Postgres with AGENTSQL_TEST_PG)
```

## 3. Remove Dead Code at the End of Every Session

Before ending a session:
- Delete functions, imports, variables, CSS rules and files that are no longer referenced.
- Remove commented-out code. Git keeps the old version.
- Remove TODO/FIXME comments for work finished in the session.
- Check for orphaned files created while exploring but never wired in (scratch scripts, temporary tests).
- `grep -rn` the old name to confirm nothing still references it.

Do not leave backward-compatibility shims, re-exports of deleted symbols, unused imports or feature flags for finished migrations.

## 4. Test Every Change

- Every new or modified function gets a test in `test/` (vitest).
- Run on PGlite by default (`AgentSQL.open('pglite')`). Code that depends on Postgres behaviour also runs with `AGENTSQL_TEST_PG`.
- Agent behaviour is tested with `ScriptedModel` scripts run by an `Executor`. Live-model tests are opt-in, behind environment variables (`describe.skipIf`).
- Test the golden path **and** edge cases: empty data, missing configuration, a service that is down, a second call, a different tenant or person.
- **Security changes get attack tests** in the style of `test/grants-attacks-*.test.ts`: each attack must fail.
- After fixing a bug, add a regression test that would have caught it.
- Run `npm run typecheck` (server and Studio) and the affected suites before committing. Say plainly which tests were not run, or fail for reasons unrelated to the change.

## 5. Code Style

- **Modular, single-responsibility functions.** Extract shared logic into one canonical helper that everything depends on. No copy-paste duplicates.
- **No comments unless the WHY is non-obvious.** Never explain WHAT; names do that.
- **Doc comments only on exported functions**, kept short. None on private helpers.
- **Imports:** Node built-ins, then packages, then local modules. Lazy `import()` only for heavy modules or to avoid cycles (Mermaid and Excalidraw in Studio are loaded on demand).
- **Types on function signatures.** No annotations on locals whose type is obvious. Avoid `any` at module boundaries.
- **Error handling:** don't catch what you can't handle meaningfully; let it propagate. Catch at system boundaries (Studio API handlers, the executor loop, tool adapters), and turn errors there into messages the agent or person can act on.
- **Words people read** (errors, Studio text, docs, tool descriptions): plain language that says what happened and what to do, not internal names.

## 6. Git and PR Discipline

- One logical change per commit. Don't mix refactors with features.
- Commit messages: imperative mood, explaining WHY, not WHAT.
- Commits are authored as `Maheshdatta Mishra <229259420+mrmaheshdattamishra-crypto@users.noreply.github.com>`, with no co-author or session trailers.
- **Every change on its own new branch, with a PR.** Never push follow-ups to a branch whose PR is merged. Open the PR without asking first.
- Never force-push to shared branches without asking.
- Never commit `.env` files, credentials, `dist/` or large binaries.
- Run tests before committing.

## 7. Studio (Igloo)

- React + Vite. `npm run dev:studio` (proxies `/api` to a running `agentsql studio`); `npm run build:studio` builds into `dist/studio`.
- API calls go through `studio/src/api.ts`.
- Studio is a thin layer over the database: it shows what the tables hold, and every action is a statement or API call someone could run themselves.
- Large libraries are loaded only when needed (code-split), so the main bundle stays small.
- **Look at UI changes in a browser before reporting done**, in light and dark themes. Type checking verifies the code, not the feature.

## 8. Agentgres Rules

- **Native SQL for every capability.** A new capability gets a native statement (`CREATE …`, `SHOW …`, `GRANT …`), and the docs show only native SQL, never the function-call form.
- **Docs ship with the change:** the user docs (`docs/`), the SQL reference, and options and errors when an option or error code is added.
- **Pingu changes regenerate its template.** After changing `examples/super.ts` or a skill, run `npm run build:pingu`; a test fails until you do.
- **Open-core split:** open source keeps a slim access core (owners, agent-level grants, caller rights, security mode). People-facing access (groups and directory sync, per-person sign-in, SSO) belongs in AgentSQL-managed.

## 9. Environment

- Node 20+. `npm install`; `npm run build` (TypeScript and Studio); `npm run typecheck`; `npm test`.
- `./run_server.sh` installs packages if they changed, builds everything (including the Rust proxy), and starts the proxy and Studio with its executor against `DB` (default: local Postgres on 5432), plus SearXNG for web search when Docker runs.
- The desktop app: `npm run desktop` (development) and `npm run desktop:dist` (installers).
