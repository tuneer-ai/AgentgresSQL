# Schema migrations

The Agentgres schema is plain SQL, managed with versioned and repeatable migrations in Flyway's file naming convention. The runner is built into Agentgres (`src/migrations.ts`) so the same files apply to embedded PGlite and to Postgres.

```
sql/
  migrations/   V0001__baseline.sql, V0002__…   applied once, in version order, never edited
  repeatable/   R__02_catalog_policy.sql, …     re-applied when any of them changes
```

## What goes where

| Change | Where |
|---|---|
| New table, column, constraint, index | new file in `sql/migrations/` |
| Rename or drop a column, change a type | new file in `sql/migrations/` |
| Backfill or fix data | new file in `sql/migrations/` |
| New or changed function, trigger, view | edit the file in `sql/repeatable/` |
| New CHECK value (e.g. a new step kind) | new file in `sql/migrations/` that drops and re-adds the constraint |

Versioned files must not be edited once they have been applied anywhere: the runner stores a SHA-256 of each file and refuses to continue if an applied file changed. Put the fix in a new migration.

Repeatable files contain only objects that can be created again: `CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS` followed by `CREATE TRIGGER`, `DROP FUNCTION IF EXISTS` when a signature changes. If any repeatable file changed, all of them run again in file name order, because functions in different files call each other.

Versioned migrations run before repeatables. A versioned migration therefore can't call a function that only exists in a repeatable file on a fresh database. If a backfill needs one, write the logic inline in the migration.

## Commands

```bash
agentsql migrate --db <spec>                 # apply what is pending
agentsql migrate status --db <spec>          # applied / pending / changed, per file
agentsql migrate new "add thread tags"       # creates the next file, e.g. sql/migrations/V0015__add_thread_tags.sql
```

`AgentSQL.open()`, and so every CLI command, applies pending migrations unless you pass `{ migrate: false }`. When nothing changed, this costs two small queries. In production you may prefer to run `agentsql migrate` as a deploy step and open clients with `migrate: false`.

From code:

```ts
import { runMigrations, migrationStatus } from 'agentsql';
await runMigrations(db);                       // returns the files it applied
await migrationStatus(db);                     // [{ file, kind, version, description, checksum, state, appliedAt }]
```

## Guarantees

- **Atomic per file.** Each versioned file runs in one transaction together with its row in `agentsql.schema_migrations`. A failure leaves neither the schema change nor the record behind. All repeatable files run in a single transaction.
- **Safe with several migrators.** An advisory lock (`pg_advisory_xact_lock`) serializes them. Several processes starting together each call migrate, but each versioned file is applied by only one of them.
- **Ordered.** A versioned file numbered below the newest applied version is refused (for example, two branches both added V0005). Renumber it, or pass `--out-of-order` / `outOfOrder: true` if the order really doesn't matter.

Statements that cannot run inside a transaction, such as `CREATE INDEX CONCURRENTLY`, are not supported in migration files. Run those by hand.

## Existing databases

Databases created before migrations existed have the tables but no `agentsql.schema_migrations`. The baseline (`V0001`) uses `IF NOT EXISTS` throughout, so on those databases it changes nothing and is just recorded. The first `agentsql migrate` adopts them without manual steps.

## The history table

```sql
SELECT kind, version, description, checksum, execution_ms, applied_at
FROM agentsql.schema_migrations ORDER BY kind DESC, version;
```

## Using an external tool on Postgres

The files follow Flyway's naming (`V<n>__name.sql`, `R__name.sql`), so on Postgres you can run Flyway against `sql/` instead (`flyway -locations=filesystem:sql migrate`). Flyway keeps its own history table. Pick one runner per database, not both.
