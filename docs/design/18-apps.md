# 18. Agentgres Apps: a meta API and meta UI on Agentgres

**Status:** Proposal, draft v0.1, Dec 1, 2026. Nothing here is implemented yet.
**Author:** Mahesh Mishra
**Extends:** 03 (grammar), 04 (data model), 06 (policy), 08 (API), 09 (operations), 13 (sandboxing and environments), 15 (skills), 16 (grants), plus the feed and reuse reviews.
**Revisits:** appendix 12-B, "SQL apps" (explored, deprioritized). §2.3 says what has changed since then.

---

## Contents

1. [Summary](#1-summary)
2. [Thesis](#2-thesis)
3. [Goals and non-goals](#3-goals-and-non-goals)
4. [Design principles](#4-design-principles)
5. [What already exists and what is new](#5-what-already-exists-and-what-is-new)
6. [Object model](#6-object-model)
7. [Grammar](#7-grammar)
8. [Data model](#8-data-model)
9. [Meta API](#9-meta-api)
10. [Meta UI](#10-meta-ui)
11. [How agents build apps](#11-how-agents-build-apps)
12. [Where the data lives](#12-where-the-data-lives)
13. [Guarantees and security](#13-guarantees-and-security)
14. [Feed and registry](#14-feed-and-registry)
15. [Learning loop](#15-learning-loop)
16. [Architecture](#16-architecture)
17. [High availability and disaster recovery](#17-high-availability-and-disaster-recovery)
18. [Real-time and consumer apps](#18-real-time-and-consumer-apps)
19. [Evaluation](#19-evaluation)
20. [Plan](#20-plan)
21. [Go-to-market](#21-go-to-market)
22. [Competitive landscape](#22-competitive-landscape)
23. [Risks and open questions](#23-risks-and-open-questions)
24. [References](#24-references)

---

## 1. Summary

**An open registry of business apps that agents build, share and run on your own Postgres.**

In Agentgres Apps, an app is data rather than a product. It is a set of catalog objects: **entities** (data), **actions** (operations, which are Agentgres tools bound to an entity) and **surfaces** (declarative screens). They are created with the same SQL, versions, policy gate, grants, feed and bundles that Agentgres already uses for agents, tools and skills. Agents build apps, the database enforces their guarantees, and the feed and registry spread them.

## 2. Thesis

### 2.1 What a SaaS app is
A SaaS app is a fixed bundle of **data model + business logic + permissions + UI + API + audit trail**. It runs in the vendor's database and is sold per seat.

### 2.2 What Agentgres Apps turns it into
| SaaS app component | In Agentgres Apps |
|---|---|
| Data model | `ENTITY`: a table (native or foreign) plus semantic descriptions |
| Business logic | **Action**: a tool bound to an entity, guarded by policies (06) |
| Workflows and automations | Agents, triggers and schedules (08 §1.6), plans learned in memory (07) |
| Permissions | Grants (16) + row-level security + policies, all enforced in the database |
| UI | `SURFACE`: an A2UI spec, generated from intent, pinned and versioned |
| API and integrations | SQL, REST (gateway) and MCP generated from the catalog |
| Audit and compliance | Runs, steps and provenance, already rows |
| Vendor roadmap | Agents make tools, skills, agents and now apps; the feed spreads them |

Agentgres's thesis is that agents' guarantees (policy enforcement, safe recovery, inspectability, learning) belong in the database, not in the LLM's judgment or harness code spread across separate systems. Agentgres Apps applies that thesis to the whole application. When an app is rows in a catalog, a per-seat vendor has no lock-in left.

### 2.3 Why revisit appendix 12-B now
12-B judged "SQL apps" weak as a standalone startup (prior art: SQLPage, Oracle APEX, PostgREST/Supabase, Evidence, Streamlit in Snowflake; AI app builders a bigger threat). Three things have changed:
1. **Agents are the builders, not analysts.** The feed and reuse reviews already let agents make tools, skills and agents for themselves. Apps are the next kind of thing they make.
2. **Reuse is the product.** The feed turns every app built into a cheaper next app. SQLPage and APEX have nothing like it.
3. **Generative UI has a standard.** A2UI 1.0 (Google, Nov 2026) gives a declarative, safe UI format that agents can generate and Studio can render. Screens no longer need to be hand-written.

## 3. Goals and non-goals

### Goals
1. **Agents are the main builders.** Agentgres's own agents, working in Studio or through SQL, define working business apps. Outside agents can do the same later, through MCP (§9.1).
2. **Guarantees come from the database.** No generated app, action or surface can reach beyond the grants and policies of whoever made it or whoever uses it.
3. **Reuse by default.** A builder searches the feed before making anything, so similar requests converge on shared objects.
4. **The UI is data.** Surfaces are declarative specs: stored, versioned, pinnable, checked against policy and renderable anywhere.
5. **Works next to incumbents.** Mirror existing SaaS systems through foreign tables and connectors, then replace them step by step.
6. **Open and seat-free.** Open-source core on Postgres; the customer owns the data and the catalog.

### Non-goals (first version)
- Holding the customer's core transactional or ERP data in the agent database (see §12).
- Generating front-end code. Surfaces are declarative; custom code is an escape hatch that needs review (§10.5).
- Replacing heavy systems of record (ERP, core banking). Target lightweight, seat-heavy categories first (§21).
- A drag-and-drop builder. People change apps through intent, SQL, or by editing a pinned spec.

## 4. Design principles

1. **Everything is a catalog object**, created with SQL, versioned on every `CREATE`, and queryable.
2. **Reuse Agentgres's machinery; add as few new kinds as possible.** An action is a tool, not a new object. Approval is a policy. Promotion is the existing candidate → eval → environment path (13 §5, 14). App packaging is the existing bundle format.
3. **Never more privilege than the maker or the caller.** Grants and row-level security decide; the LLM never does.
4. **Search before making.** An agent's `CREATE` must cite a feed search.
5. **Declarative, not generated code.** Specs are safe to store, diff, review and share; code is not.
6. **Provenance on everything:** who made it, for what request, in which run, with which model.
7. **Clients hold no state.** UIs render specs and call actions; all state lives in Agentgres.
8. **The public API never exposes storage details** (key decision 7 in 00).

## 5. What already exists and what is new

| Need | Already in Agentgres (0.3.0-alpha) | New in this proposal |
|---|---|---|
| Typed operations with side-effect classes | `CREATE TOOL … WITH (side_effect, idempotency, …)` | Binding a tool to an entity; `ensures` checks on tools |
| Preconditions and approvals | `CREATE POLICY … BEFORE CALL CHECK … ELSE REQUIRE APPROVAL FROM …` | Nothing; actions use it as is |
| Compensation | Designed in 05 §9 (`compensate_tool`, saga rollback); not built yet | `COMPENSATE WITH` once 05 §9 is built |
| Idempotency, crash-safe retries, uncertain outcomes | Leases, idempotency keys, reaper (status: Phase 2) | Nothing |
| Principals and grants | `CREATE PRINCIPAL`, `GRANT … ON AGENT/TOOL/…`, `RUN AS OWNER/CALLER` (16) | Privileges on entities and surfaces; a `public` principal kind (§18.6) |
| Versions and promotion | Every `CREATE` is a new version; candidates, eval gates, environments (13 §5, 14) | Promoting a related set of versions together (§11.3) |
| Packaging | `agentsql-bundle` v1 JSON (`src/bundles.ts`): models, tools, agents, policies, tests, skills, memory scopes | Bundle v2 adds entities, surfaces, triggers (§14.2) |
| Reuse | `agentsql.feed_posts` (kind tool/skill/agent), `search_feed`, reuse reviews | Feed kinds `entity`, `surface`, `bundle`; a cross-tenant registry |
| Triggers and schedules | `create_agent_trigger`, `create_schedule` (run an agent) | Triggers that call a tool directly, with no model (§18.5) |
| HTTP and live events | `agentsql serve`: threads, approvals, SSE from NOTIFY | Entity, action and surface routes; live surface bindings |
| MCP server | Designed in 08 §2, not built (Agentgres has an MCP client only) | Later: action tools, `search_feed`, `define_*`. Not needed for phases A–B |
| Native SQL | Proxy with DataFusion's parser; statements become `agentsql.*` calls | `ENTITY`, `ACTION`, `SURFACE`, `TRIGGER` statements |
| Studio | React app: agents, runs, feed, chat | **The surface renderer**: React components for the A2UI kit, surface pages, surfaces inline in chat, approval inbox for app changes |

## 6. Object model

```
             ┌────────────┐
             │   BUNDLE   │  v2 JSON: an "app" (existing format, extended)
             └─────┬──────┘
   ┌───────────┬───┴─────────┬─────────────┬───────────────┐
┌──▼─────┐ ┌───▼──────┐ ┌────▼─────┐ ┌─────▼─────┐ ┌───────▼───────┐
│ ENTITY │◄┤ ACTION = │◄┤ SURFACE  │ │  AGENT    │ │ TRIGGER /     │
│ (new)  │ │ TOOL+bind│ │ (new)    │ │ (exists)  │ │ SCHEDULE      │
└──┬─────┘ └───┬──────┘ └────┬─────┘ └─────┬─────┘ └───────┬───────┘
   └──── POLICY (06) · GRANTS (16) · row-level security ───┘
                         │
            runs, steps, provenance ──► MEMORY (07)
                         │
                FEED ──► REGISTRY (cross-tenant)
```

### 6.1 Entity (new)
A business object type.
- Backed by a **native table** or a **foreign table** (Postgres FDW, or a connector for Salesforce, Jira, Zendesk and so on).
- Carries a description, column descriptions and an embedding (for search), row-level security generated from its `WITH POLICY` clause, and relationships to other entities.
- Its table lives in a schema the tenant chooses. Only its definition lives in `agentsql`.

### 6.2 Action (a tool bound to an entity)
Not a new kind. An action is a `CREATE TOOL` (usually `KIND sql`, sometimes `mcp`, `http` or `function`) with `entity = …` set. That gives it everything tools already have: parameters, `side_effect`, idempotency, retries, policies, grants, compensation, versions and the feed. Two options are added for tools:
- `ensures`: a read-only SQL check run after the call inside the same transaction (for `sql` tools), failing the step and rolling back if false.
- `entity`: the entity the action changes or reads, used for search, REST routes and surface bindings.

`CREATE ACTION` (§7.2) is shorthand that makes the tool and its policies in one statement.

### 6.3 Surface (new)
A declarative screen.
- Holds an **A2UI** document (components and layout) plus **bindings** that may reference only entities (to read) and actions (to write).
- Status: `draft → current → deprecated`, like other versioned objects, plus **pinned**: a pinned surface is never replaced by a regenerated version without its owner's acceptance.
- Bindings resolve when the screen runs, **as the viewer** (RLS and grants of the viewer), so a surface can't show rows its viewer couldn't read directly.

### 6.4 Bundle (existing, extended)
The `agentsql-bundle` format gains entities, surfaces and triggers (version 2). A bundle is "an app": it can be exported, imported, forked and published to the registry. As today, secrets are never included.

### 6.5 Agents, policies, grants, triggers (existing)
Unchanged, except that agents with the right `CREATE` grants can make entities and surfaces, and triggers can call a tool without a model (§18.5).

### 6.6 Provenance
Every version of an entity, action or surface records: who made it (principal, and agent if any), the request it was made for, the run, the model, the version it came from, the feed search it cited, and who approved it. Agent-made tools, skills and agents already carry `made_by_agent`, `made_in_run` and `made_for` (V0010, V0011); the same columns apply.

## 7. Grammar

New statements follow 03 and `docs/native-sql.md`: clauses in any order, `WITH (…)` options, `DESCRIPTION 'text'`, and each statement becomes a call to an `agentsql.*` function, so the proxy never executes anything itself. All of this is **proposed**.

### 7.1 Entities
```sql
CREATE [OR REPLACE] ENTITY name
  ( column type [constraints] [DESCRIPTION 'text'], … )
  | FROM FOREIGN TABLE schema.table | FROM CONNECTION conn OBJECT 'name'
  [DESCRIPTION 'text']
  [IN SCHEMA schema]
  [WITH POLICY ( READ USING (cond) [, WRITE USING (cond)] )]
  [WITH (sync = native | mirror | write_back, storage = standard | ingest, …)]
```
```sql
CREATE ENTITY ticket (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text NOT NULL DESCRIPTION 'Short summary of the issue',
  body        text DESCRIPTION 'What the customer wrote',
  priority    text CHECK (priority IN ('p0','p1','p2','p3')),
  status      text DEFAULT 'open',
  assignee    text,
  team        text NOT NULL
)
DESCRIPTION 'A customer support issue that needs triage and resolution'
IN SCHEMA support
WITH POLICY (
  READ  USING (agentsql_app.in_group(team)),
  WRITE USING (assignee = agentsql_app.viewer() OR agentsql_app.in_group('support_leads'))
);

CREATE ENTITY jira_issue FROM FOREIGN TABLE jira.issues
  DESCRIPTION 'Jira issues in the SUPPORT project'
  WITH (sync = mirror);
```
→ `agentsql.create_entity(name, columns, source, description, schema, policy, options)`: creates (or attaches) the table, enables row-level security and generates the RLS policies, then records the definition and a new version. Conditions may call only `agentsql_app.viewer()`, `agentsql_app.in_group(g)`, `agentsql_app.tenant()` and common functions (as built in phase A: no `set_config`, nothing in Agentgres's schemas).

### 7.2 Actions
```sql
CREATE [OR REPLACE] ACTION name ON entity
  [KIND sql | mcp | http | function] [PARAMS (field, …)] [DESCRIPTION 'text']
  [AS $$…$$ | TARGET …]
  [REQUIRES (cond)] [ENSURES (cond)]
  [COMPENSATE WITH tool]
  [APPROVAL NONE | APPROVAL FROM role [WITHIN 'interval'] [WHEN (cond)]]
  [WITH (side_effect = read|write, idempotency = …, …)]
```
```sql
CREATE ACTION escalate ON ticket
  PARAMS (ticket_id uuid, reason text)
  DESCRIPTION 'Raise a ticket to P0 and mark it escalated'
  REQUIRES (EXISTS (SELECT 1 FROM support.ticket WHERE id = :ticket_id AND status IN ('open','in_progress')))
  AS $$UPDATE support.ticket SET priority = 'p0', status = 'escalated' WHERE id = :ticket_id RETURNING id, priority$$
  ENSURES ((:result->0->>'priority') = 'p0')
  WITH (side_effect = write, idempotency = natural);

CREATE ACTION notify_customer ON ticket KIND mcp
  PARAMS (ticket_id uuid, message text)
  TARGET MCP email.send
  APPROVAL FROM support_leads WITHIN '4 hours'
  WITH (side_effect = write, idempotency = key, idempotency_arg = idempotency_key);
```
Translation, all with existing functions except where noted:
- the tool → `agentsql.create_tool(name, kind, params, description, body, target, options || {entity, ensures})` (the `ensures` and `entity` options are new);
- `REQUIRES` → `agentsql.create_policy('<action>_requires', 'tool:<action>', 'before_call', cond, 'deny', …)`;
- `APPROVAL FROM …` → a policy with `ELSE REQUIRE APPROVAL FROM role WITHIN …`;
- `COMPENSATE WITH` → the tool's `compensate_tool` (05 §9), once that is built.

### 7.3 Surfaces
```sql
CREATE [OR REPLACE] SURFACE name
  ( AS A2UI 'json' | AS A2UI $$json$$ | FROM INTENT 'text' [USING (entity, …)] )
  [FOR (principal | GROUP g, …)]
  [DESCRIPTION 'text']
  [WITH (status = draft | current, live = true | false, …)]

PIN SURFACE name [VERSION n];
UNPIN SURFACE name;
SHOW SURFACE name [VERSION n] [AS VIEWER 'principal'];   -- the resolved bindings and visible rows
```
```sql
CREATE SURFACE sla_risk_board
  FROM INTENT 'tickets slipping their SLA this week, grouped by assignee, with escalate'
  USING (ticket, sla)
  FOR (GROUP support);
PIN SURFACE sla_risk_board;
```
→ `agentsql.create_surface(name, spec, intent, entities, audience, description, options)`. `FROM INTENT` creates a run of the surface builder (§10.3); the statement returns the run id, and the result is a `draft` version.

### 7.4 Bundles (existing CLI, new statements)
The CLI's `agentsql export` / `agentsql import` keep working. Proposed SQL forms:
```sql
EXPORT BUNDLE support_desk VERSION '0.1.0' (ENTITY ticket, ENTITY sla, SURFACE triage_queue, AGENT triage_agent);
IMPORT BUNDLE FROM REGISTRY 'agentsql/support_desk@^0.1' INTO SCHEMA support;
PUBLISH BUNDLE support_desk TO REGISTRY [WITH (visibility = org | public)];
```
Export follows dependencies, as `exportBundle` does today: surfaces → their actions → their tools, policies and entities.

### 7.5 Search
```sql
SEARCH FEED 'customer support ticket triage' [KINDS (entity, tool, surface, bundle)] [IN (tenant, org, registry)] [LIMIT n];
```
→ extends `agentsql.search_feed`. Each search is recorded and gets an id, which agent-made `CREATE`s must cite (§11.4).

### 7.6 Grants (extends 16)
```sql
GRANT CREATE ENTITY, CREATE SURFACE TO bob;
GRANT READ, WRITE ON ENTITY ticket TO GROUP support;   -- adds to RLS; never widens it
GRANT VIEW ON SURFACE triage_queue TO GROUP support;
GRANT EXECUTE ON TOOL escalate TO GROUP support;        -- actions are tools: existing privilege
```

### 7.7 Errors
New codes in class `AS` (08 §6), for example: entity binding missing or not visible; `CREATE` without a feed search; surface spec uses an unregistered component; `ensures` failed; promotion blocked by an approval or eval gate.

## 8. Data model

Proposed additions to the `agentsql` schema (04). Every table has `tenant_id text NOT NULL DEFAULT agentsql.tenant()`, row-level security, and versions in the same style as tools and agents.

| Table | Key columns |
|---|---|
| `agentsql.entities` | name, version, is_current, schema_name, table_name, source (`native`/`foreign`/`connection`), sync, storage, description, columns jsonb, policy jsonb, embedding, provenance columns |
| `agentsql.surfaces` | name, version, is_current, status, pinned, spec jsonb (A2UI), bindings jsonb, entities text[], actions text[], audience jsonb, intent, description, embedding, provenance columns |
| `agentsql.tools` (existing) | new options: `entity`, `ensures` |
| `agentsql.feed_posts` (existing) | `kind` CHECK widened to `('tool','skill','agent','entity','surface','bundle')`; `scope` (`tenant`/`org`/`registry`) |
| `agentsql.feed_searches` (new) | search_id, query, kinds, scopes, results jsonb, chosen, run_id, created_at |
| `agentsql.change_sets` (new) | change_set_id, made_in_run, members jsonb (object, version), status (`open`/`proposed`/`promoted`/`abandoned`), approvals |
| `agentsql.app_triggers` (new, or an extension of the existing trigger table) | name, version, on (table/event/condition/timer or schedule), target (`tool:` or `agent:`), args_sql |
| `agentsql.surface_views` (new) | surface, version, viewer, app, ts, actions_called. Feeds learning (§15), retirement (§11.5) and app usage (§10.7.6) |
| `agentsql.apps` (new) | name, version, bundle, bundle_version, surfaces jsonb (surface, pinned version, label), home, audience jsonb, auth, domain, theme, embed_origins, status (`published`/`unpublished`), published_by, published_at |

Provenance columns, the same on every new table: `made_by` (principal), `made_by_agent`, `made_in_run`, `made_for`, `model`, `parent_version`, `feed_search_id`, `approved_by`.

## 9. Meta API

### 9.1 Three ways in, all generated from the catalog
1. **SQL**: the functions above, or the native statements through `agentsql-proxy`.
2. **HTTP** (extends `agentsql serve` and 08 §3):
   - `GET /v1/entities/:name?filter=…` (read, as the caller)
   - `POST /v1/actions/:name` `{args, idempotency_key?}` → a run of the tool, through the policy gate
   - `GET /v1/surfaces/:name` → the A2UI document with resolved data; `GET /v1/surfaces/:name/events` → live updates over SSE (§18.3)
   - an OpenAPI document generated per bundle
3. **MCP** (later; extends 08 §2, which isn't built yet):
   - tools: one per action (as the caller), `search_feed`, `query_entity`, `render_surface`; and, for builder agents only, `define_entity`, `define_action`, `define_surface`, `propose_change_set`
   - resources: `agentsql://entities/{name}`, `agentsql://surfaces/{name}` (A2UI), `agentsql://bundles/{name}`

### 9.2 Identity
As in 16: the caller is a principal; services that act for users need `IMPERSONATE`; an agent acting for a user runs with the agent's grants **and** the user's (`RUN AS CALLER`), never more than either. The managed version adds external identity providers (16, D1).

### 9.3 Calling an action
Exactly a tool call today, plus `ensures`:
1. Resolve the principal and check `EXECUTE` on the tool.
2. The policy gate runs `BEFORE CALL` policies (including `REQUIRES` and approval policies); it fails closed.
3. The executor runs the tool. `sql` tools run in one transaction; external tools use idempotency keys, retries and uncertain-outcome handling as today.
4. `ensures` is checked; on failure the transaction rolls back (or, for external tools, the step fails and saga compensation applies).
5. The step, its result and provenance are rows; events go to memory.

Actions called directly (from a surface or REST, with no agent) run as a **single-step run** with no model, so they get the same gate, audit trail and recovery as agent steps.

### 9.4 Tenancy
As today: `agentsql.tenant()` and row-level security per tenant. An installed bundle lives in one schema of one tenant.

## 10. Meta UI

### 10.1 Format: A2UI
Surfaces store **A2UI** documents: Google's open, declarative protocol for agent-generated UI (1.0 released Nov 2026).
- Declarative data, not executable code: safe to generate, store, diff and share.
- Agents may place only components registered in a catalog, so screens stay consistent with one design system.
- The format is renderer-independent. Studio renders it with its own React components (§10.5), matching Studio's theme.

Agentgres adds **bindings**, resolved on the server as the viewer; the client never sees SQL or storage details:
```json
{
  "bindings": {
    "rows":       { "entity": "ticket", "filter": "status = 'open'", "order": "priority" },
    "onEscalate": { "action": "escalate", "args": { "ticket_id": "$row.id", "reason": "$input.reason" } }
  }
}
```
Filters are parsed and allowed only over the entity's columns with a fixed set of operators. They never contain raw SQL from the client.

### 10.2 Components
A default kit: table, list, card, form, kanban, chart, detail, timeline, approval inbox, search box. A customer may register their own design system as an A2UI component catalog.

### 10.3 From intent to surface
`CREATE SURFACE … FROM INTENT` starts a run of a built-in **surface builder** agent:
1. Read the intent; pick entities, filters, groupings and the actions needed.
2. **Search the feed** for surfaces that already do this. If a match is close enough and its bindings are visible to the requester, reuse it (or fork it with a small change) instead of making a new one.
3. Generate an A2UI spec that uses only registered components and bound entities and actions.
4. Validate it: the spec's schema, every binding exists and is visible to the requester, a policy dry run, and a render in `stub` mode (13).
5. Save it as a `draft`. The requester accepts it (it becomes current and pinned) or asks for changes (a new draft).
6. Optionally post it to the feed.

### 10.4 Stability
People want the same button in the same place every day. A pinned surface is never regenerated silently. A change to its entities, or an improvement proposed from usage (§15), makes a new draft that the owner accepts or rejects.

### 10.5 Where surfaces show up
| Where | How |
|---|---|
| **Studio (where apps are built)** | The React renderer for the registered component kit. Surfaces get their own pages and appear inline in Studio chat when an agent makes or shows one. Clicks call actions through the gateway's HTTP routes, as the signed-in Studio principal. |
| **Deployed apps (where apps are used)** | The same renderer, in a standalone app shell or an embed, for end users (§10.7) |
| **Web and mobile embeds (later)** | The same specs through A2UI's web, Flutter and iOS renderers + the HTTP routes (needed for §18) |
| **Other hosts (not planned)** | Rendering inside Claude, ChatGPT or other assistants (MCP Apps) is out of scope. Surfaces are designed and tested for Studio. |

Studio is the reference renderer: a surface is valid if, and only if, it renders and works in Studio. Deployed apps use the same renderer package (§10.7.1), so what works in Studio works when deployed. Custom code (raw HTML or scripts) isn't supported; anything A2UI and the kit can't express means adding a component to the kit, reviewed like any code change.

### 10.6 What clients may do
Render the spec, show bound data, call actions. Nothing else: no direct writes to entities, no state kept in the client.

### 10.7 Deploying apps outside Studio

Studio is where apps are **built**. A separate, lightweight **app runtime** is where people **use** them. Both run the same renderer code.

#### 10.7.1 One renderer package
The React component kit, the bindings client and the action-call client move from `studio/` into a package (for example `@agentsql/surfaces`). Studio, the app shell and the embed all use it, so a surface behaves identically everywhere. The package holds no state and talks only to the gateway's HTTP routes (§9.1).

#### 10.7.2 Publishing an app
A finalized app is a promoted change set (§11.3) whose surfaces are pinned. Publishing records what goes live, for whom, and how users sign in:

```sql
PUBLISH APP name
  BUNDLE bundle VERSION 'semver'
  SURFACES (surface [AS 'Menu label'], …)
  [HOME surface]
  FOR (principal | GROUP g | PUBLIC, …)
  [WITH (auth = oidc | studio_token | none, domain = 'host', theme = JSON '{…}', embed_origins = ('https://…', …))]

UNPUBLISH APP name;
ROLLBACK APP name TO VERSION 'semver';
SHOW APPS;
```
```sql
PUBLISH APP support_desk
  BUNDLE support_desk VERSION '1.2.0'
  SURFACES (triage_queue AS 'Queue', sla_risk_board AS 'SLA risk', ticket_detail)
  HOME triage_queue
  FOR (GROUP support)
  WITH (auth = oidc, domain = 'support.acme.com');
```
→ `agentsql.publish_app(name, bundle, version, surfaces, home, audience, options)`.
- A published app is **tied to a bundle version and pinned surface versions**. Edits in Studio never change what's live until a new version is published.
- Publishing needs a new tenant privilege, `PUBLISH APP` (extends 16), and checks that every surface's bindings are visible to the app's audience. A surface that would show its audience nothing, or fail for them, blocks publishing.
- `ROLLBACK APP` points the app at an earlier version instantly; open shells pick it up on their next request.
- `auth = none` is allowed only for apps whose surfaces read entities granted to `PUBLIC` and call no write actions (for example, a public status page).

#### 10.7.3 Ways to deploy
| Option | What it is | When |
|---|---|---|
| **Hosted app (default)** | `agentsql serve` gets an `/apps/:name` route: a standalone shell with navigation, sign-in and the app's surfaces, and no Studio features. The managed version gives `name.tenant.agentsql.app` or a custom domain with TLS. Self-hosters run the same gateway container. | Most internal apps |
| **Embed** | A web component, `<agentsql-surface app="support_desk" name="triage_queue">`, plus a React component, to put a surface in an existing portal, intranet or internal tool. Only origins listed in `embed_origins` may load it. | Adding to tools people already use |
| **Static shell** | The shell built once (`agentsql app build support_desk`) and hosted anywhere (S3 + CloudFront, Vercel, Nginx), pointed at a gateway URL. Specs load when the page runs, so deploying is mostly configuration. | Teams with their own hosting rules |
| **API only** | Other front ends call the entity and action routes directly, with OpenAPI per bundle (§9.1). | Existing front ends |
| **Mobile (later)** | The shell app in §18.7. | Field and consumer apps |

#### 10.7.4 Environments and promotion
- Build in a **dev** tenant; publish from a **prod** tenant. The bundle moves with the existing export and import (`agentsql export` / `import`), so production gets only reviewed versions.
- Promotion to prod follows 13 §5 and 14: eval suites and policy tests must pass, plus an approval from whoever holds `PUBLISH APP` in prod.
- Data never moves with the app (§13.4). Prod entities point at prod tables or prod connectors, set at import.
- Publishing a new version updates every running shell on its next request. No redeploy, no app-store review for web.

#### 10.7.5 Sign-in for end users
Today `agentsql serve` serves one tenant with one bearer token, which is fine for Studio and not for real users. Deployed apps need:
- **OIDC sign-in** (Okta, Entra ID, Google Workspace, Auth0 and others) through 16's `IdentityVerifier` hook. Users map to principals (`okta:alice@acme.com`), and group claims map to Agentgres groups.
- **The gateway acts for the signed-in user**: it holds `IMPERSONATE` (16), limited to the app's audience, and sets `agentsql.principal` per request. Every read and action then runs as that user, under their grants and row-level security.
- **Sessions:** short-lived, HTTP-only, same-site cookies for the shell; short-lived tokens for embeds, exchanged by the host page's backend. Refresh and revocation through the identity provider.
- **The `studio_token` option** exists for development only and is refused for apps published from a prod tenant.
- Open source gets the `IdentityVerifier` hook and a generic OIDC verifier; the managed version adds SCIM and per-tenant identity-provider setup (16, D1).

#### 10.7.6 Operating a deployed app
- **Usage and errors:** surface views and action calls are already runs and rows (§8 `surface_views`, runs, steps), so the app's own usage, errors and slow actions are queryable and shown in Studio per app.
- **Caching:** the shell and renderer are static and cached by the CDN; specs are cached per version; data is never cached across users.
- **Availability:** the shell has no state; the gateway runs 2+ instances (§17.3). Pinned surfaces need no model, so **deployed apps keep working when the model provider is down** (§17.4).
- **Branding:** per-app theme (colors, logo, fonts) in `theme`; the component kit stays the same.

## 11. How agents build apps

### 11.1 Steps
```
request
  │
  ▼
SEARCH FEED (tenant → org → registry) ── good match? ──► import / reuse / fork
  │ no
  ▼
make the minimum: entities, actions, surfaces as draft versions in one change set
  │
  ▼
test in stub/fork sandboxes (13): fixtures, policy tests, eval suites (14), ensures checks
  │
  ▼
propose the change set ── promotion rules (§11.3) ──► promoted automatically | approval needed
  │
  ▼
promote (all versions in the set become current together) → post to the feed
```

### 11.2 Deciding to build, on its own
In line with the reuse reviews, an agent decides from the request when an app or part of one is worth making. It isn't only when someone asks. Preference order: reuse > fork with a small change > make new. The reuse review gains a fourth outcome, `app`, alongside `tool`, `skill` and `agent`.

### 11.3 Change sets and promotion rules
A change set groups the draft versions one run made, so related changes (an entity, its actions and the surface that uses them) are promoted, or rolled back, together. It builds on 13 §5 (environments and promotion) and 14 (eval gates) rather than adding a separate branching system.

| Change | Default |
|---|---|
| A new surface over existing entities and read actions | Promoted automatically |
| A new read action | Promoted automatically |
| A new write action on an existing entity | Approval needed |
| A new native entity | Approval needed |
| A schema change to an entity that has rows | Approval + migration plan + a backfill test in `fork` mode |
| An action that writes outside the database (`mcp`, `http`, `function` with `side_effect = write`) | Approval, always |
| A `custom_code` surface | Approval, always; never published to the public registry |

These defaults are themselves policies, so a tenant can change them.

### 11.4 Who can build
- Agentgres's own agents with `CREATE ENTITY` / `CREATE SURFACE` / `CREATE TOOL` grants
- Later: outside agents through MCP `define_*` tools, when an MCP server exists (08 §2 describes it; it isn't built yet) and is turned on for the deployment
- Agent-made agents, maintaining what they made

### 11.5 Avoiding sprawl
- An agent's `CREATE` of an entity, action or surface must cite a `feed_search_id` whose results were shown to it; otherwise it fails with an `AS` error.
- A background job groups near-duplicates (by embedding, columns and usage) and proposes merges.
- Objects unused for N days are flagged for deprecation, and their owners are told.

## 12. Where the data lives

The rule: **Agentgres always holds the app's definition (control plane). Holding the rows (data plane) is optional.** This keeps to the positioning that Agentgres isn't sold on running agents in the same database as the business data.

| `sync` | Where rows live | When |
|---|---|---|
| `mirror` | The existing system, read through FDW or a connector, cached | First day next to an incumbent; core business data |
| `write_back` | The existing system; actions write to it through connectors (as external tools, with idempotency) | Taking over workflows while the incumbent is still the system of record |
| `native` | A table in the customer's Postgres, owned by Agentgres Apps | New apps that replace a SaaS product (that state was in a vendor's cloud anyway) |

An app moves `mirror → write_back → native` as bundle upgrades, not rewrites. Connectors to build first: Postgres (FDW), Jira, Salesforce, Zendesk, ServiceNow, Google Sheets/Airtable, Snowflake/Iceberg.

## 13. Guarantees and security

### 13.1 Never more privilege than maker or caller
- When an object is made by principal P: its bindings and action bodies may reach only what P can read or write. This is checked at `CREATE` and again at promotion.
- When it's used by caller C: it runs as C (surfaces always; actions follow `RUN AS CALLER` by default), so what C sees is limited by C's own grants and row-level security.
- Both checks are in the database (grants, RLS, the policy gate), never in a prompt.

### 13.2 Recovery
Existing machinery: transactions for `sql` tools; idempotency keys, retries and uncertain-outcome handling for external tools; `compensate_tool` and saga rollback once 05 §9 is built (`docs/recovery.md`). New: `ensures` checks, and rolling back a change set by pointing `is_current` back (as 13 §5 does for agents).

### 13.3 Inspecting
- `SHOW SURFACE s AS VIEWER 'p'`: the resolved bindings and which rows p would see.
- `EXPLAIN TOOL escalate FOR 'p'` (proposed): the grants, policies and approvals that apply.
- `SHOW PROVENANCE OF SURFACE s` (proposed): the chain back to the request and the run that made it.

### 13.4 Bundles from the registry
- Signed, with pinned digests.
- **Importing never grants anything.** Imported objects reach only what the importer's grants allow, and external actions start disabled until an admin turns them on.
- Checked on import: no `custom_code` from unverified publishers; no bindings outside the bundle's own entities.
- Bundles hold definitions, never data (optional synthetic fixtures are allowed). Secrets are never included, as today.

### 13.5 Prompt injection
Text read from entities or tools is data: it can't change policies, promote change sets or decide approvals. Approvals need an authenticated human principal with `APPROVE` on the policy (16).

## 14. Feed and registry

### 14.1 Scopes
- **Tenant**: today's feed (`agentsql.feed_posts`), extended to entities, surfaces and bundles.
- **Org**: shared across an organization's tenants or deployments (managed version).
- **Registry**: shared across organizations. Opt-in. Definitions only, never data.

### 14.2 Bundle format v2
Adds to v1 (`src/bundles.ts`): `entities` (definitions and RLS; tables made on import, or attached for `mirror`), `surfaces` (A2UI specs and bindings), `triggers`, a `requires` list (other bundles, with semver ranges), `signature` and `digest`. v1 bundles import unchanged.

### 14.3 Ranking
Similarity × success rate (`successes / uses`, as the feed counts today) × adoption × freshness × trust (publisher verification, signature, review).

### 14.4 The network effect
Every app made makes the next similar request cheaper. Measure it as the **time and cost of the N-th similar app** (§19); this is also the second VLDB paper's subject (`paper/reuse`).

## 15. Learning loop

- Action calls, surface views and builder runs are runs and steps, so they already flow to memory (07): events first, structure extracted in the background.
- Plans for building apps are learned like other plans, so the next "make me a support desk" reuses a proven plan.
- Improvement signals:
  - surfaces: abandoned views, filters people keep re-applying, frequent follow-up questions → a proposed draft;
  - actions: high failure or compensation rates → a proposed `REQUIRES` change;
  - surface-builder agents: plans reused from memory, cutting tokens and time.
- Improvements are always **proposed** as drafts, never applied silently (§10.4).

## 16. Architecture

```
            People                     Agents (AgentSQL's own; outside agents later)
              │                                     │
  ┌───────────┴───────────┐           ┌─────────────┴─────────────┐
  │ Studio (React A2UI    │           │ Executors on any server;   │
  │ renderer)             │           │ MCP later                  │
  └───────────┬───────────┘           └─────────────┬─────────────┘
              │      HTTP + SSE   ·   MCP   ·   Postgres wire        │
  ┌───────────▼─────────────────────────────────────▼──────────────┐
  │ agentsql serve (gateway + /apps shell) · MCP (later) · proxy   │
  └───────────┬────────────────────────────────────────────────────┘
              │
  ┌───────────▼────────────────────────────────────────────────────┐
  │ Postgres / PGlite                                               │
  │ agentsql: models, tools(+actions), agents, policies, grants,    │
  │           entities, surfaces, change sets, feed, runs, steps    │
  │ policy gate trigger · RLS · NOTIFY channels · memory schema     │
  └──────┬───────────────────────┬─────────────────────┬───────────┘
         │                       │                     │
  ┌──────▼───────┐      ┌────────▼────────┐    ┌───────▼─────────┐
  │ App data     │      │ Executors       │    │ Registry        │
  │ native tables│      │ (TypeScript,    │    │ signed bundles, │
  │ + FDW/conn.  │      │  Lambda)        │    │ cross-tenant    │
  └──────────────┘      └─────────────────┘    └─────────────────┘
```

Deployment is unchanged from 02 and agentsql-managed: PGlite for development; any Postgres 16+ self-hosted; managed AWS with RDS, executors on Lambda and the proxy on ECS. The gateway and MCP server run as stateless containers next to the proxy.

## 17. High availability and disaster recovery

Builds on 09 §6–7 (SLOs, Postgres HA, lease fencing, PITR, chaos tests).

### 17.1 Principle
All durable state (catalog, grants, provenance, runs and steps, leases, change sets, feed) lives in **Postgres**. Everything else holds no state or can be rebuilt. High availability is therefore **Postgres HA + idempotent, resumable execution**, which Agentgres already has for agents. Apps inherit it.

### 17.2 Targets (managed version)
| Data | RPO | RTO in a region | RTO across regions |
|---|---|---|---|
| Catalog, grants, provenance, runs, steps, approvals | 0 (synchronous replica) | < 60 s | < 15 min |
| Memory's extracted structure | Rebuilt from events | Best effort | Best effort |
| Feed embeddings | Rebuilt from the catalog | < 5 min | < 30 min |

09 sets 99.9% for the control plane. Managed Agentgres Apps targets **99.95%** monthly. Open source inherits the customer's own Postgres HA.

### 17.3 By component
- **Postgres:** managed AWS uses RDS Multi-AZ or Aurora, with a replica in another region for disaster recovery. Self-hosted uses Patroni or CloudNativePG with a synchronous replica (09 §7 already recommends one for audit durability). PGlite is for development only, with no HA, and the docs say so. Surface reads and feed search may use read replicas; action calls always go to the primary.
- **Gateway, MCP server, proxy:** no state; two or more instances across availability zones behind a load balancer. The proxy already gives each client its own Postgres connection, so a lost instance drops only its own clients, who reconnect.
- **Executors:** unchanged and already safe. Runs are claimed with leases; the reaper reclaims runs whose executor died; lease checks prevent double work (09 §7). Every step is a row, so a run resumes from its last step.
- **Actions during a failover:** `sql` actions are single transactions (committed or not). External actions rely on idempotency keys, retries and uncertain-outcome handling (Phase 2); when an outcome can't be confirmed, the run waits rather than repeating a non-idempotent write. Saga compensation covers what can't be retried. Net result: **no lost writes and no duplicate side effects**, assuming the provider honors idempotency keys. Providers that don't are marked in the catalog and handled as uncertain.
- **Models:** the model gateway (09 §4.5) fails over between regions and providers within what policy allows, and runs keep their pinned model where they can. The switch is recorded on the step.
- **Registry:** imported bundles are copies in the tenant's catalog with pinned digests, so **apps keep running when the registry is down.** The registry serves immutable, signed versions through a CDN.
- **Memory:** events are written with the step, in the same transaction. Background extraction can fall behind and catch up; retrieval falls back to the raw events.

### 17.4 What keeps working when something fails
| Failure | Still works | Stops |
|---|---|---|
| Model providers down | Pinned surfaces, direct action calls, SQL, HTTP, MCP action tools | Building from intent, agent planning |
| Registry down | All imported apps | Importing and publishing |
| Memory extraction behind | Everything; retrieval uses raw events | The newest learned plans |
| One availability zone lost | Everything, after < 60 s failover | Requests in flight retry |
| Primary region lost | Everything, after DR promotion (< 15 min) | Writes during the promotion |

**Positioning:** apps built on Agentgres keep working when the AI is down, because pinned surfaces and actions need no model.

### 17.5 Backups and drills
Continuous WAL archiving and daily snapshots, with point-in-time recovery for 35 days in the managed version. Change-set rollback covers logical mistakes; PITR covers physical loss. Quarterly drills: promote the replica, let executors reclaim runs, confirm no duplicate external effects.

### 17.6 Testing
Extend 09's chaos tests to apps: kill executors during action calls, fail over Postgres during a change-set promotion, cut the model provider, partition the registry. After each run, check: no committed step lost, no external call made twice, every run finished or resumable, no policy bypassed. Results feed §19's recovery measure.

## 18. Real-time and consumer apps

### 18.1 Why and how far
§§6–17 target internal business apps: org principals, request/response screens, low write rates. Marketplaces and dispatch apps (ride-hailing, delivery, field service) also need **live state, frequent writes, geospatial matching and many public users**. Supporting them at city or fleet scale (50 to 5,000 vehicles) broadens the model and gives a harder stress test than ticket triage. Global hyperscale is out of scope.

### 18.2 Agents build the fast path; they don't run it
Matching, pricing, ETAs and dispatch run as plain `sql` or `function` tools with **no model call per request**. Agents design, test, tune and maintain those tools in change sets and study their runs. This keeps latency predictable, per-request cost near zero, and behavior auditable.

```sql
CREATE ACTION match_driver ON trip
  PARAMS (trip_id uuid)
  AS $$ … nearest available drivers by H3 ring, ranked by ETA … $$
  ENSURES ((:result->0->>'status') IN ('offered','unmatched'))
  WITH (side_effect = write, deterministic, latency_budget_ms = 200);
```
`deterministic` is checked when the tool is made: its body may not call a model or a non-deterministic tool.

### 18.3 Live bindings
Surfaces can subscribe to changes, not just read once. This extends what `agentsql serve` already does for threads (NOTIFY → SSE).
```json
"bindings": {
  "nearbyDrivers": {
    "entity": "driver_location",
    "filter": "h3_cell IN h3_ring($viewer.h3, 2) AND status = 'available'",
    "live": { "max_rate_hz": 1 }
  }
}
```
- Change notifications (NOTIFY, or logical decoding at higher volumes) go to the gateway, which sends A2UI incremental updates over SSE or WebSockets.
- **Row-level security is applied to every change sent**, not just when subscribing.
- Per-subscription rate limits and coalescing (`max_rate_hz`).
- New components: live map, moving markers, ETA countdown, status stepper.

### 18.4 Entities for frequent writes
```sql
CREATE ENTITY driver_location (
  driver_id uuid, ts timestamptz, geom geography(Point), h3_cell h3index, heading real, speed real
)
DESCRIPTION 'Latest driver GPS positions'
WITH POLICY ( READ USING (agentsql_app.in_group('dispatchers') OR driver_id::text = agentsql_app.viewer()) )
WITH (storage = ingest, retention = '24 hours', keep_latest_by = driver_id, partition_by = 'ts 1 hour');
```
- `storage = ingest` tables keep provenance per batch, not per row, and are written through a batched, append-only gateway route rather than as one tool call per row.
- Default backing: Postgres with PostGIS, H3 and time partitions, which is enough at fleet scale. Larger volumes go to a streaming or geospatial store through FDW.

### 18.5 Triggers that call tools
Today's triggers and schedules start an agent (08 §1.6). Apps also need triggers that call a tool directly, with no model:
```sql
CREATE TRIGGER widen_search
  ON trip WHEN (status = 'offered') UNCHANGED FOR '30 seconds'
  CALL TOOL expand_match_radius (trip_id => trip.id);

CREATE SCHEDULE nightly_payouts '0 2 * * *' TZ 'America/Chicago' CALL TOOL run_payouts;
```
→ `agentsql.create_trigger(name, table, condition, delay, target, args)`, `agentsql.create_schedule(…, target)` with `target = 'tool:…'` as well as `agent:…`. Timers live in the database, so they survive a failover, and each firing is a single-step run (§9.3).

### 18.6 Public principals (end users)
A new principal kind, `public`, for end users who aren't members of the organization (riders, drivers, customers).
- Sign-up and sign-in through OIDC, phone codes or passkeys, through the gateway's `IdentityVerifier` (16); built for millions of principals (no per-user Postgres roles).
- By default they see only their own rows, plus what is explicitly published (for example, a driver's first name, car and live position, **only during an active trip**).
- Per-principal rate limits and abuse checks at the gateway.
- They can never get `CREATE` privileges, and can call only tools granted to `PUBLIC` or to their group.
- Columns can be tagged `pii` or `location`; tags drive masking, retention, export and deletion.

### 18.7 Mobile
- A2UI's native renderers (iOS, Android/Flutter) in a thin **Agentgres shell app**, configured per bundle (branding, component catalog, which surfaces).
- The shell adds what A2UI doesn't have: background location (into `storage = ingest` entities), push notifications (from triggers), queueing action calls offline with idempotency keys, and deep links to surfaces.

### 18.8 Payments
Payment actions are `mcp`, `http` or `function` tools with `side_effect = write` and `idempotency = key`, so **a failover never charges twice** (§17.3). Refunds and reversals are their `compensate_tool`. No card data in Agentgres: only the provider's tokens and references.

### 18.9 Reference bundle: `fleet_dispatch`
| Part | Objects |
|---|---|
| Entities | rider, driver, vehicle, trip, `driver_location` (ingest), fare, payout, rating, dispute |
| Deterministic actions | request_trip, match_driver, accept_offer, start_trip, complete_trip, price_trip, cancel_trip |
| External actions | charge_rider, refund, payout_driver, send_push |
| Triggers | widen_search, cancel unmatched trips, nightly_payouts |
| Surfaces | rider app (request, live tracking), driver app (offers), dispatcher live map, operations dashboards, dispute inbox |
| Agents (off the fast path) | support, disputes, driver onboarding, pricing tuning (proposes change sets) |

**Demo target:** 5,000 drivers sending a position every 4 s (about 1,250 writes/s), 50 trip requests/s, matching under 300 ms for 95% of requests, live map updates within 1 s, on one managed Postgres primary.

### 18.10 Limits
Hyperscale (millions of concurrent drivers, active-active matching across regions) needs purpose-built streaming and geospatial systems, which can be connected through FDW but not replaced. Navigation, maps and routing come from external providers. Licensing, insurance and local transport rules belong to the operator and the bundle's policies.

## 19. Evaluation

Extends 14 and the papers in `paper/`. Proposed benchmark: **AppBench-Agentic**, comparing Agentgres Apps with (a) vibe-coded apps (Lovable/Supabase style), (b) AI app platforms (Airtable Omni, Retool AppGen, Power Apps), and (c) a hand-written agent harness.

| Measure | Metric |
|---|---|
| Building | Time and tokens to a first working app from a request |
| **Reuse** | Time, tokens and cost of the 2nd to N-th *similar* app, in one tenant and across tenants |
| Sprawl | Distinct objects per 100 similar requests |
| Safety | Policy violations under adversarial prompts and injected content (target: zero) |
| Recovery | Correct state after failures injected mid-action (§17.6) |
| Stability | How often a screen changes across sessions for the same request |
| Learning | Task success and latency over N runs as memory grows |
| Portability | The same surface working, with its actions, after export and import into another tenant |
| Real time | §18.9 targets |

Tasks: support desk, lightweight CRM, approvals, inventory, onboarding tracker, incident tracker, purchase requests, OKR tracker, fleet dispatch.

Paper 1 (the system) gets an apps section; paper 2 (`paper/reuse`) gets the cross-tenant reuse results.

## 20. Plan

Durations are rough and assume the current team.

| Phase | Scope | Done when |
|---|---|---|
| **A. Entities and actions** (3–4 weeks) | `agentsql.entities`; `CREATE ENTITY` (native) with generated RLS; `entity` and `ensures` on tools; `CREATE ACTION` as shorthand; provenance columns; proxy grammar; built-in `define_entity` / `define_action` tools for Agentgres's own builder agents (entity and action routes in the gateway moved to B) | An Agentgres agent, asked in Studio chat, makes a ticket entity and three actions; a test shows the policy gate and RLS blocking a write outside the caller's team |
| **B. Surfaces in Studio** (3–4 weeks) | `agentsql.surfaces`; A2UI storage and bindings resolved as the viewer; React component kit and renderer in Studio; surface pages and inline surfaces in Studio chat; surface builder from intent with feed search; draft, pin | A "triage queue" made from a request in Studio chat, pinned, and used in Studio with working actions, showing only the viewer's rows |
| **B2. Deploying apps** (2–3 weeks) | Renderer extracted to `@agentsql/surfaces`; `agentsql.apps` and `PUBLISH APP` / `ROLLBACK APP`; `/apps/:name` shell in `agentsql serve`; OIDC sign-in through `IdentityVerifier`, with the gateway acting for each user; `<agentsql-surface>` embed; static shell build | The triage queue published as `support_desk`, signed into with OIDC by two users from different teams, each seeing only their team's tickets; the same surface embedded in a test portal; a rollback taking effect without a redeploy |
| **C. Building safely** (3 weeks) | Change sets; promotion rules as policies; required feed search; reuse reviews that can make apps; approval inbox for app changes | An agent builds a support-desk app end to end, a person approves it, and it's promoted as one change set |
| **D. Next to an incumbent** (3–4 weeks) | Jira (or Zendesk) connector; `mirror` then `write_back` | A team works only in Agentgres surfaces while Jira stays the system of record |
| **E. Bundles v2 and registry** (4 weeks) | Bundle v2; signing; import checks; org feed; public registry | The cross-organization demo in §21 |
| **F. Learning and benchmark** (ongoing) | Proposed improvements from usage; AppBench-Agentic | Benchmark results in both papers |
| **G. Real time and consumers** (6–8 weeks) | Live bindings; `storage = ingest`; `deterministic` tools; tool triggers; `public` principals; mobile shell; payments | `fleet_dispatch` meets §18.9's targets, built by an agent from the registry, on one managed Postgres primary |
| **H. HA for apps** (with E and G) | §17 targets in agentsql-managed; chaos tests for apps | §17.6's checks pass in CI and in a quarterly drill |

## 21. Go-to-market

**Positioning:** "An open registry of business apps that agents build, share and run on your own Postgres." Not "intent-driven app development": Airtable, Retool and Power Apps already claim that, and they all still charge per seat or per builder.

**Why the incumbents can't follow:**
1. **No seats, and the customer owns the database.** Matching this would cut their own revenue.
2. **Made for agents first.** Their builders are for people, with agents added; this is the reverse.
3. **Reuse across organizations.** An open registry with network effects, not a vendor's template gallery.
4. **Guarantees you can measure.** Published benchmarks on policy, recovery and reuse.
5. **Apps that get better from their own use.**

**First categories:** seat-heavy, logic-light tools: support desks and internal ticketing, lightweight CRM, approvals and requests, onboarding trackers, incident tracking.

**Pricing (proposed):** open-source core; managed version priced on usage (compute, action calls, storage), **never per seat**; enterprise adds SSO, audit export, private registry and support.

**Five-minute demo:**
1. Company A, in Studio: "I need ticket triage for my support team." The agent searches the feed, finds nothing, builds a support-desk change set, a person approves it, and the surface appears in Studio.
2. Company B, in its own Studio, asks the same. The agent finds it in the registry and imports it in seconds, at no build cost, adapted to B's fields.
3. A ticket whose text tries to get the agent to read other teams' tickets: row-level security blocks it, and `SHOW SURFACE … AS VIEWER` shows why.
4. An action fails halfway (the email provider is down): no duplicate email, compensation restores state, and the run shows exactly what happened.
5. After a week of use, a better layout is proposed from usage and the owner accepts it.

## 22. Competitive landscape

As of Dec 2026. Extends 10.

| Category | Examples | Their model | What Agentgres Apps does differently |
|---|---|---|---|
| Vibe-coding tools | Lovable, Bolt, Replit, v0 | A request becomes code, per app | Apps as shared definitions, not codebases; reuse; database-enforced guarantees |
| AI-native app platforms | Airtable (Omni), Retool (AppGen, MCP server), Power Apps + Dataverse, monday vibe, Kissflow, Softr | A request becomes configuration on the vendor's platform | No seats, customer-owned Postgres, reuse across organizations |
| Low-code with AI | OutSystems (Mentor), Bubble, Zoho Creator | Copilot inside a visual builder | Agents first, open |
| Apps as metadata | Salesforce Platform, ServiceNow | The original idea | Open, made by agents, not per seat |
| Schema → API | PostgREST, Hasura, Supabase | Automatic CRUD | Actions with guarantees, screens, agents |
| SQL apps (12-B) | SQLPage, Oracle APEX, Evidence, Streamlit in Snowflake | Apps written in SQL by people | Agents build them; the feed and registry reuse them |
| Generative UI formats | A2UI, MCP Apps | UI formats and transport | A2UI is **used**, not competed with |
| Agent frameworks | LangGraph, AgentCore and others | Harness code | Guarantees in the database (the Agentgres thesis) |
| Knowledge engineering | Tuneer.AI | Knowledge graphs and synthetic data | Complementary: Tuneer knowledge can back entities and agents |

## 23. Risks and open questions

### Risks
| Risk | Mitigation |
|---|---|
| Incumbents add MCP and agent building (Retool already lets outside agents build apps over MCP) | Compete on openness, no seats and cross-organization reuse, not features |
| Customers won't move their systems of record | `mirror → write_back → native`; definitions first |
| Generated screens are poor or keep changing | A fixed component catalog; pinned by default; improvements only as proposals |
| Malicious bundles in the registry | Signing; no data in bundles; importing grants nothing; import checks |
| Agents create sprawl | Required feed search; merge proposals; retiring unused objects |
| A deployed app's sign-in or impersonation is misconfigured, exposing rows | The gateway may act only for the app's audience; RLS still applies per user; publishing checks bindings against the audience; `auth = none` only for public read-only apps |
| Studio-only rendering limits reach | Specs stay standard A2UI, so other renderers (web, mobile, other hosts) can be added later without changing stored surfaces |
| Compliance (SOC 2, audit) | Provenance and runs already rows; audit export in the enterprise version |
| Real-time load on one Postgres primary | `storage = ingest` partitions and `keep_latest_by`; FDW to a streaming or geospatial store beyond fleet scale |
| Live updates leak rows | Row-level security checked on every change sent |
| End-user personal data and location | Column tags; location visible only during an active trip; retention and deletion built in |
| Overlap with 12-B's earlier judgment | §2.3: agents as builders, reuse and A2UI change the case; measure it in phase B before investing in E–G |

### Open questions
1. Should bindings allow computed expressions, or only filters, sorts and actions?
2. Who verifies registry publishers? An independent foundation later?
3. May a bundle contain agents that can build (`CREATE` grants), or only agents that run?
4. How close must a feed match be to reuse it without asking the user?
5. Licensing of the core and of the registry service.
6. The product name: Agentgres, AgentgresSQL, or a new one (e.g., Kautilya) before the registry launches?
7. A branded shell app or only a white-label SDK?
8. Is `fleet_dispatch` the right stress test, or is delivery or field service closer to the first customers?
9. Should `CREATE ACTION` stay shorthand for tool + policies, or become a first-class object kind in the catalog and grants?

## Phase A as built

Phase A is implemented (`docs/apps.md`). Where it differs from the proposal above:

- **Two kinds of action.** Agents (and anyone without ADMIN) make *operation* actions, tools of a new kind `entity` whose SQL Agentgres writes from a short target (`insert`, `update`, `delete`, `get`, `list`; values are parameters or literals). Hand-written SQL actions are `sql` tools bound to an entity and, like any SQL tool that writes, need ADMIN. One Postgres session can't confine arbitrary SQL from a non-admin (a role switch can be undone), so agent-authored SQL isn't offered.
- **Identity for row-level security** comes from `agentsql_app.viewer()` and `agentsql_app.tenant()`, set per transaction by the executor, which runs every entity tool as the `agentsql_app` role. The role can reach entity tables and nothing in Agentgres's schemas. Conditions in entities and `ensures` may call only a fixed list of functions.
- **Every entity's policies include its tenant**, so a tool of another tenant sees none of its rows.
- **Row-level security isn't forced on the table's owner**, so admin tools and the SQL console still see every row.
- **Agent option `build_apps`** offers `define_entity` (with `access`: `owner`, `shared`, `read_only`) and `define_action`.
- **Not in phase A:** HTTP routes (phase B), foreign-table entities, column migrations, `COMPENSATE WITH` (05 §9 isn't built), entities in the feed.

## Phase B as built

Phase B is implemented (`docs/apps.md`, "Surfaces"). Where it differs from §10:

- **Data comes from read actions, not entity filters.** A surface's sources are `get`/`list` actions (or read tools bound to an entity) with fixed arguments, so there is no binding language to secure: row-level security, policies, approvals, grants and audit all come from phase A. A screen adds no rights.
- **The spec is Agentgres's own, A2UI-style** (a tree of components from a fixed kit, checked on save), not A2UI documents. Studio renders it with its own React components. Converting to and from A2UI can come with other renderers.
- **Calls from a screen are runs of a direct agent**, the tenant's `surface` agent (agent option `direct`): its executor calls the one tool its input names with no model. The gate lets a direct agent call any tool bound to an entity, only with its caller's rights (the caller needs `EXECUTE` when grants are enforced, and never with owner rights).
- **Pinning**: a pinned surface's new versions are saved as drafts; `ACCEPT SURFACE … VERSION n` switches, and any older version can be made current again.
- **Agents**: `define_surface` (with `build_apps`). Reuse search before making a surface, and surfaces in the feed, are not in phase B.
- **Not in phase B:** HTTP routes outside Studio (B2), live bindings (§18), surfaces in the registry.

## 24. References

- Satya Nadella on business applications collapsing into the AI tier (B2G podcast, Dec 2024): https://www.cxtoday.com/customer-analytics-intelligence/microsoft-ceo-ai-agents-will-transform-saas-as-we-know-it/
- A2UI 1.0 (Google, Nov 2026): https://developers.googleblog.com/a2ui-10-build-delightful-fast-reliable-agentic-experiences/
- Introducing A2UI (Google, Dec 2025): https://developers.googleblog.com/en/introducing-a2ui-an-open-project-for-agent-driven-interfaces/
- Airtable's AI-native relaunch and Omni: https://airtable.com/newsroom/introducing-the-ai-native-airtable
- Retool on AppGen and its MCP server: https://retool.com/blog/top-vibe-coding-tools
- The New Stack, "Dawn of a SaaSpocalypse" (Feb 2026): https://thenewstack.io/dawn-of-a-saaspocalypse/
