# Build an app over your data

**You want** a small app (a ticket queue, bookings, inventory, expense approvals) that people use through screens, agents use through tools, and that keeps each person to the rows they may see.

An app is four things, all in the same catalog as your agents:

| | What it is |
|---|---|
| **Entity** | A table Agentgres makes, with row-level security: who may read and write which rows |
| **Action** | An operation on an entity (insert, update, list…), usable by agents and screens, run as the person who asked |
| **Surface** | A screen over actions: tables, forms, buttons, maps, stats |
| **Automation** | When a row enters a state, call an action: see [Automate](automate.md) |

## 1. The records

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

`agentsql_app.viewer()` is whoever is calling. Each person sees their own tickets; support leads see all.

## 2. What can be done

```sql
CREATE ACTION open_ticket ON ticket PARAMS (title text, priority text OPTIONAL) DESCRIPTION 'Open a ticket'
  INSERT SET (title = :title, priority = :priority);
CREATE ACTION list_tickets ON ticket PARAMS (status text OPTIONAL) LIST WHERE (status = :status) ORDER BY title LIMIT 50;
CREATE ACTION escalate ON ticket PARAMS (id uuid) DESCRIPTION 'Raise to P0' UPDATE SET (priority = 'p0', status = 'escalated');
CREATE ACTION drop_ticket ON ticket PARAMS (id uuid) DELETE APPROVAL FROM support_leads WITHIN '4 hours';
```

Actions are tools: attach them to an agent (`CREATE AGENT … TOOLS (open_ticket, list_tickets, escalate)`), and it works on tickets **as the person it's working for**: it can't see or change rows they couldn't, whatever it's told.

## 3. A screen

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

Open it in Studio → **Apps**, or full screen at `#/app/triage_queue` (laid out for phones). It updates live as tickets change. Every button press is a call through the gate, as the person pressing it.

**Components:** column, row, card, heading, text, badge, table, list, cards, steps, map, stat, form, button.

**Pinning:** a pinned surface isn't replaced when an agent makes a new version; the new one waits as a draft (`ACCEPT SURFACE triage_queue VERSION 3`).


## Why it works this way

An agent working for a person should be able to see and change only what that person could. With ordinary tables, enforcing that in every query is easy to get wrong.

- **Access rules live on the records themselves** (row-level security in the database), so every action, screen and agent call respects them automatically.
- **Actions are written by Agentgres from a short description,** so there's no hand-written SQL to get wrong, and agents can define them safely.
- **Screens and agents use the same actions,** so a button press and an agent's tool call go through the same rules and are recorded the same way.

See also: [Apps reference](../apps.md), or [let Pingu build it](let-pingu-build-an-app.md).
