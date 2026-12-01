# Apps: entities and actions

AgentSQL Apps (design: [design/18-apps.md](design/18-apps.md)) lets you, or an agent, define the records an app keeps, the operations on them and the screens people use, in the same catalog as agents and tools: **entities**, **actions** and **surfaces**.

- An **entity** is a table that AgentSQL makes from a definition, with row-level security that says which rows each person can read and write.
- An **action** is a tool bound to an entity. It runs for whoever calls it, on the rows they may see, so an agent working for Alice can't read or change Bob's rows whatever the model is told.

## Entities

```sql
CREATE ENTITY ticket (
  title    text NOT NULL DESCRIPTION 'Short summary',
  priority text DEFAULT 'p2' CHECK IN ('p0', 'p1', 'p2', 'p3'),
  status   text DEFAULT 'open',
  owner    text NOT NULL DEFAULT agentsql_app.viewer()
)
DESCRIPTION 'A customer support issue'
IN SCHEMA support
WITH POLICY (
  READ  USING (owner = agentsql_app.viewer() OR agentsql_app.in_group('support_leads')),
  WRITE USING (owner = agentsql_app.viewer())
);
```

→ `agentsql.create_entity(name, columns, description, schema, read_using, write_using, options)`

- **Columns** use a fixed set of types: `text`, `varchar(n)`, `uuid`, `integer`, `bigint`, `smallint`, `numeric[(p,s)]`, `real`, `double precision`, `boolean`, `date`, `timestamp`, `timestamptz`, `jsonb`, or an array of one (`text[]`). A column may be `PRIMARY KEY`, `NOT NULL`, have a `DEFAULT` (a value, or `now()`, `current_date`, `gen_random_uuid()` or `agentsql_app.viewer()`) and a list of allowed values (`CHECK IN (…)`). Without a primary key, an `id uuid` key is added.
- **READ USING** says which rows a viewer sees; **WRITE USING** which rows they may insert, change or delete. Without WRITE USING, nobody can write the entity's rows through actions. Both are conditions on the row's columns that may use `agentsql_app.viewer()` (who is calling), `agentsql_app.in_group(g)` and common functions (`lower`, `coalesce`, `now`, …). They can't call anything else: no `set_config`, nothing in AgentSQL's own schemas, no comments, `;` or `$`.
- The schema defaults to `apps`. `agentsql`, `agentsql_app`, `memory`, `public` and `pg_*` aren't allowed. A table that already exists, or belongs to another entity, isn't taken over.
- **New versions** (`CREATE ENTITY` again) may add columns and change the conditions. Removing or changing a column needs a migration, which isn't supported yet.
- The table's owner (the role that made it) still sees every row, as with any table it owns, so the SQL console and admin tools work as usual. Row-level security applies to the `agentsql_app` role that actions run as.

## Actions

An action is a tool bound to an entity. There are two kinds.

**Operations**: AgentSQL writes the SQL. Values are parameters (`:name`) or fixed values, nothing else.

```sql
CREATE ACTION open_ticket ON ticket PARAMS (title text, priority text OPTIONAL) DESCRIPTION 'Open a ticket'
  INSERT SET (title = :title, priority = :priority);

CREATE ACTION escalate ON ticket PARAMS (id uuid) DESCRIPTION 'Raise to P0'
  UPDATE SET (priority = 'p0', status = 'escalated');

CREATE ACTION my_tickets ON ticket PARAMS (status text OPTIONAL)
  LIST WHERE (status = :status) ORDER BY title DESC LIMIT 50;

CREATE ACTION get_ticket ON ticket PARAMS (id uuid) GET;
CREATE ACTION drop_ticket ON ticket PARAMS (id uuid) DELETE
  APPROVAL FROM support_leads WITHIN '4 hours';
```

- `UPDATE`, `DELETE` and `GET` find the row by its key, from parameters of the same names. A row the caller can't see, or may not change, is reported as not found.
- An omitted parameter leaves a column alone (its default on `INSERT`) and doesn't filter a `LIST`.
- These are tools of kind `entity`: `CREATE TOOL … KIND entity TARGET JSON '{"op": "list", …}' WITH (entity = ticket)` is the same thing.

**SQL actions**: your own statement, run as `agentsql_app` for the caller, with an optional check afterwards:

```sql
CREATE ACTION reopen ON ticket PARAMS (id uuid)
  AS $$UPDATE support.ticket SET status = 'open' WHERE id = :id RETURNING id, status$$
  ENSURES ((:result->0->>'status') = 'open')
  WITH (side_effect = write);
```

`ENSURES` runs in the same transaction, after the statement; when it doesn't hold, everything is rolled back and the call fails. As for any SQL tool that writes, making one needs ADMIN (an operation action doesn't).

**On both kinds:**

- `REQUIRES (cond)` becomes a `BEFORE CALL` policy that denies (the condition is a policy check, with `:param` bindings).
- `APPROVAL FROM role [WITHIN 'interval'] [WHEN (cond)]` becomes a policy that waits for an approval.

→ `agentsql.create_action(name, entity, kind, params, description, body, target, requires, ensures, approval, options)`

## How a call runs

Every call to an action (or any tool bound to an entity) runs in one transaction, as the `agentsql_app` role, with:

- `agentsql_app.viewer()` = the run's caller (its invoker, or the agent's owner for `RUN AS OWNER` agents);
- `agentsql_app.tenant()` = the run's tenant. Each entity's row-level security also checks the tenant, so another tenant's tools see none of its rows.

`agentsql_app` can reach entity tables and nothing else: a statement that tries to read AgentSQL's tables fails with a permission error.

**Setting up Postgres:** migrations create the `agentsql_app` role and grant it to the role that migrates. If the executor connects with a different role, grant it the role too: `GRANT agentsql_app TO <executor role>`. Without it, entity tools fail with a `config` error that says so.

## Agents that define apps

An agent with `build_apps` gets two built-in tools:

- `define_entity {name, description, columns, access}`: `access` is `owner` (default: each person sees and changes the rows they made; an `owner` column is added), `shared` (everyone, every row) or `read_only`.
- `define_action {name, description, entity, op, set?, filter?, order_by?, descending?, limit?, params?}`: an operation action. Parameters it uses but doesn't declare are added, typed from the columns.

```ts
await client.createAgent({ name: 'builder', model: 'claude', instructions: '…', tools: [], build_apps: true });
```

What the agent defines is owned by it (`agent:builder`) and recorded with the run and request it was made for. It can redefine only what it defined, and its actions are offered to it from the next turn. Another agent uses them once a person attaches them. Agents can't write SQL actions or row-level security conditions of their own.

With grants enforced, `define_entity` needs `CREATE ENTITY` and `define_action` needs `CREATE TOOL:entity` (covered by `CREATE TOOL`), for the agent and for the caller when the run acts with the caller's rights. Making an action also needs `READ` (for `get` and `list`) or `WRITE` on the entity.

## Surfaces

A surface is a screen, stored as a spec over actions, and shown in Studio (Apps, and inline in the chat where an agent made it).

```sql
CREATE SURFACE triage_queue DESCRIPTION 'Open tickets to triage' AS $${
  "title": "Ticket triage",
  "data": { "open": { "action": "list_tickets", "args": { "status": "open" } } },
  "root": { "type": "column", "children": [
    { "type": "stat", "label": "Open", "rows": "open" },
    { "type": "table", "rows": "open", "columns": [{ "field": "title" }, { "field": "priority" }],
      "row_actions": [{ "label": "Escalate", "action": "escalate", "args": { "id": "$row.id" }, "refresh": ["open"] }] },
    { "type": "form", "title": "New ticket", "action": "open_ticket", "submit": "Open ticket" }
  ] }
}$$;
PIN SURFACE triage_queue;
```

→ `agentsql.create_surface(name, spec, description, options)`, `pin_surface(name, version)`, `unpin_surface(name)`, `accept_surface(name, version)`, `get_surface(name, version)`.

- **data**: named sources, each a read action (`get` or `list`, or a read tool bound to an entity) with fixed arguments.
- **Components**: `column`, `row`, `card` (layout, with `children`); `heading`, `text`, `badge` (`text`); `table` (`rows`, `columns: [{field, label}]`, `row_actions`); `list` (`rows`, `title`, `subtitle`, `badge`, `row_actions`); `stat` (`label`, `rows`, `agg`: count, sum, avg, min or max, `field`); `form` (`action`, `fields` or the action's parameters, `submit`, `refresh`); `button` (`label`, `action`, `args`, `refresh`, `confirm`).
- **Calls** (buttons, forms, row actions): `{action, label, args, refresh, confirm}`; an argument may be `"$row.<field>"`.
- Everything a spec names is checked when it is saved: component types, sources, and that every action is a tool bound to an entity with those parameters. Text is shown as text: no markup, links or scripts.
- **Versions**: each save is a new version and becomes current, unless the surface is pinned (or saved with `WITH (draft)`): then it waits as a draft until someone accepts it. Any earlier version can be made current again.

**How a surface runs.** Loading its data and pressing its buttons call its actions as the person using it, through the tenant's `surface` agent: a *direct* agent (agent option `direct`) whose runs call the one tool their input names, with no model. So every call passes the gate (policies, approvals, grants), runs under the entity's row-level security for that person, and is recorded as a run tagged with the surface. A surface can call only the actions it names, and adds no rights: with grants enforced, its viewer needs `VIEW` on the surface and `EXECUTE` on each action. Studio runs these calls on its own executor (`--executor`), or waits for another one.

**Agents** with `build_apps` also get `define_surface {name, description, spec}`. A surface someone pinned isn't replaced: the agent's new version waits as a draft.

## Grants

```sql
GRANT CREATE ENTITY TO bob;
GRANT READ, WRITE ON ENTITY ticket TO GROUP support;
```

Entity privileges are `READ`, `WRITE`, `ALTER`, `DROP` and `MANAGE`; surface privileges are `VIEW`, `ALTER`, `DROP` and `MANAGE`, and making one needs `CREATE SURFACE`. `READ` and `WRITE` decide who may bind tools to an entity; which rows each caller sees is still up to the entity's own conditions.

## Not yet

- Apps outside Studio (a published app shell, sign-in for end users, embeds): phase B2.
- Live updates in surfaces; surfaces in the feed and the registry.
- Entities over existing tables (foreign tables, connectors), column migrations, `COMPENSATE WITH`.
- Posting entities and actions to the feed.
