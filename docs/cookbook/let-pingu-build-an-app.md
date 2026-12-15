# Let Pingu build an app for you

**You want** an app without writing the definitions yourself.

Ask Pingu in Studio, describing who uses it and what they do:

> *"Build a simple expense app. Employees submit expenses with an amount, a category and a note. Managers see their team's pending expenses and approve or reject them. Anything over $1,000 also needs finance."*

Pingu hands it to `app_builder`, the app builder that ships with Agentgres (the `build_apps` option and the **build-app** skill). It runs as you, and:

1. works out the people, the records, their states and who may see and change what;
2. defines the entities (with access rules), actions, automations and any connectors;
3. makes one screen per kind of user;
4. tries every action before answering.

The screens appear in the chat and in Studio → **Apps**; **Open full screen** gives a phone-friendly page.

## What it can and can't do

- Everything it defines is owned by it (`agent:super_agent`), recorded with the conversation it came from, and goes through the same checks as yours. Its access rules are limited to safe conditions over the row and the viewer.
- It can't write raw SQL actions (only operations Agentgres writes the SQL for).
- A screen you **pin** isn't replaced when it makes a new version: its change waits as a draft for you to accept.
- With grants enforced, it needs `CREATE ENTITY` and `CREATE TOOL:entity`, and so do you when it acts with your rights.

## Try the demo

```bash
npx tsx examples/apps/ride-demo.ts
```

An agent builds a ride-hailing app; simulated drivers and riders use it around Chicago, with automations dispatching each request to the nearest driver. Open the printed Studio link.

Give any agent the same ability: `CREATE AGENT builder MODEL claude TOOLS () INSTRUCTIONS '…' WITH (build_apps)`.

## Why it works this way

- **The same building blocks, the same rules:** what Pingu defines is checked exactly like what you define, and owned by it, so you can see and change it.
- **It thinks about people and access first,** because that's what's hardest to fix later.
- **Pinned screens aren't replaced:** once you're happy with a screen, Pingu's later changes wait for your OK.
