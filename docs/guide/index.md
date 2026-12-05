# What Agentgres is

## In one paragraph

Agentgres lets you put AI agents to work on real tasks, such as answering customers, handling refunds, running reports or managing tickets, **with rules they can't break**. You describe each agent: what it's for, what it's allowed to do, and the rules it must follow. Every time the agent wants to act, the rules are checked first, inside your database, and everything it does is written down. If a rule says a person must approve, the work waits for one.

## A story

Imagine a support team that wants an AI assistant to handle refund requests.

- **Without Agentgres**, they write a long prompt: "Look up the order. Check for fraud. Never refund more than $500 without asking a manager." It works most days. Then one day a customer writes a convincing message and the model refunds $2,000. Nobody knows exactly what happened until someone digs through logs.
- **With Agentgres**, the assistant is given exactly two abilities, "look up an order" and "refund an order", and a rule: refunds over $500 need a manager. When the model tries to refund $2,000, the rule stops it before any money moves, and a manager sees a request in their inbox. Whatever the outcome, there's a complete record: what was asked, what the agent looked up, what it tried, who approved it.

The model still does what it's good at: understanding the customer and deciding what to do. Agentgres makes sure what it *does* stays within bounds.

## What you can build

- A **support assistant** that answers from your data and handles routine requests, with approvals for anything unusual.
- An **operations assistant** that investigates incidents, follows your runbooks, and only restarts production with a person's OK.
- A **research or analysis assistant** that reads documents and spreadsheets and produces reports, charts and decks.
- **Small apps** (a ticket queue, bookings, expense approvals) that people use through screens and agents use through the same operations.
- An assistant that works in **Notion, GitHub, Linear, Jira, Stripe** and the other tools your team uses.

Agentgres comes with **Pingu**, a ready-made assistant that can do much of this out of the box.

## How you use it

- **[Studio](start-studio.md)**, a web app: chat with agents, approve their requests, build agents with forms, see everything they did. Most people only need this.
- **[SQL](start-sql.md)**, if you're technical: everything in Studio is also a command, like `CREATE AGENT` or `RUN AGENT`, so agents can be scripted, reviewed and versioned like code.
- **Your own app**, through the [REST API](start-rest.md) or the [TypeScript library](start-typescript.md).

## Where it runs

On a PostgreSQL database, the most widely used open-source database (or on a small built-in one for trying it out), with one or more worker programs that do the AI calls. You run it yourself; your data stays where it is.

## Read next

1. [The ideas behind Agentgres](why.md): why it's built this way, in plain words.
2. [Words used in these docs](glossary.md).
3. [Install and run](install.md), then [choose how to start](start.md).
4. [All features](../features/all.md), the full list, and [Features in depth](../features/index.md): each part of Agentgres explained, with screenshots.
5. The [cookbook](../cookbook/index.md): a recipe for each thing you might want to do.
