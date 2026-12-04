# The ideas behind Agentgres

This page explains why Agentgres is built the way it is, in plain words. You don't need it to get started, but it makes everything else make sense.

## The problem

An AI agent is a language model that can **do things**: look up an order, issue a refund, post a message, change a file. That's what makes agents useful, and it's also what makes them risky.

A model is good at deciding *what* to do. It isn't reliable at following rules. You can write "never refund more than $500 without approval" in its instructions, and most of the time it will obey. But "most of the time" isn't good enough when real money, real customers or real systems are involved. A model can misread a situation, be talked into something by a clever message, or simply make a mistake.

Most agent frameworks put the rules in the prompt and hope. Agentgres takes a different approach.

## Idea 1: Rules live outside the model

**The everyday version:** a new employee at a bank can be brilliant, but the system they work in still won't let them move more than $10,000 without a manager's sign-off. The rule isn't in the employee's head; it's in the system.

**In Agentgres:** the model only ever *proposes* an action. Before anything happens, the database checks that proposal against your rules, called **policies**. If a rule says no, the action simply doesn't happen, and the model is told why so it can take another path. This check is the **gate**.

**What you get:** rules that hold no matter what the model decides, or what anyone types to it. "Refunds over $500 need approval" stops being a request and becomes a fact.

## Idea 2: Put agents in the database

**Why a database?** Because the database is already where your business data and your business rules live, and databases are very good at three things agents need:

- **Checking rules reliably.** Databases have enforced rules (constraints, permissions, triggers) for decades. The gate is one of those mechanisms.
- **Keeping records.** Every action an agent proposes, every decision the gate makes, every result, every approval is saved as a row, the way an order or a payment is. So "what did the agent do last Tuesday, and who approved it?" is an ordinary query, not a hunt through log files.
- **Not losing work.** Databases are built so a crash never leaves things half-done. Agentgres uses that so agents survive crashes too (Idea 5).

There's a practical win too: the agent, its rules and your data sit side by side. A rule can say "only if this customer has no open disputes" by simply looking at your disputes table.

**Agents become data.** An agent is a few rows: which model, which tools, which instructions, which rules. You create them with SQL (`CREATE AGENT …`), or with forms in Studio that write the same SQL. That means versioning, export, import and review work the way they do for any other data.

## Idea 3: Give agents specific tools, not open access

**The everyday version:** you give a contractor a key to the shed, not to the whole house.

**In Agentgres:** an agent can't run any SQL or call any URL it likes. It gets a list of **tools**, each one a specific, named ability with typed inputs: "look up an order by ID", "refund an order". You write the query or choose the API; the agent only fills in the blanks.

**What you get:**

- **No surprises:** the agent can only do what its tools allow.
- **No injection:** the inputs are passed as data, never pasted into code.
- **Rules can be precise:** a policy on "refund an order" knows exactly what an amount is.

Tools are marked **read** or **write**. Reading is safe to repeat and to try out; writing changes the world. That one label lets Agentgres try agents safely (write tools aren't really run in tests and trial runs) and retry safely after a failure.

## Idea 4: Some decisions need a person

**The everyday version:** a manager's approval on an expense report.

**In Agentgres:** a policy can say "this needs approval" instead of "no". The agent's work pauses, a request appears in Studio's Inbox (or wherever you want it), and a person approves or denies with a reason. If they deny, the agent is told why and carries on another way.

**Why it's built this way:** while waiting, the paused work holds nothing: no running process, no cost. It can wait minutes or days. That matters because people aren't available on demand, and a system that ties up a worker while waiting can't afford to ask.

## Idea 5: Work survives crashes

Agents can take minutes and many steps. Over that time, computers restart, networks drop and services fail.

**In Agentgres:** the slow work (calling the model, calling tools) is done by **executors**: simple workers that pick up work from the database, do one step, and write the result back. If one disappears mid-task, another picks the task up from the last finished step.

**But what about an action that was half-done?** Each step that changes something carries an **idempotency key**: a label that stays the same if the step is retried. Your systems use it to recognise "I've already done this one" and not do it twice. So a crash never means two refunds.

**What you get:** you can run as many executors as you need, add and remove them freely, and not worry about what happens when one fails.

## Idea 6: Try before you trust

You'll change agents: new instructions, a newer model, an extra tool. How do you know the change is an improvement?

- **Evals** run a set of test cases through the agent, where writes and outside calls are faked with answers you provide, and score the results. Nothing real happens, so you can run them as often as you like.
- **Shadow runs** let a new version handle real requests, but only *record* what it would have changed instead of doing it.
- **Replay** re-runs a real past request on a new model or version, with the same results the tools gave last time, so you can compare.
- **Gated releases:** an agent can require that a new version passes its eval before it can be switched on.

The reason all this is possible is Idea 3's read/write label: Agentgres always knows which actions are safe to really perform.

## Idea 7: Learn from what worked

**The everyday version:** an experienced employee doesn't re-think how to process a refund every time; they remember the steps.

**In Agentgres:** when a task succeeds, the steps that worked are saved as a **plan**, along with the kind of request it was for. The next time a similar request comes in, the plan is handed to the agent as a checklist. It still decides and still passes every rule, but it doesn't start from scratch. That makes repeat work faster and cheaper, and more consistent.

Agents can also remember **facts** (who owns which system, what a person prefers), each kept as one person's, a team's, or everyone's, so personal things stay personal.

## Idea 8: Secrets never go in the database

API keys and passwords aren't stored in Agentgres. A model or tool stores a *reference* like `env:ANTHROPIC_API_KEY`, meaning "read it from the environment of the machine doing the work". When you connect a service like Notion or GitHub, its sign-in is stored encrypted, with a key the database doesn't have. So a copy of the database, a backup, or someone reading tables can't leak your keys.

## Idea 9: One assistant, many specialists

Pingu is the assistant people talk to. Behind it you can have any number of specialist agents (a refund agent, an on-call agent, an app builder), each with its own tools and rules. They all present themselves as Pingu, so people deal with one assistant, while each specialist does what it's allowed to do and nothing more.

## Idea 10: Big jobs spread across many machines

**The everyday version:** a manager with a pile of 200 customer files doesn't read them one by one. They split the pile among the team, everyone works at once, and the manager pulls the results together. The company's rules still apply to every person and every file.

**In Agentgres:** the same happens at three levels.

- **Several actions at once.** When the model asks for several tools in one turn ("look up the order *and* the customer's history"), each is checked by the gate and the allowed ones run together.
- **Several helpers at once.** An agent can hand pieces of a job to other agents (sub-agents), or with one call (`map_agent`) give every item of a list to a helper, a few at a time. Each one is its own task saved in the database, so **any executor on any machine can pick it up**. Ten sub-agents can run on ten machines.
- **Waiting costs nothing.** While its helpers work, the agent that handed out the work is paused in the database. It holds no machine, and it carries on wherever there's room once they've all finished.

**Why the database makes this work:** every task, every step and every result is a row, so it doesn't matter which machine does what. Executors take the next waiting task (two can never take the same one), and if a machine dies, another takes over from the last finished step (Idea 5).

**And the rules still hold.** Every helper's every action goes through the gate, with its own rules and those of the agent that asked. Spreading the work out never means spreading the risk.

**What you get:** add machines to go faster, with no change to your agents, and the same rules, records and approvals as a single agent.

See [Parallel work and scale](../features/parallel-work.md) for how it works and its limits, and [How Agentgres compares](compare.md) for how other tools handle this.

## How it fits together

```
 1. You (or your app) ask for something.
 2. An executor gives the request to the model, with the agent's instructions and tools.
 3. The model proposes an action: "refund order A-2001, $900".
 4. The database's gate checks it against the rules:
       allowed → the executor performs it and records the result
       blocked → the model is told why and tries another way
       needs approval → the work pauses until a person decides
 5. Repeat until the model gives its answer, which is checked too.
 6. Everything above is saved, and what worked is remembered.
```

Next: [the words used in these docs](glossary.md), then [install and run](install.md).
