# Move agents between databases

**You want** to take an agent from development to production, keep it in git, or share it.

An export takes everything the agent needs: subagents, every tool it or its skills use, skills with their files, the policies that apply (with tests), the models by reference (never keys) and its memory settings. Not your data tables or past runs.

```bash
agentsql export support --db "$DEV_DB" --format agentsql --out support.agentsql.sql   # readable statements, for git
agentsql export support --db "$DEV_DB" --format sql --out support.sql                 # plain SQL functions
agentsql export support --db "$DEV_DB" --format json --out agentsql.json             # a bundle

agentsql import support.sql --db "$PROD_DB"
agentsql import support.agentsql.sql --db "$PROD_DB" --proxy "$PROD_PROXY"
```

In Studio: **Export** on an agent's page, and **Import an agent** in the sidebar (it shows the SQL before running it).

## Safe to repeat

- An import runs as one transaction: if anything fails, nothing changes.
- Importing again makes new versions; running agents keep theirs.
- Models and memory scopes already on the target are kept, so production can point a model at its own key.
- Policy tests are added only if missing; a bundle's setup SQL is skipped if its tables exist.

## Templates

Bundles in `studio/public/templates/` show up in Studio → **Templates** (Pingu, a refund agent, an on-call agent). Add your own JSON there. When a newer version of an installed template ships, Studio offers **Update**.

## Why it works this way

- **An export carries references to secrets, never the secrets,** so files can be shared and kept in git safely.
- **Imports are all-or-nothing,** so a failure can't leave a half-installed agent.
- **Importing again makes new versions rather than overwriting,** and running work keeps its version, so you can update production without breaking what's in progress.
