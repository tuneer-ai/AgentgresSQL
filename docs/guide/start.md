# Choose how to use Agentgres

There are four ways in. They all do the same things and create the same agents, so you can mix them: build in Studio, script in SQL, and connect your app over HTTP.

| If you… | Start with | You'll need |
|---|---|---|
| Want to click, not code | [Studio](start-studio.md) | A browser |
| Know SQL, or want agents defined in files you can review | [SQL](start-sql.md) | psql or any SQL tool |
| Are connecting a website, app or another service | [The REST API](start-rest.md) | `curl`, or any HTTP client |
| Are building a Node.js / TypeScript app | [TypeScript](start-typescript.md) | Node.js |

Each page walks through the same example, so you can compare them:

1. **Some data:** a table of orders.
2. **Tools:** "look up an order" and "refund an order".
3. **An agent** that uses them.
4. **A rule:** refunds over $500 need a person's approval.
5. **Use it:** ask it something, approve a big refund, see what it did.

Before you start, [install and run](install.md) Agentgres, with a model added (Studio → Settings → Add model).
