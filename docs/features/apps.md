# Apps: records, actions and screens, for people and agents

**In one sentence:** describe the records an app keeps, what can be done with them and who may see which rows, and Agentgres makes the tables, the operations and the screens, usable the same way by people (through screens) and by agents (through tools).

## Why it exists

Agents and people often need to work on the same things: tickets, bookings, orders, expense claims. Usually that means building an app for the people and, separately, tools for the agents, with the rules written twice and the two drifting apart.

There's also a harder problem. When an agent works **for a person**, it should only see and change what that person could. If Alice asks an agent about "my tickets", it must not be able to read Bob's, however the request is worded. Enforcing that in every query by hand is easy to get wrong.

Apps solve both:

- **One set of operations** for screens and agents. A button press and an agent's tool call are the same action, checked by the same rules, recorded the same way.
- **Access rules on the records themselves.** "People see their own tickets; support leads see all" is attached to the table (Postgres row-level security), so every action, screen and agent call respects it automatically, for whoever is asking.

## How it works

An app is built from four pieces, all in the same catalog as your agents:

| Piece | What it is | Example |
|---|---|---|
| **Entity** | A table Agentgres makes from a description, with who may read and write which rows | `ticket`: title, priority, status, owner. People see their own; leads see all |
| **Action** | An operation on an entity: insert, update, delete, get, list, or claim (take the next one) | `open_ticket`, `list_tickets`, `escalate` |
| **Surface** | A screen over actions: tables, forms, buttons, cards, maps, stats | "Ticket triage": open tickets, with Escalate on each row and a New ticket form |
| **Automation** | When a row enters a state, run an action, now or later | When a ride is requested, dispatch the nearest driver |

**Every action runs as the person it's for.** In the database, `agentsql_app.viewer()` is whoever is calling, and the entity's rules use it: `READ USING (owner = agentsql_app.viewer())`. An agent working for Alice, a screen Alice is looking at, and an automation started by Alice's change all run as Alice.

**Agentgres writes the SQL for actions** from a short description (`UPDATE SET (priority = 'p0') ` on a row found by its id). So there's no hand-written SQL to get wrong, and agents can define actions safely.

## Build one

```sql
CREATE ENTITY ticket (
  title    text NOT NULL,
  priority text DEFAULT 'p2' CHECK IN ('p0', 'p1', 'p2', 'p3'),
  status   text DEFAULT 'open',
  owner    text NOT NULL DEFAULT agentsql_app.viewer()
)
IN SCHEMA support
WITH POLICY (
  READ  USING (owner = agentsql_app.viewer() OR agentsql_app.in_group('support_leads')),
  WRITE USING (owner = agentsql_app.viewer())
);

CREATE ACTION open_ticket ON ticket PARAMS (title text, priority text OPTIONAL) INSERT SET (title = :title, priority = :priority);
CREATE ACTION list_tickets ON ticket PARAMS (status text OPTIONAL) LIST WHERE (status = :status) ORDER BY title LIMIT 50;
CREATE ACTION escalate ON ticket PARAMS (id uuid) UPDATE SET (priority = 'p0', status = 'escalated');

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
```

That's the whole app. In Studio, **Apps → Ticket triage**:

![The Ticket triage app: a count of open tickets, a table with an Escalate button on each row, and a New ticket form](../guide/images/studio-app.png)

The screen is **live**: when a ticket changes (from this screen, another person, an agent or an automation), it updates. **Open full screen** shows just the app, laid out for a phone.

Give an agent the actions and it works on tickets the same way, as the person it's helping:

```sql
CREATE AGENT ticket_helper MODEL claude TOOLS (open_ticket, list_tickets, escalate)
  INSTRUCTIONS 'Help people file and track their support tickets.';
```

## Or let Pingu build it

Describe the app to Pingu: who uses it, what they do, who sees what. It defines the entities, actions, automations and one screen per kind of user, then tries every action before answering. See [Let Pingu build an app](../cookbook/let-pingu-build-an-app.md).

## Screens, versions and drafts

- **Components:** column, row, card, heading, text, badge, table, list, cards, steps, map, stat, form, button.
- **Buttons and forms call actions,** with arguments from the row (`$row.id`) or the viewer's location (`$here.lat`).
- **Each save is a new version.** **Pin** a version you're happy with: later changes (yours or an agent's) wait as **drafts** until someone accepts them.

## Good practice

- **Decide who sees what first.** Access rules are the hardest thing to change later.
- **Use states and `when` guards** for workflows (requested → accepted → done), so two people can't both accept the same request.
- **Approvals on actions** work like on any tool: `CREATE ACTION drop_ticket … DELETE APPROVAL FROM support_leads`.

## Common questions

**Is this a full app builder?** It's for internal tools and workflows that people and agents share. Apps run inside Studio (or full screen from it); a standalone app shell with its own sign-in for end users is planned.

**Can I see all rows as an admin?** The table's owner (the database role that made it) sees everything in the SQL console, as with any table. Actions and screens always apply the rules.

**Can an agent read rows its user can't?** No. That's the point: the database decides, per row, for whoever the action runs as.

Reference: [Apps](../apps.md) · Recipes: [Build an app](../cookbook/build-an-app.md), [Automate](../cookbook/automate.md)
