# Apps: entities, actions, screens, automations and connectors

AgentSQL Apps (design: [design/18-apps.md](design/18-apps.md)) lets you, or an agent, define the records an app keeps, the operations on them and the screens people use, in the same catalog as agents and tools: **entities**, **actions**, **surfaces**, **automations** and **connectors**. The blocks are generic: the same ones make a ride-hailing app, clinic bookings, inventory with orders and expense approvals (test/apps-build.test.ts builds all four through an agent's define_* tools).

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
- A number column may have `min` and `max` (`stock` never below 0, a rating from 1 to 5). A column may be **computed** from the row's other columns (`"computed": "quantity * unit_price"`, `GENERATED ALWAYS AS … STORED`): nobody sets it, and it can't use `now()`, the viewer or queries.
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

**Building blocks of operations** (the `target` of an entity tool, or the arguments of `define_action`):

| Setting | For | What it does |
|---|---|---|
| `set` | insert, update, claim | `{column: ":param" \| "$viewer" \| "$now" \| value}`. `$viewer` is the caller, `$now` the time; `null` clears a column |
| `when` | update, delete, get, claim | `{column: value}`: only if the row is in that state, checked in the same statement. A state machine: `accept_ride` is `update when {status: requested}`, so two drivers can't both accept |
| `compute` | update, claim | `{column: expression}` over the row and `:params` (`"stock - :quantity"`, `"trips + 1"`), checked like any app condition |
| `filter` | list, claim | equality filters; an omitted parameter doesn't filter |
| `search` | list | `{columns, query: ":q"}`: case-insensitive text search |
| `near` | list, claim | `{lat, lng, lat_column, lng_column, within_km?}`: nearest first (haversine, no PostGIS), adds `distance_km` |
| `order_by`, `descending`, `limit` | list (claim: `order_by`) | ordering and size |

`claim` takes the first row that matches (by `order_by`, or the nearest with `near`) that no other call is taking at that moment (`FOR UPDATE SKIP LOCKED`), and changes it in the same statement: dispatching the nearest available driver, taking the next ticket in a queue, booking the earliest free slot, picking stock. When none is left it fails with "no … to take right now".

Constraint errors come back plainly: a value outside a column's allowed values, `min` or `max` is `invalid_args` ("a value would be outside what its column allows"), a missing required value says which.

**Views**: joins and totals over entities, as a read-only entity that list and get actions work on.

```sql
SELECT agentsql.create_view('sales', '{
  "from": {"entity": "line", "as": "l"},
  "join": [{"entity": "product", "as": "p", "on": {"l.product_id": "p.id"}, "type": "left"}],
  "fields": [{"name": "product", "column": "p.name"}, {"name": "seller", "column": "l.seller"},
             {"name": "orders", "agg": "count"}, {"name": "revenue", "agg": "sum", "of": "l.total"},
             {"name": "big", "expr": "max(l.total) > 100", "type": "boolean"}],
  "filter": "l.quantity > 0"}', 'Units and revenue per product');
```

- A Postgres view with `security_invoker`: each entity's row rules apply to whoever reads it, so a view never shows a row its reader couldn't read in the entity itself.
- Fields are `{column: "alias.column"}`, `{agg: count|sum|avg|min|max, of}` or `{expr, type}` (checked like any app condition). With totals, rows are grouped by the fields without one, and keyed by them; otherwise by the first entity's key, as `id`.
- Live screens follow a view to the entities it reads. Agents make views with `define_entity` and `view` instead of `columns`.

**Workflows**: an action of op `steps` runs other actions one after another in one transaction, as the caller, all or nothing.

```json
{"op": "steps", "result": "order", "steps": [
  {"name": "cart",  "action": "my_cart"},
  {"name": "order", "action": "new_purchase"},
  {"name": "stock", "action": "take_stock", "foreach": "$steps.cart", "args": {"id": "$item.product_id", "quantity": "$item.quantity"}},
  {"name": "lines", "action": "add_line",   "foreach": "$steps.cart", "args": {"purchase_id": "$steps.order.id", "product_id": "$item.product_id", "quantity": "$item.quantity"}},
  {"name": "empty", "action": "remove_from_cart", "foreach": "$steps.cart", "args": {"id": "$item.id"}}]}
```

- Args: `":param"` (the workflow's), `"$steps.<name>.<field>"`, `"$item.<field>"` (with `foreach: ":list"` or `"$steps.<list step>"`), `"$viewer"`, `"$now"`, or values. A step that finds no row (get, update, delete, claim) or breaks a rule (`min: 0` on stock, a `when` guard) fails the workflow, and nothing is kept.
- Steps are operation actions without policies of their own (a step's approval would otherwise be skipped): put `REQUIRES` and approvals on the workflow. Workflows don't call workflows.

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

An agent with `build_apps` gets the define_* built-in tools:

- `define_entity {name, description, columns, access, who_can_see?, who_can_change?}`: `access` is `owner` (default: each person sees and changes the rows they made; an `owner` column is added), `shared` (everyone, every row), `read_only`, or `custom`, with `who_can_see` and `who_can_change` conditions over the row and `agentsql_app.viewer()`, checked like any READ/WRITE USING condition. Custom access is how two-sided apps work: `rider = agentsql_app.viewer() OR driver = agentsql_app.viewer() OR status = 'requested'`. Columns may have `allowed`, `min`, `max`, `computed`.
- `define_action {name, description, entity, op, set?, compute?, when?, filter?, search?, near?, order_by?, descending?, limit?, params?}`: an operation action (`op` is insert, update, delete, get, list or claim). Parameters it uses but doesn't declare are added, typed from the columns.
- `define_surface`, `define_automation` and `define_connector`: below.

```ts
await client.createAgent({ name: 'builder', model: 'claude', instructions: '…', tools: [], build_apps: true });
```

What the agent defines is owned by it (`agent:builder`) and recorded with the run and request it was made for. It can redefine only what it defined, and its actions are offered to it from the next turn. Another agent uses them once a person attaches them. Agents can't write SQL actions; their row conditions are limited to `custom` access, checked like yours.

**Pingu** (examples/super.ts) has `build_apps` and the **build-app** skill (examples/skills/build-app/SKILL.md): asked to build an app, it models the users, records, states and access rules first, then defines entities, actions, automations, connectors and one screen per kind of user, and tries every action before answering. The skill describes patterns (marketplaces, claims, bookings, inventory, approvals, expiry, enrichment), not any one app.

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
- **data**: a source may add `"every": seconds` (2 or more) to reload on a timer: for connectors, whose data lives elsewhere. Sources that read entities update **live** (below).
- **Components**:

| Component | Props |
|---|---|
| `column`, `row`, `card` | layout, with `children` (`card` has `title`) |
| `grid` | `columns` (1 to 6), `children`; one column on phones |
| `tabs` | `tabs: [{label, children}]` |
| `heading`, `text`, `badge` | `text` (`heading` has `level`; `badge` has `colors`) |
| `divider` | — |
| `image` | `src` (an `https://` address), or `rows` + `field` |
| `link` | `label`, `open` (a page), `args` |
| `input` | `name`, `input` (text, search, number, date, select, checkbox), `label`, `options`, `placeholder`, `default`: sources read it as `"$input.<name>"` and reload as it changes |
| `table` | `rows`, `columns: [{field, label, format, badge, colors}]`, `row_actions`, `row_open` |
| `list` | `rows`, `title`, `subtitle`, `badge`, `value`, `image`, `row_actions`, `row_open` |
| `cards` | `rows`, `title`, `subtitle`, `badge`, `value`, `image`, `fields`, `steps: {field, steps}`, `columns`, `row_actions`, `row_open` |
| `kanban` | `rows`, `group` (a field), `columns` (its values, in order), `title`, `fields`, `move: {action, args}` (dragging a card calls it, `"$to"` = the column's value), `row_actions`, `row_open` |
| `detail` | `rows` (its first row), `title`, `image`, `fields`, `row_actions` |
| `chart` | `rows`, `x`, `y` (a field or fields), `kind` (bar, line, area, pie), `agg: count`, `format`; drawn as SVG, repeated x values added up |
| `steps` | `rows`, `field`, `steps: [values in order]`: a status stepper for the first row |
| `map` | `rows`, `lat`, `lng`, `label`, `color`, `also: [layers]`, `row_actions`, `height` (OpenStreetMap, Leaflet) |
| `stat` | `label`, `rows`, `agg` (count, sum, avg, min, max), `field`, `format` |
| `form` | `action`, `fields` (or the action's parameters, minus those `args` fill), `args`, `submit`, `layout: row`, `open` |
| `button` | `label`, `action` and/or `open`, `args`, `confirm`, `kind` (primary, secondary, ghost, danger) |

- **Style** (any component, fixed choices, no CSS): `tone` (default, muted, accent, good, warn, bad, info), `size` (sm, md, lg, xl), `align` (start, center, end, stretch, between), `variant` (plain, outline, filled, elevated), `width` (auto, full, half, third, quarter, narrow), `gap` (none, sm, md, lg).
- **Formats** for fields, stats and charts: `currency` (with `currency: "EUR"`), `number`, `percent`, `date`, `datetime`, `time`, `relative`, `boolean`, with `decimals`. Status words get a colour of their own (completed is good, cancelled is bad, …); `colors: {"overdue": "bad", "vip": "#7c3aed"}` sets others.
- **Calls** (buttons, forms, row actions): `{action, label, args, refresh, confirm, then, show_if, open, open_args}`. An argument may be a value, `"$row.<field>"`, or `"$here.lat"` / `"$here.lng"` (where the viewer is; the browser asks first). `show_if: {field: value or [values]}` shows a row action only on rows in those states. `then: {action, args}` calls a second action with the first one's result (`"$result.<path>"`). `open` goes to a page after the call succeeds, with `open_args` from `"$result.<field>"`; a call with `open` and no `action` only navigates. `row_open: {page, args: {"id": "$row.id"}}` opens a page when a row is clicked. A row action whose action requires parameters the spec doesn't give asks for them inline.

**Apps of pages.** A spec can be one screen (`root`) or an app of pages:

```json
{ "title": "Corner Shop",
  "theme": {"accent": "#0f766e", "mode": "light", "radius": "lg", "density": "comfortable", "font": "rounded", "logo": "CS", "subtitle": "Local goods"},
  "nav": "tabs", "menu": ["browse", "cart", "sell"], "home": "browse",
  "data": {"cart": {"action": "my_cart"}},
  "pages": {
    "browse":  {"title": "Browse", "icon": "🛍️", "data": {"products": {"action": "catalog", "args": {"q": "$input.q"}}}, "root": {"type": "column", "children": [
                  {"type": "input", "name": "q", "input": "search"},
                  {"type": "cards", "rows": "products", "title": "name", "value": {"field": "price", "format": "currency"},
                   "row_open": {"page": "product", "args": {"id": "$row.id"}}}]}},
    "product": {"title": "Product", "params": ["id"], "data": {"one": {"action": "get_product", "args": {"id": "$param.id"}}}, "root": {"type": "detail", "rows": "one"}},
    "cart":    {"title": "Cart", "root": {"type": "table", "rows": "cart", "columns": [{"field": "name"}, {"field": "line_total", "format": "currency"}]}},
    "sell":    {"title": "Sales", "data": {"sales": {"action": "my_sales"}}, "root": {"type": "chart", "rows": "sales", "x": "product", "y": "revenue"}}}}
```

- `data` at the top is on every page; a page's `data` only on that page. Source args may be `"$param.<name>"` (the page's `params`, set by `open` or `row_open`) and `"$input.<name>"`; the studio fills those in on the server, and nothing else in a spec's args can be changed from outside.
- `nav`: `tabs` (default with more than one page), `sidebar`, `bottom` (phones) or `none`; `menu` lists the pages it shows, in order. Pages with `params` are detail pages: reached by opening them, with a back button.
- `theme`: `accent`, `background`, `surface`, `text`, `muted`, `border` (`#rrggbb`), `mode` (light, dark, auto), `radius` (none to xl), `density` (compact, comfortable, spacious), `font` (system, sans, serif, mono, rounded), `width` (narrow, medium, wide, full), `header`, `logo` (up to 4 characters), `subtitle`.
- Everything is checked when saved, across all pages: sources, actions, navigation targets, theme values. The whole app's actions are what its screens may call.

**Customizing.** An app's page in Studio has **Customize**: describe a change in words ("make it dark with an amber accent and add a board of orders by status") and an agent with `build_apps` (Pingu, if there is one) gets the request with the current spec and what it can call, in a conversation you can follow. It saves the change as a **draft**: you preview it, then **Use this version** or **Discard draft**; nothing changes for others until you do. The same panel sets the theme directly (colours, mode, radius, density, font, width, logo), and **Spec** edits the whole spec as JSON, checked on save. An agent changing a surface someone else made can only save a draft (`define_surface` with `draft: true`); on a pinned surface every new version is a draft. `discard_surface(name, version)` drops a draft. Pingu reads apps with its `read_app` tool.
- **Live**: every entity table notifies `agentsql_apps` with `<tenant>:<entity>` on each change (no row data). Studio's `GET /api/live?surface=<name>` streams, at most every 250 ms, which of that screen's sources read a changed entity; the screen reloads just those, through its read actions as its viewer, so it never sees a row it couldn't read. The header shows **live** while connected.
- **Full screen**: `#/app/<name>` shows one app without the Studio around it, laid out for a phone (the app page links to it).
- Everything a spec names is checked when it is saved: component types, sources, and that every action is a tool bound to an entity with those parameters. Text is shown as text: no markup, links or scripts.
- **Versions**: each save is a new version and becomes current, unless the surface is pinned (or saved with `WITH (draft)`): then it waits as a draft until someone accepts it. Any earlier version can be made current again.

**How a surface runs.** Loading its data and pressing its buttons call its actions as the person using it, through the tenant's `surface` agent: a *direct* agent (agent option `direct`) whose runs call the one tool their input names, with no model. So every call passes the gate (policies, approvals, grants), runs under the entity's row-level security for that person, and is recorded as a run tagged with the surface. A surface can call only the actions it names, and adds no rights: with grants enforced, its viewer needs `VIEW` on the surface and `EXECUTE` on each action. Studio runs these calls on its own executor (`--executor`), or waits for another one.

**Agents** with `build_apps` also get `define_surface {name, description, spec}`. A surface someone pinned isn't replaced: the agent's new version waits as a draft.

## Checking before saving

`agentsql.validate_app(kind, definition, options)` checks a definition exactly as saving it would, and saves nothing: entities, views, actions and automations are made inside a subtransaction that is rolled back; surfaces go through the same checker `create_surface` uses. It returns `{ok, problems: [...]}` with every problem at once (each page's), plus what it found: a surface's `normalized` spec and `actions`, an action's `params`.

```sql
SELECT agentsql.validate_app('surface', '{"name": "crm", "description": "…", "spec": {…}}');
SELECT agentsql.validate_app('surface', '{…spec…}', '{"shape_only": true}');   -- structure only, before its actions exist
SELECT agentsql.validate_app('entity', '{"name": "lead", "description": "…", "columns": [...]}');   -- or {view: …}
SELECT agentsql.validate_app('action', '{"name": "close", "entity": "ticket", "op": "update", …}');
```

Pingu has it as the `check_app` tool. The surface spec is published for agents as JSON Schema in the build-app skill (`reference/surface.schema.json`, generated from `src/app-schema.ts`), with example apps that pass the checker (`reference/examples/`: a CRM, a store, a help desk, a board game). Tests keep the schema, the examples and the checker in step.

## Automations

When a row of an entity **enters** a state, call an action or connector, now or after a delay, as the person whose change started it:

```sql
SELECT agentsql.create_automation(
  'dispatch', 'ride', 'insert', '{"status": "requested"}', 0,          -- name, entity, event (insert|update|change), match, after_seconds
  'claim_nearest_driver', '{"lat": "$row.pickup_lat", "lng": "$row.pickup_lng", "ride_id": "$row.id"}',
  'Send each request to the nearest available driver',
  '{"action": "assign_ride", "args": {"id": "$row.id", "driver": "$result.owner", "driver_id": "$result.id"}}');   -- then (optional)
```

- **Entering a state**: an insert that matches, or an update after which the row matches and before which it didn't. A later change while still in the state doesn't fire again. An empty `match` fires on every change.
- **Delays** (`after_seconds`, up to 7 days): pair with a `when` guard so the action does nothing if the row moved on (`expire_ride` is `update when {status: requested}`).
- **As whom**: the row's trigger records each change in `agentsql_events.row_changes`, stamped (by a trigger, not by the writer) with the viewer when an action made it. The executor turns changes into jobs (`agentsql.automation_jobs`) and starts each due job as a direct run of the tenant's `apps` agent, as that person: the action passes the gate and row-level security like any call of theirs, so an automation can do only what its starter could. A change made outside an action (an administrator's SQL) has no person: its jobs are skipped with a note. Automations started by automations stop 5 deep.
- `set_automation_enabled(name, enabled)`; `define_automation` for agents with `build_apps` (`{name, description, entity, event, match, after_seconds, action, args, then}`).
- Executors run automations by default (option `automations: false` turns it off for one).

## Connectors

A connector is an external API (geocoding, payments, messages, a CRM) that screens and automations can call like an action: a tool of kind `http`, `mcp` or `function` with `app = true`.

```sql
SELECT agentsql.create_tool('geocode', 'http', '[{"name":"address","type":"string"}]', 'Coordinates of an address', NULL,
  '{"method": "GET", "url": "https://geo.example.com/search?q={{address}}"}', '{"app": true}');
```

Agents with `build_apps` make them with `define_connector {name, description, url, method, params, headers, body, select}`, only to hosts an administrator allowed, and only with the secrets allowed there:

```sql
SELECT agentsql.allow_connector_host('api.weather.example', ARRAY['WEATHER_KEY'], 'Forecasts');   -- ADMIN
SELECT agentsql.disallow_connector_host('api.weather.example');
```

`url` is `https://<allowed host>/…` with `{{param}}` only after the host; headers and body may use `{{param}}` and `{{env:VAR}}` for allowed variables. A connector that isn't `GET` writes (and is sent with an idempotency key).

## Grants

```sql
GRANT CREATE ENTITY TO bob;
GRANT READ, WRITE ON ENTITY ticket TO GROUP support;
```

Entity privileges are `READ`, `WRITE`, `ALTER`, `DROP` and `MANAGE`; surface privileges are `VIEW`, `ALTER`, `DROP` and `MANAGE`, and making one needs `CREATE SURFACE`. `READ` and `WRITE` decide who may bind tools to an entity; which rows each caller sees is still up to the entity's own conditions.

## Try it: ride hailing in Chicago

```sh
npx tsx examples/apps/ride-demo.ts                 # in memory
npx tsx examples/apps/ride-demo.ts postgres://…    # or a Postgres database
```

An agent builds the app (examples/apps/ride-app.ts: the define_* calls Pingu makes with the build-app skill), 20 simulated drivers go online around Chicago and move, simulated riders request rides, automations dispatch each to the nearest available driver, and drivers pick up and complete. Open the printed Studio link: `#/app/ride` (you are the rider "you"; "Request a ride here" uses your browser's location) and `#/apps/drive` update live. The simulation is a demo only: it presses the same actions on the same screens, under the same rules, as people would.

## Not yet

- Apps outside Studio (a published app shell, sign-in for end users, embeds): phase B2.
- Surfaces in the feed and the registry; push notifications.
- Entities over existing tables (foreign tables, connectors), column migrations, `COMPENSATE WITH`.
- Posting entities and actions to the feed.
