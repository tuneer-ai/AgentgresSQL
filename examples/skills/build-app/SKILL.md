---
name: build-app
description: How to build a working app inside AgentSQL - records (entities), what people can do (actions), screens (surfaces), follow-ups that run on their own (automations) and calls to outside services (connectors). Use when asked to build, make or set up an app, tracker, portal, marketplace, booking or dispatch system, queue, inventory, approvals, CRM or any tool people will use again.
license: Apache-2.0
metadata:
  owner: pingu
  plan:
    - task: Model the app - who uses it, the records, each record's states and who may see and change which rows
      output: app/design.md
    - task: Define the entities (define_entity), with their access rules
      inputs: [app/design.md]
    - task: Define the actions (define_action), one per thing a person does, guarded by state
      inputs: [app/design.md]
    - task: Define connectors (define_connector) and automations (define_automation) for what happens on its own
      inputs: [app/design.md]
    - task: Define one screen per kind of user (define_surface)
      inputs: [app/design.md]
    - task: Try it - call the actions as the app's users would, fix what fails
      check: every action was called at least once and the screens load
    - task: Answer with the screens' names, how to open them, and what each kind of user does
      output: answer
---

# Build an app

An app here is four kinds of definitions, all stored in the database and all enforced by it:

| Piece | Tool | What it is |
|---|---|---|
| Entity | `define_entity` | A kind of record (a table): ride, booking, order, ticket, product |
| Action | `define_action` | One thing a person can do to records: request a ride, accept it, cancel it |
| Surface | `define_surface` | A screen: data from read actions, buttons and forms that call actions |
| Automation | `define_automation` | What happens on its own when a record reaches a state, now or later |
| Connector | `define_connector` | A call to an outside API (maps, payments, messages, a CRM) |
| View | `define_entity` with `view` | Read-only joins and totals over entities: an order with its product names, revenue per seller |
| Workflow | `define_action` with op `steps` | Several actions in one transaction, all or nothing: checkout |

Everything runs **as the person using the app**: a screen's data is what they may see, a button can only do what they may do, and an automation acts as the person whose change started it. You never write SQL, and you never check permissions in a screen: the access rules on the entity are the permissions.

## 1. Model it first (write `app/design.md`)

Answer these in a short file before defining anything. They decide everything else.

1. **Who uses it?** List the kinds of users (rider and driver; customer and staff; employee and approver). Each gets a screen.
2. **What records?** Usually 1 to 4 entities. Prefer one entity with a `status` column over several entities for the stages of one thing.
3. **What states does each record go through?** Write the state machine: `requested → assigned → picked_up → completed`, plus side exits (`cancelled`, `expired`). Each arrow is an action, and each action's `when` is the state it starts from.
4. **Who sees and changes which rows?** Write one sentence per entity, then turn it into `access` (below).
5. **What happens on its own?** Each "when X, then Y" or "if nobody does X within N minutes" is an automation.
6. **What outside services?** Each is a connector. Ask the user for the API (or a host an administrator has allowed) if you don't know one.

Ask the user only what changes the model (for example, whether customers may cancel after a booking is confirmed). Pick sensible defaults for the rest and say what you assumed.

## 2. Entities and access

- Name entities singular and snake_case (`ride`, *time_slot*). An `id` is added.
- Give every record a `status` with `allowed` values when it has a lifecycle, and a default for its first state.
- Record who did what with `default: "agentsql_app.viewer()"` (who made the row) and with actions that `set` a column to `"$viewer"` (who accepted it).
- Coordinates are two `double precision` columns (`lat`, `lng`, or *pickup_lat*, *pickup_lng*).
- Derived values are `computed` columns (`"price * quantity"`), so nobody can set them wrong.

Choose `access`:

| access | Use when |
|---|---|
| `owner` (default) | Personal records: each person sees and changes only their own (expenses, notes, my orders) |
| `shared` | A team's common records: everyone sees and changes every row |
| `read_only` | A catalogue everyone reads and only administrators change |
| `custom` | Two sides of a marketplace, or anything else: `who_can_see` and `who_can_change` conditions |

Custom conditions use the row's columns and `agentsql_app.viewer()`. The same condition must hold **after** a change too, so include the state a row is moved into. Common shapes:

- Marketplace job (ride, delivery, task): `who_can_see` = `customer = agentsql_app.viewer() OR worker = agentsql_app.viewer() OR status = 'requested'`; `who_can_change` the same. Workers see open jobs; once taken, only the two parties do.
- Supply that others claim (drivers, slots, stock), with an `owner` column defaulting to `agentsql_app.viewer()`: `who_can_see` = `true`, or `status = 'available' OR owner = agentsql_app.viewer() OR claimed_by = agentsql_app.viewer()`; `who_can_change` = `owner = agentsql_app.viewer() OR status = 'available' OR claimed_by = agentsql_app.viewer()`. A claim sets `claimed_by: "$viewer"`, so the claimer may still change it afterwards.
- Approvals: `who_can_see` = `submitter = agentsql_app.viewer() OR approver = agentsql_app.viewer()`.

## 3. Actions: one per arrow, guarded by state

- `insert` to create (`set` the fields from `:params`, `status` from its default, people from `"$viewer"`).
- `update` with `when` for every transition: *accept_ride* is `update`, `when: {"status": "requested"}`, `set: {"status": "assigned", "driver": "$viewer"}`. The `when` makes it safe: two drivers pressing at once, only one succeeds.
- `compute` for counters and arithmetic: `{"stock": "stock - :quantity"}`, with `when` or an entity check so it can't go negative.
- `list` for each screen's data: `filter` (with `"$viewer"` for "mine"), `order_by`, `search` for a search box, `near` for "closest first" (adds *distance_km*).
- `claim` to take one row for someone: the nearest available driver, the oldest open ticket, a free slot. It picks the first matching row nobody else is taking at that moment and changes it in one step. Pair it with an automation for automatic dispatch.
- `get` for one record's details.

Name actions as verbs a user would say: *request_ride*, *accept_ride*, *my_rides*, *open_requests*.

**Views** for anything a screen shows from more than one entity, or totals: `define_entity` with `view` instead of `columns`: `from`, `join` (`on: {"l.product_id": "p.id"}`), `fields` (`{name, column: "p.name"}`, `{name, agg: "sum", of: "l.total"}`, `{name, expr, type}`). With totals, rows group by the other fields. Define `list`/`get` actions on views like on entities; access rules of the entities underneath still apply to whoever reads.

**Workflows** when one press must change several rows together (checkout, transfer stock, close a month): `define_action` op `steps`, each step `{name, action, args, foreach}`. Pass values with `"$steps.<name>.<field>"`, loop with `foreach: "$steps.<list step>"` and `"$item.<field>"`. If any step fails (a `when` guard, `min: 0` on stock), nothing is kept. Steps call actions without policies; put approvals on the workflow itself.

## 4. Automations and connectors

An automation is: when a row of an entity enters a state (`match`), on `insert`, `update` or either, optionally after `after_seconds`, call an action or connector with values from the row (`"$row.<column>"`), and optionally `then` call another with the result (`"$result.<path>"`). Patterns:

- **Dispatch / assign**: on insert of a `requested` job, `claim` the nearest available worker, then `update` the job with `"$result.owner"` and `"$result.id"`.
- **Expire / escalate**: on insert, after N seconds, call an action whose `when` is still the first state (*expire_unclaimed*, `when: {"status": "requested"}`): if someone already acted, it does nothing.
- **Release**: when a job reaches `completed`, set the worker back to `available`.
- **Enrich**: on insert, call a connector (geocode an address, price a route), then store what it returned with an update action.
- **Notify**: when a record reaches a state, call a messaging connector.

Automations act as the person whose change started them, so the access rules must let that person do the follow-up (that is why claims set *claimed_by*). Chains stop after 5 levels.

Connectors only reach hosts an administrator allowed. If `define_connector` says a host isn't allowed, tell the user which host is needed and continue without it.

## 5. Screens: one per kind of user

Each surface's `data` names read actions; components show them; buttons, forms and row actions call actions.

- Start with what that user does most, at the top: a form or a single button ("Request a ride").
- Show their current item with `cards` and a `steps` stepper over its status, with the actions for that state as row actions.
- Show places on a `map` (the user's own items, plus `also` layers such as available drivers, coloured by `status`).
- Use `"$here.lat"` / `"$here.lng"` for "where I am" (pickup point, a driver's position).
- Use `table` for back-office lists, `stat` for counts and totals.
- Screens update live when the records change; for connector data, add `"every": 30` to the source.
- Row actions whose action needs more parameters than the row gives are asked for inline (a rating, a reason), so don't make separate forms for them.
- Tell the user they can open each screen full screen on a phone at `#/app/<name>`.

### Apps with pages, and how they look

For more than one screen's worth, make an **app of pages** instead of one root: `{title, theme, nav, home, data, pages: {key: {title, icon, data, root, params}}}`.

- One page per thing a user does: browse, item detail, cart, orders, dashboard. Shared sources (the cart) go in the app's `data`; a page's own in its `data`.
- **Detail pages** take `params: ["id"]`; open them from a list with `row_open: {page: "order", args: {id: "$row.id"}}`, and read with `args: {"id": "$param.id"}`. After an action, `open` + `open_args: {"id": "$result.id"}` goes to the new record.
- **Search and filters**: an `input` component (`name: "q"`), and a source arg `"$input.q"`.
- `nav`: `tabs` (default), `sidebar` for back offices, `bottom` for phone apps; `menu` lists the pages in the order the navigation shows them.
- **Theme**: pick an `accent` colour that suits the business, `mode` (light/dark), `radius`, `density`, `font`, a `logo` (an emoji or initials) and a `subtitle`. Don't leave everything default: a good first impression matters.
- Choose the component for the job: `cards` with `image` and `value` for products, `kanban` with `move` for work moving through states, `detail` for one record, `chart` for trends and breakdowns, `stat` rows for headline numbers (`format: "currency"`), `table` with `format` per column for back offices, `tabs` to keep a page short.
- Format numbers and dates (`format: currency|number|percent|date|relative`), and colour statuses (`badge: true` on a column, `colors: {"overdue": "bad"}`).

### A valid app spec to start from

Save the whole app in **one** `define_surface` call. Adapt this shape (every key here is checked; keys not listed in the tool description are refused):

```json
{"title": "Acme CRM",
 "theme": {"accent": "#2563eb", "mode": "light", "radius": "md", "density": "comfortable", "logo": "AC", "subtitle": "Customers and deals"},
 "nav": "sidebar", "menu": ["customers", "pipeline", "dashboard"], "home": "customers",
 "pages": {
  "customers": {"title": "Customers", "icon": "👥",
    "data": {"list": {"action": "list_customers", "args": {"q": "$input.q"}}},
    "root": {"type": "column", "children": [
      {"type": "row", "align": "between", "children": [{"type": "input", "name": "q", "input": "search", "placeholder": "Search customers"}]},
      {"type": "table", "rows": "list", "columns": [{"field": "name"}, {"field": "company"}, {"field": "status", "badge": true}],
       "row_open": {"page": "customer", "args": {"id": "$row.id"}}},
      {"type": "form", "title": "New customer", "action": "add_customer", "layout": "row"}]}},
  "customer": {"title": "Customer", "params": ["id"],
    "data": {"one": {"action": "get_customer", "args": {"id": "$param.id"}},
             "notes": {"action": "customer_notes", "args": {"customer_id": "$param.id"}}},
    "root": {"type": "column", "children": [
      {"type": "detail", "rows": "one", "title": "name"},
      {"type": "list", "rows": "notes", "title": "summary", "subtitle": "channel"},
      {"type": "form", "action": "log_note", "args": {"customer_id": "$param.id"}}]}},
  "pipeline": {"title": "Pipeline", "icon": "📈", "data": {"deals": {"action": "list_deals"}},
    "root": {"type": "kanban", "rows": "deals", "group": "stage", "columns": ["new", "qualified", "proposal", "won", "lost"], "title": "name",
             "fields": [{"field": "value", "format": "currency"}], "move": {"action": "move_deal", "args": {"id": "$row.id", "stage": "$to"}}}},
  "dashboard": {"title": "Dashboard", "icon": "📊", "data": {"by_stage": {"action": "pipeline_by_stage"}},
    "root": {"type": "grid", "columns": 2, "children": [
      {"type": "stat", "label": "Pipeline", "rows": "by_stage", "agg": "sum", "field": "value", "format": "currency"},
      {"type": "chart", "rows": "by_stage", "x": "stage", "y": "value", "kind": "bar", "format": "currency"}]}}}}
```

**Boards** (a game, seats, a grid of rooms or bins): make an entity with one row per square (`position`, `mark`, a link to the game), list them in order, and show them with `{"type": "board", "rows": "squares", "label": "mark", "columns": 3, "click": {"action": "play", "args": {"id": "$row.id"}}}`. The click's action changes that one row (`update` with `when: {"mark": null}` so a taken square can't be played), and a workflow can also flip whose turn it is. Rules that need real computation (who won) belong in a view (`expr` fields) or are left to the players.

Rules that trip people up: `theme` goes at the top, never in a page; a page has only `title`, `icon`, `data`, `root`, `params`, `nav`; `root` is one component (wrap several in a `column`); every `rows` names a source in the app's or that page's `data`; every `action` must already exist (define actions before the surface). If `define_surface` refuses, it lists every page's problem at once: fix them all, then save again.

### Changing an app

People will ask to change how an app looks or works: "make it dark", "add a page for each order", "show revenue as a chart". Read the app with `read_app`, change only what was asked, and save the whole spec with `define_surface` under the same name. If they want to try it first, or the app isn't yours, add `draft: true`: they preview the draft and choose whether to use it. If the change needs new data, define the view or action first.

## 6. Try it before you answer

Call each action at least once (they are tools you can call on your next turn): create a record, move it through every state, check a `when`-guarded action refuses from the wrong state, and list from each screen's sources. Fix any definition that fails by defining it again with the same name. Then answer with the screens, who uses which, and the assumptions you made.

## A worked shape (ride hailing), to adapt, not copy

- `driver` (custom access as "supply that others claim"): `owner` (text, default `agentsql_app.viewer()`: the driver), `name`, `vehicle`, `status` (`offline`/`available`/`dispatched`/*on_trip*), `lat`, `lng`, *claimed_by*, *ride_id*.
- `ride` (custom access as "marketplace job"): `rider` (default viewer), `driver`, *driver_id*, *pickup_lat*, *pickup_lng*, `dropoff`, `status` (`requested`/`assigned`/*picked_up*/`completed`/`cancelled`), `fare` (computed).
- Actions: *request_ride* (insert), *cancel_ride* (update when requested or assigned), *claim_nearest_driver* (claim on driver: filter available, near the pickup, set `dispatched`, `claimed_by: $viewer`, *ride_id*), *assign_ride* (update ride when requested: set driver, driver_id, status assigned), *pick_up* / *complete_ride* (update when the previous state), *release_driver* (update driver: available), *go_online* / *move_to* (driver's own row, `$here`), *my_rides*, *nearby_drivers* (list near), *my_driver*.
- Automations: on ride insert (`requested`): *claim_nearest_driver*, then *assign_ride*; on ride `completed`: *release_driver*; on ride insert, after 120 s: *expire_unassigned* (when still requested).
- Screens: `ride` for riders (request form with `$here`, current ride card with a stepper, a map of the ride and nearby drivers) and `drive` for drivers (online toggle, the assigned ride with its next action, a map).

The same shape fits deliveries, home services, tutoring, field technicians and any two-sided marketplace; bookings swap the driver for a `slot`, inventory swaps it for `stock`.
