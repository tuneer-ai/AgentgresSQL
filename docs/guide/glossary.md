# Words used in these docs

| Word | What it means |
|---|---|
| **Agent** | An AI assistant set up for a job: a model, instructions, the tools it may use, and limits. In Agentgres it's a few rows in the database |
| **Model** | The AI that does the thinking, such as Claude. Agentgres calls it through its provider (Anthropic, or Amazon Bedrock) |
| **Tool** | One specific thing an agent can do: run a particular query, call a particular API, run code, ask another agent |
| **Read / write tool** | A read tool only looks; a write tool changes something. Writes are handled with extra care (not really run in tests, never repeated after a crash) |
| **Policy** | A rule, written as a condition, that every proposed action must meet. If it isn't met, the action is denied, held for approval, or just noted |
| **The gate** | The check in the database that applies your policies to every action before it happens |
| **Approval** | A request for a person to allow an action a policy held back. The work waits, costing nothing, until someone decides |
| **Run** | One piece of work by an agent, from the request to the answer |
| **Step** | One thing done during a run: a tool call, a plan update, the final answer. Every step is saved |
| **Executor** | A worker program that carries out runs: it calls the model and the tools. Run one or many; they can stop and start at any time |
| **Studio** | The web app for building agents, chatting, approving and looking at what happened |
| **Pingu** | The ready-made assistant that comes with Studio. Every agent introduces itself as Pingu |
| **Skill** | A written procedure ("how we do a rollback") an agent loads only when a task calls for it |
| **Subagent** | An agent another agent asks for help, the way a manager hands a task to a specialist |
| **Memory** | What agents keep from past work: plans that worked, and facts |
| **Plan** | The steps that solved a kind of request, saved and offered to the next similar request |
| **Eval** | A test: a set of example requests, with answers checked and scored |
| **Shadow run** | A trial on a real request where changes are recorded, not made |
| **Replay** | Running a past request again, on a new model or version, with the tools' original answers |
| **Idempotency key** | A label that stays the same when an action is retried, so the system receiving it can tell it's already done |
| **Connection** | An outside service (Notion, GitHub…) you've signed in to, so agents can use it |
| **MCP** | Model Context Protocol: a common way for services to offer tools to AI agents |
| **Entity, action, surface** | The parts of an app: a table of records, an operation on them, and a screen |
| **Tenant** | A separate space (a team, a customer) whose agents and data are kept apart from others' |
| **Principal** | Who is acting: a person or a service. Used for permissions and as the approver |
| **The proxy** (agentsql-proxy) | A small program that lets any database tool understand Agentgres commands like `CREATE AGENT` |
| **SQL** | The standard language for working with databases. Agentgres adds commands for agents to it |
| **`env:NAME`** | A reference to a secret kept in a machine's environment, so the secret itself is never stored |
