# Get started with Studio (no code)

Studio is Agentgres's web app. This page builds a small support agent that looks up orders and refunds them, with a rule that refunds over $500 wait for a person, entirely by clicking. (One step pastes a few lines of SQL to create sample data; that's the only typing.)

Start Studio with an executor, the worker that does the AI calls, and open the link it prints. (In these screenshots the model is a stand-in that plays back fixed steps, so yours will word things differently.)

```bash
agentsql studio --db "$DB" --executor
```

## 1. Add a model

**Settings → Add model.** Choose a provider (Anthropic, or Amazon Bedrock), the model, and the *name* of the environment variable that holds your key (for example `ANTHROPIC_API_KEY`).

**Why only the name?** Your key is never stored in the database. The executor reads it from its own environment when it needs it, so nothing in Agentgres can leak it.

![Settings: the model list shows each model's key as a reference like env:ANTHROPIC_API_KEY](images/studio-settings.png)

## 2. Try Pingu first (optional, 1 minute)

**Templates → Pingu → Import**, choosing your model. Then go to the **Pingu** home page and ask: *"What can you do?"* Attach a file with **+** and ask about it. This is the quickest way to see an agent working.

![The Pingu home page: a box to ask anything, with the agent and model pickers](images/studio-home.png)

## 3. Some data

Open the **SQL console** and run:

```sql
CREATE TABLE orders  (id text PRIMARY KEY, customer text, amount numeric, status text DEFAULT 'delivered');
CREATE TABLE refunds (id serial PRIMARY KEY, order_id text, amount numeric, reason text, at timestamptz DEFAULT now());
INSERT INTO orders VALUES ('A-1042', 'Ada', 42), ('A-2001', 'Ada', 900);
```

**Why tables?** Agents work on your data where it already lives; nothing is copied into a separate AI system.

## 4. Two tools

**Tools & integrations → New tool → SQL query.**

- **Name** `get_order`. **Description** "Look up an order: customer, amount, status". Under **Parameters**, add `order_id` (string). Under **Query**, in **SQL**:
  `SELECT id, customer, amount, status FROM orders WHERE id = :order_id`. Leave **Side effect** on **Reads only**. Save.
- **New tool → SQL query** again: **Name** `issue_refund`, **Description** "Refund an order". **Parameters** `order_id` (string), `amount` (number), `reason` (string). **SQL**:
  `INSERT INTO refunds (order_id, amount, reason) VALUES (:order_id, :amount, :reason) RETURNING id`. Set **Side effect** to **Changes something**. Save.

**Why tools?** The agent can only do these two things. It fills in `order_id` and `amount`; it can't write its own queries. **Why mark writes?** Things that change the world are handled with extra care: not really performed in tests and trial runs, and never repeated after a crash.

Each form shows the SQL it will run, at the bottom. That's the same SQL you'd write by hand.

![The issue_refund tool: name, description, parameters and query on the left; the SQL it saves on the right](images/studio-new-tool.png)

## 5. The agent

**Agents → New agent.**

- **Name** `support`, your **model**.
- **Instructions:** "You help customers with their orders. Look the order up before doing anything. Refund a damaged or missing order in full. Never refund more than the order amount."
- **Tools:** tick `get_order` and `issue_refund`.
- **Answer:** keep **Structured fields** and add `decision` (string, allowed values `refunded, declined, need_info`) and `reply` (string).
- **Max steps** 10, **Budget per run** 0.25.

Save.

**Why answer fields?** The final answer is checked against them, so a program can rely on `decision` being one of three values. `reply` is what the chat shows. **Why a budget?** It's a ceiling, so a confused agent can't run up a bill.

![The agent form: name, model, instructions and tools, with the CREATE AGENT statement it saves](images/studio-new-agent.png)

## 6. The rule

**Policies → New policy.**

- **Name** `refund_cap`. **Applies to:** a tool; **Which:** `issue_refund`; **When:** before a tool call.
- **Check:** `:amount <= 500 OR approval_granted()`
- **If it fails:** require approval. **Approver role** `finance`, **Expires after** 4 hours.
- **Message:** "Refunds over $500 need finance approval".

Save.

**Why a rule, when the instructions could say it?** Instructions are requests the model usually follows. A policy is checked by the database every time the agent tries to refund, before anything happens, so it always holds. `:amount` is the amount the agent proposed.

![The Policies page lists refund_cap: applies to issue_refund, before a tool call, asks for approval](images/studio-policies.png)

## 7. Use it

Go to the **Pingu** page, choose the **support** agent in the picker, and ask:

> *Order A-1042 arrived broken, can I get a refund?*

The reply streams in. Open **steps** under it to see what it did: it looked the order up, then refunded $42.

![The chat: the steps (get_order, then issue_refund) and the reply "I've refunded $42.00 for order A-1042"](images/studio-chat-refund.png)

Now ask:

> *Order A-2001 never arrived.*

The agent tries to refund $900, and the rule holds it. An **approval card** appears in the chat (and in the **Inbox**). Click **Approve**, give a reason, and the agent finishes. Or **Deny**: the agent sees your reason and tells the customer.

![An approval card in the chat: refund_cap holds a $900 refund for finance, with Approve and Deny](images/studio-chat-approval.png)

**Why can it wait?** While waiting, nothing is running and nothing costs money, so it can wait for hours.

## 8. See what happened

- **Runs:** open the run for the turn-by-turn timeline: each tool call, its inputs and results, the rule's decision, who approved, the cost.
- **Feed:** every finished run. 👍/👎 records whether it went well, which helps the agent learn.
- **Usage:** what it cost.

![A run: the timeline of turns and tool calls, the input and output, and its cost](images/studio-run.png)

## Where next

- Connect Notion, GitHub and others on **Connections**: [Connect your apps](../cookbook/connect-your-apps.md).
- Let it learn from what worked: [Let agents learn](../cookbook/learn-from-runs.md).
- [A tour of every Studio page](studio.md).
