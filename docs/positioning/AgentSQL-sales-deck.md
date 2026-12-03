# Agentgres — Design-partner deck

*For first conversations with platform, security and risk leaders. 12 slides, about 20 minutes plus a live demo. Every claim matches what is built as of Nov 2026. Measured numbers say how they were measured; future work is labeled.*

---

## 1. Title

# Agents your security team can say yes to

The model proposes each action. Your database decides whether it runs.

*Mahesh Mishra · Agentgres · Design-partner preview*

> **Notes:** Don't open with SQL or architecture. Open with the problem they already have: agents that work in a demo but can't get approved for production.

---

## 2. Where agent projects stall

**The pilot works. Then someone asks:**
- "Can it do anything we didn't allow?"
- "Who approved that refund?"
- "What happens if it crashes halfway through a payment?"
- "Can you show me everything it did last Tuesday, and why?"
- "How do we stop it from spending $10,000 on model calls?"

**If the answer is "the prompt tells it not to," the project stops here.**

> **Notes:** Ask which of these questions their security or risk team has already asked. Usually it's most of them. Let them talk; this is your discovery.

---

## 3. Why today's answers don't satisfy a reviewer

| What teams do today | Why a reviewer pushes back |
|---|---|
| Rules written into the prompt | The model can ignore them, and nothing records that it was asked |
| Checks written into application code | Each team writes its own; another client or a bug skips them |
| Logs and traces | They show what happened afterward; they don't stop anything |
| Retry on failure | A retry after a crash can send the same payment twice |

**Every team rebuilds these safeguards, and every reviewer has to re-check them.**

---

## 4. What Agentgres does

**The model proposes. The database decides. Every decision is kept.**

1. **Before every action**, the database allows it, blocks it, or holds it for a person to approve.
2. **Every step is recorded** with the decision, the rule versions that made it, and the cost.
3. **After a crash**, runs continue from the last recorded step without repeating an action that can't safely run twice.
4. **Successful runs are learned from**, so later runs can reuse plans that worked. Those runs are still checked.

It runs on Postgres you already operate, or embedded in an application with no server.

> **Notes:** This is the one slide they must remember. Say the first line twice.

---

## 5. Demo: a refund agent

| Moment | What you see |
|---|---|
| **A rule blocks an action** | The agent tries to refund before checking fraud. Blocked before the payment call is made, with the reason recorded. The agent recovers and does it in the right order. |
| **A person approves** | A $900 refund waits. Finance approves in the inbox; the run continues. Nothing ran in the meantime, and no compute was used while it waited. |
| **A crash mid-payment** | The worker is killed right after the payment call. The run resumes on another worker, and the customer is refunded exactly once. |
| **The audit question** | "Show every refund over $500 last week, who approved it, and the rule version that applied" is one query. |
| **It gets better** | Later refunds reuse the plan that worked, and the feed shows every run as it finishes, with 👍/👎 feedback that scores the plans. |

> **Notes:** Run the demo live. The crash moment lands best: kill the process on screen. Rehearse it.

---

## 6. What your security team gets

| Their question | Agentgres's answer |
|---|---|
| Can it do anything we didn't allow? | Every tool and agent call is checked before it runs. Agents and the people who start them hold grants; with security turned on, an action needs both. |
| Who approved this? | Approvals are recorded with who decided and why. With security turned on, only people granted the right to approve under a rule can approve, and they can't record a decision in someone else's name. |
| What did it do, and why? | Every step, decision, rule version and cost is stored and can be queried. Any run can be replayed. |
| Can a rule change break things? | A new version of a rule must pass its tests before it takes effect. |
| What if it fails mid-action? | An action is resent only if the tool can safely receive it twice; otherwise the agent is told the outcome is unknown. |
| Personal data? | Rules can check outputs for personal data and secrets. Learned facts refuse them. |

> **Notes:** Leave this slide up during Q&A. It's the one their CISO will want a copy of.

---

## 7. What your platform team gets

- **Your infrastructure.** Postgres 16 or embedded (PGlite). No extensions or special server settings. Your models: Anthropic or Amazon Bedrock.
- **Your tools as they are.** SQL, HTTP APIs, MCP servers, AWS Lambda, code in a sandbox, and other agents.
- **Workers that scale out.** Stateless executors coordinate only through the database. Add more to go faster.
- **Safe changes.** Replay a past run with a new model or agent version and compare. Test sets must pass before a new agent version goes live.
- **One place to operate it.** Studio: agents, runs, approvals inbox, feed, memory, evals, usage, and a SQL console.

---

## 8. What finance and operations get

- **Spending limits** that apply across an agent and every agent it calls, enforced before each action.
- **Cost per successful run**, by agent, as a query, not an estimate.
- **Fewer model calls over time.** On a fixed test workload, reused plans cut model calls by 19% (96% of runs reused a plan).

*Measured with a scripted test model in our evaluation. A real-model measurement is part of the design-partner program.*

> **Notes:** Be upfront about the caveat. Offer to measure it on their workload. That's a reason to become a design partner.

---

## 9. How it compares

| | Cloud agent platforms (AWS, Databricks, Snowflake) | Durable workflow tools (Temporal, DBOS) | Memory libraries (Mem0, Letta) | **Agentgres** |
|---|---|---|---|---|
| Check before every action, incl. outside services | Some, inside their cloud | — | — | ✓ |
| Approvals and spending limits in the same check | Varies | — | — | ✓ |
| Crash recovery for steps a model chose | Varies | ✓ | — | ✓ |
| Learns which plans work, still checked | Text memories | — | Text memories | ✓ |
| Runs on your Postgres, any cloud or on-prem | — | ✓ | ✓ | ✓ |

*From public documentation, November 2026. Many products cover one or two columns; we haven't found one that covers all of them.*

> **Notes:** Don't trash competitors. "Use Temporal for workflows, Mem0 for chat memory. When an agent takes actions you have to defend, the check has to sit under it."

---

## 10. Where it is today

**Working now**
- The check before every action, approvals, spending limits, grants, crash recovery, replay, evals, learned plans, Studio and the feed
- Runs on Postgres 16 and embedded PGlite. Tested in CI on both.

**Not yet, on the roadmap**
- Locking the database down so the checks are the only way in (today, someone with direct table access can get around them)
- Outside tools verifying the decision themselves, so a compromised worker can't call them directly
- Requiring a different person to approve than the one who started the run
- Single sign-on and per-user sign-in to connected apps
- Results measured with real models on real workloads

> **Notes:** Showing the gaps builds trust with security buyers. They'll find them anyway, and it frames the design-partner program.

---

## 11. The design-partner program

**What you get**
- One agent you care about, running in production-like conditions within 6 weeks
- Its rules, approvals and spending limits set up with your security team
- A report: every action checked, approval times, cost per successful run, and how much plan reuse saved
- Direct input into the roadmap, and preferred terms later

**What we ask**
- One agent use case that takes real actions (refunds, account changes, ticket routing, infrastructure changes)
- A platform engineer and a security reviewer, about 2 hours a week
- Permission to use anonymized results

| Weeks 1–2 | Weeks 3–4 | Weeks 5–6 |
|---|---|---|
| Pick the use case, connect tools, write the rules with security | Run in shadow mode: real requests, no real effects | Turn on live actions with approvals; measure and report |

---

## 12. Close

# The model proposes. Your database decides.

**Next step:** a 45-minute working session with your platform lead and a security reviewer. Bring one agent use case. We'll write its rules together.

---

## Appendix: objections

| They say | You say |
|---|---|
| "We already use LangGraph / CrewAI." | Keep it for building. Agentgres is where actions are checked and recorded. Agents can call it as a tool or run on it. |
| "Our cloud vendor has agents." | Inside that cloud, yes. Agentgres works the same on any Postgres, on-prem included, and checks calls to outside services too. |
| "SQL? Our developers use Python." | SQL is how the database enforces it. Developers use the TypeScript SDK or the HTTP gateway; a Python SDK is under consideration. Your DBAs get a language they already know. |
| "Is it production-ready?" | The core is tested in CI on Postgres and PGlite. The design-partner program exists to get your use case to production with us, not alone. |
| "What does it cost?" | Self-hosting is planned to be free and open source (Apache-2.0 proposed). A paid managed version, with lockdown, single sign-on and support, is in development. Design partners get preferred terms. |
| "Why not build this ourselves?" | You can, once per team. Then every reviewer re-checks each team's version. This is one layer, checked once. |
