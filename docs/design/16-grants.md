# GRANT and REVOKE for agents: design and plan

Status: phases 1 and 2 are implemented in open source (see [Plan](#plan)); later phases are in the managed version. Decisions marked **[decide]** need a call before the phase that depends on them.

## Contents

- [Goal](#goal)
- [Open source and managed](#open-source-and-managed)
- [Where we are today](#where-we-are-today)
- [Principals and identity](#principals-and-identity)
- [Objects and privileges](#objects-and-privileges)
- [Rules](#rules)
- [Where each check happens](#where-each-check-happens)
- [Tools that run outside Postgres](#tools-that-run-outside-postgres)
- [Grammar](#grammar)
- [Data model](#data-model)
- [Seeing who can do what](#seeing-who-can-do-what)
- [Studio](#studio)
- [Compatibility](#compatibility)
- [Plan](#plan)
- [Testing](#testing)
- [Decisions](#decisions)

Related: `agentsql-managed/docs/identity-and-access.md` covers SSO, external identity providers, per-user OAuth for tools and the hosted broker.

## Goal

Every Agentgres object gets owners and grants, and the database enforces them, so the rules hold for psql, the SDK, the proxy, the gateway and the studio alike. The model covers:

- who can create, change and drop agents, tools, skills, policies, models, memory scopes, evals and connections;
- who can invoke an agent, and which agents it may call;
- which tools an agent may use;
- who can see a run: its summary, or the full trace with arguments and results;
- who can read or write a memory scope;
- who can approve which actions.

Every decision is recorded. And "who can cause a refund, by any route through agents" is answerable with one query.

The claim must stay honest. SQL tools run inside Postgres, so grants on them are enforced by the database itself. HTTP, MCP and function tools are called by the executor, outside Postgres. For those, phases 1–3 enforce grants on every call that goes *through Agentgres*, and phase 3b (signed authorizations and a tool broker) makes the gate's decision something the tool side checks, so a compromised executor can't get around it either. See [Tools that run outside Postgres](#tools-that-run-outside-postgres).

## Open source and managed

Agentgres is a personal agent runtime; `agentsql-managed` is the enterprise product. So the open-source engine keeps the core that matters even with one person, and that managed builds on; everything that only makes sense with many people lives in managed (see its `docs/identity-and-access.md`).

| | Open source (`agentsql`) | Managed (`agentsql-managed`) |
|---|---|---|
| Owners, `GRANT`/`REVOKE` with grant option and `CASCADE`, `WITH TOOLS` bundles | ✓ | Uses them |
| Caller rights in the gate, `RUN AS OWNER`, `APPROVE` / `APPROVE PLAN`, `OPERATE` | ✓ | Uses them |
| Security mode (`open` / `enforced`), `show_grants_for` / `show_grants_on`, `grant_log` | ✓ | Uses them |
| Who is calling | The database role, mapped with `create_principal(…, pg_role)`; the `agentsql.principal` setting, which only an ADMIN may point at someone else | Sign-in through an identity provider; `IMPERSONATE` for services acting for people |
| Groups | none: `agentsql.principal_groups()` returns no groups | Groups, nesting, SCIM and groups-claim sync, leavers |
| Native `GRANT`/`REVOKE`/`SHOW GRANTS` in the proxy | ✓ | Adds `GROUP` statements |
| Studio Access screens, sign-in per person | | ✓ |
| Lockdown: `SECURITY DEFINER` API, database roles, row-level security | | ✓ |
| Separate approvers (D3) | | ✓ |
| Signed step authorizations, tool broker, per-user OAuth | | ✓ |

The engine has two hooks for this, both plain functions that managed replaces:
- `agentsql.principal_groups(tenant, principal)`: the groups whose grants a principal also holds;
- `agentsql.can_act_as(tenant, session principal, asserted principal)`: whether a session may act for someone else.

Grants and their enforcement never depend on the managed version: it changes where identities come from and adds people-scale features, not whether checks happen.

## Threat model (open source)

What enforcement protects, and from whom, in Agentgres without the managed version:

- **Trusted:** anyone with a database login that can write Agentgres's tables, and the executors. Without lockdown (managed), such a login can write around any check, so it is the tenant's administrator in practice. The proxy's native statements and the studio are used with such logins.
- **Not trusted:** callers who reach Agentgres through a front that says who they are. That front is the gateway, acting as its own principal, or your application, which asserts a principal per request with `agentsql.principal`; only an ADMIN session may assert someone else. The database checks everything such a caller does through the client API and the gateway:
  - what they create or change;
  - which agents they run, and with which options;
  - what each tool call, subagent and skill does on their behalf;
  - what they read: runs, steps, threads, memory, evals and grants;
  - what they approve, cancel, replay or answer.
- **Builders' SQL.** Some definitions contain SQL their author writes, run with the executor's database rights:
  - SQL tools (`CREATE TOOL:sql`) run read-only, ending in a rollback, so they can't leave session settings behind either. A SQL tool that writes (`side_effect: write`) is database write access, Agentgres's own tables included, so only an ADMIN can make one.
  - Policy checks, policy tests, output checks and SQL scorers run read-only. An agent's SQL checks need `CREATE TOOL:sql`.
  - Holders of `CREATE TOOL:sql` or `CREATE POLICY` can *read* what the executor can read: grant these only to people you'd give read access to the database. `CREATE TOOL` covers the other kinds but not `sql` or `function`, which need their own grant.
- **The executor's secrets and powers.** In an enforced tenant, tool definitions come from people other than whoever runs the executor:
  - **Secrets.** A tool can use an environment variable as a secret (`{{env:NAME}}`, `env:NAME`) only if the executor's `AGENTSQL_SECRET_ENV` lists it, and only towards the hosts listed with it (`NAME@host|host`). Otherwise a tool could send the database password or cloud keys to an address of its choosing.
  - **Lambda.** Function tools may invoke only the functions in `AGENTSQL_LAMBDA_ALLOW`.
  - **Local commands.** Local command functions, which are for development, are refused.
  - **Network.** HTTP tools and function endpoints can't reach loopback, private, link-local or metadata addresses, unless the host is in `AGENTSQL_HTTP_ALLOW`. The address checked is the one connected to. Redirects are followed one hop at a time, each checked, and a redirect to another host drops the tool's own headers.
  - **MCP.** `AGENTSQL_MCP_ALLOW` can narrow which configured servers, or which of their tools, tool definitions may use.
  - **Python.** Python code tools are off unless the operator sets `AGENTSQL_PYTHON_IN_ENFORCED=1`: Pyodide's isolation is WebAssembly plus in-process patches, not an operating-system boundary. An operator who sets it accepts that a determined tool author may reach the executor's JavaScript and network. Each run gets its own Python process either way, and a busy process is never closed to make room for another run.
  - **Streaming.** An answer that a `before_output` policy or the agent's checks may still block isn't streamed as it is written.
  - Open tenants keep the old behaviour. Every run still gets its own Python process.
- **Steering someone's run** (answering its questions, adding to it while it runs) is for the person who started it, or an ADMIN: the run acts with their rights. `OPERATE` lets others cancel, replay and rate runs, and start their own on a conversation they may read.
- **The eval gate** a version must pass is the previous version's, unless someone who may `MANAGE` the agent changes it. **Budgets** someone set can be changed by them or an ADMIN.
- **Names are reused safely.** Deleting the last version of an object deletes the grants on it, so whoever later creates the same name inherits nothing. A deleted memory scope takes its plans, facts and goal graphs with it, and a deleted dataset takes its cases. The same holds for everything an agent definition names: its tools, its subagents, its skills' tools, its model and reviewer model, its memory scope and its required eval. The author must hold the matching privilege when saving, and the agent gets its own grant, which goes when the object goes. Tools can't take a built-in tool's name (`update_plan`, `ask_user`, `load_skill`, `read_skill_file`, `search_tools`, `search_feed`, `build_tool`, `write_skill`, `create_agent`, `final_answer`; AS103).
- **Below a `RUN AS OWNER` agent,** subagents act with the owner's grants (caller rights, with the owner as the caller). Changing the agent's owner turns `RUN AS OWNER` off until it is granted again.
- **Reading memory.** `READ` on a scope shows the plans learned there, including the normalized requests they were learned from: grant it as you would `VIEW SUMMARY` on the agents that use the scope.
- **Open mode is open.** While a tenant is open, anyone can switch it to enforced and become its ADMIN. Agents saved while it was open get their grants recorded unchecked when it is enforced: enforce before letting other people in.
- **Every version is checked**, a candidate waiting on its eval included. Running a version that isn't current needs `ALTER`. A new version of a tool may change its kind only with `CREATE TOOL` for the new kind. A new version of a policy may retarget it only to what its author may manage.
- **Tenants.** A caller acts in their own tenant. Objects of another enforced tenant are not found from there, whoever the caller claims to be in an open tenant. Each tenant has its own event channel.
- **`MANAGE`.** Revoking it with `CASCADE` removes the grants made through it. `REVOKE … WITH TOOLS` by someone holding `MANAGE` on the agent takes back the whole bundle, tools included, because a bundle is granted and revoked as a unit.
- **Functions not in the SQL reference** (`start_run`, `deliver_answer`, `exec_*`, `bundle_drift` …) are internal: they assume their caller has already checked. The client and the gateway never expose them.

## Where we are today

This section describes Agentgres before phase 1, the starting point of this design. Phases 1 and 2 have since changed the points about `principal()`, `invoker`, `approver_role` and `decided_by`: see the README's *Access* section.

- `agentsql.tenant()` and `agentsql.principal()` read session settings that any client can set. Tenant isolation is a `WHERE tenant_id = agentsql.tenant()` in each query, not row-level security.
- No function is `SECURITY DEFINER`. Every caller needs, and has, direct access to every table, so anyone who can connect can update `agentsql.runs` or delete a policy.
- `runs.invoker` is recorded but never checked.
- `approver_role` on policies is a label. `decide_approval` takes `decided_by` as free text.
- The executor connects with one role and works on runs from every tenant, passing `tenant_id` explicitly. It is trusted completely: it holds the credentials for HTTP, MCP and function tools and the key that signs function calls, and nothing outside it checks that a call matches an allowed step.
- The gateway and studio sit behind one bearer token each and act as a single database role.

Grants are meaningless until identity can't be faked and the tables can't be written around the functions. So phase 1 is identity and phase 3 is lockdown, with grants in between.

## Principals and identity

**Principals** are users, services, groups and agents. They live in `agentsql.principals`, per tenant, and are separate from Postgres roles. An app's end users are rarely database roles, but they still need grants.

| Kind | Example | How the database knows it |
|---|---|---|
| `user` | `alice@acme.com` | A Postgres role mapped to it, or asserted by a trusted service |
| `service` | `support-portal` | A Postgres role mapped to it |
| `group` | `support`, `finance` | Membership, with groups inside groups |
| `agent` | `refund_agent` | Created with the agent; used to grant tools and subagents to an agent |
| `PUBLIC` | everyone in the tenant | Built in |

**Who is calling.** `agentsql.principal()` becomes trustworthy:

1. **Default: the database role.** Use the principal mapped to `session_user`, or a principal with the same name.
2. **Acting for someone else.** A service such as the gateway, the studio or an app backend may set `agentsql.principal` only if its own principal holds `IMPERSONATE`, optionally limited to a group (`GRANT IMPERSONATE ON GROUP customers TO SERVICE support_portal`). Anyone else trying to set it gets an error, not silent acceptance. Every impersonation is recorded on the run (`invoker`, plus `invoked_via`).
3. **Tenants.** `agentsql.tenant()` is honoured only if the caller's principal belongs to that tenant. The executor is the exception: it runs as the `agentsql_executor` role and works on whichever run it has claimed.

**The executor** stays a trusted system role. It can call `exec_*` functions and nothing in the catalog API. Privilege checks inside the gate never use the executor's identity. They use the run's agent and invoker.

**Hooks for identity from elsewhere** (implemented by the managed version, open for self-hosters):

- `IdentityVerifier` in the gateway and studio: given a request, return a verified principal (and groups), or reject. The built-in one maps the studio token or the database role. The managed one checks the identity provider's tokens.
- `agentsql.sync_principal(name, kind, source, attributes)`, `agentsql.sync_group(source, group, members[])` and `agentsql.disable_principal(name, reason)`. Groups with a `source` are read-only inside Agentgres, so their membership comes only from the source.
- Principal names carry their source (`okta:alice@acme.com`), so several identity providers can coexist without collisions.

**D1 (settled): Where do end-user identities come from?** In open source, from database roles, `IMPERSONATE` and the `IdentityVerifier` hook. In the managed version, from external identity providers: OIDC sign-in, verified tokens, and SCIM.

## Objects and privileges

| Object | Privileges | Notes |
|---|---|---|
| Tenant | `CREATE AGENT`, `CREATE TOOL [OF KIND …]`, `CREATE SKILL`, `CREATE POLICY`, `CREATE MODEL`, `CREATE MEMORY SCOPE`, `CREATE EVAL`, `CREATE CONNECTION`, `ADMIN` | `ADMIN` manages principals and groups and can do anything in the tenant |
| Agent | `INVOKE`, `VIEW SUMMARY`, `VIEW TRACE`, `OPERATE` (cancel, replay, record outcomes), `ALTER`, `DROP`, `MANAGE` | `INVOKE` granted to an agent principal is what lets it call this agent as a subagent |
| Tool | `EXECUTE`, `ALTER`, `DROP`, `MANAGE` | `EXECUTE` is normally granted to agents |
| Skill | `USE`, `ALTER`, `DROP`, `MANAGE` | Attaching a skill to an agent counts as granting `USE` to the agent |
| Policy | `APPROVE`, `ALTER`, `DROP`, `MANAGE` | `APPROVE` replaces the `approver_role` label |
| Model | `USE`, `ALTER`, `DROP`, `MANAGE` | Also a cost control: who may put an expensive model behind an agent |
| Memory scope | `READ`, `WRITE`, `ALTER`, `DROP`, `MANAGE` | An agent's own scope needs `WRITE` (or `READ` for `memory_mode = read`) |
| Eval, dataset, scorer | `RUN`, `VIEW`, `ALTER`, `DROP`, `MANAGE` | |
| Connection (future) | `USE`, `ALTER`, `DROP`, `MANAGE` | For SQL tools that reach other databases, for example through MCP |

- **Owners.** Whoever creates an object owns it and implicitly holds every privilege on it, with grant option. An ADMIN can hand ownership to another principal or group (`ALTER AGENT refund_agent OWNER TO GROUP payments`). As in Postgres, giving an object away is acting for its new owner, so an owner can't do it alone.
- **`MANAGE`** means granting or revoking the object's privileges for others, short of transferring ownership.
- **`WITH GRANT OPTION`** lets the grantee pass a privilege on, as in Postgres.

**Workspaces.** Namespaces inside a tenant, each with their own `CREATE` grants, are left for later. Tenant-level `CREATE` grants cover phase 2.

## Rules

1. **Building can't escalate privileges.** To create an agent, or save a new version of one, you need:
   - `EXECUTE … WITH GRANT OPTION` on each of its tools;
   - `INVOKE … WITH GRANT OPTION` on each agent behind its agent tools;
   - `USE` on its model and reviewer model;
   - `USE … WITH GRANT OPTION` on each attached skill;
   - the right privilege on its memory scope.

   Saving the agent turns those into grants to the agent's principal, made by you. If one of your own grants is later revoked with `CASCADE`, the grants it backed go too, and the agent loses that tool. With `RESTRICT`, the revoke fails while something depends on it.
2. **Rights of a run: the caller's (D2, settled).** A run acts with the intersection of the agent's rights and its caller's. A tool call needs **both**:
   - **the agent's grant** (`EXECUTE` on the tool), which says what the agent is built to use;
   - **the caller's grant** (`EXECUTE` too), which says what the person, or the service, may cause.

   An agent can never be used to do something its caller couldn't. That holds down the whole subagent chain (rule 3), and for skills: loading one needs `USE` for both. The run's caller is fixed when the run starts: the invoker, or for scheduled runs whoever scheduled them. Their grants are checked at **every** step, so a revoke takes effect on the next call, even mid-run.
   - **Granting an agent "with its tools".** Handing every tool to every user separately would make caller rights impractical. So `GRANT INVOKE ON AGENT refund_agent TO GROUP support WITH TOOLS` grants `INVOKE` on the agent, plus `EXECUTE` on every tool it and its subagents use, plus `USE` on its skills, plus `INVOKE` on its subagents. These are recorded as ordinary grants with a shared bundle ID. `REVOKE … WITH TOOLS` removes the bundle. When a new agent version adds a tool, the bundle doesn't grow by itself: `SHOW GRANTS` flags it, and the next `GRANT … WITH TOOLS` picks it up. The grantor needs grant option on everything in the bundle (rule 1). If a tool is missing, the error names the grant that would fix it.
   - **`RUN AS OWNER`, the explicit exception.** It suits service agents whose callers must not hold the tools themselves, such as a public support bot that files tickets. Such an agent checks only its own grants, like a `SECURITY DEFINER` function. Setting it needs `ADMIN`, or a specific `GRANT RUN AS OWNER ON AGENT x` from an admin. It's recorded in `grant_log`, shown on the agent, and every owner-rights agent appears in `SHOW WHO CAN CAUSE`, because that's where the confused-deputy risk lives.
   - *Why the caller's rights:* an agent then can't become a way around access control. The downstream picture lines up too: with `credential = invoker` (managed version), the external system also checks the caller.
3. **Subagents.** An agent tool works only if the calling agent holds `INVOKE` on the target **and** the caller does too. Inside a `RUN AS OWNER` agent, the owner's grants stand in for the caller's from that point down the chain.
4. **Approvals.** Deciding an approval requires `APPROVE` on the policy (or `APPROVE PLAN ON AGENT x` for plan sign-off). `decided_by` is `principal()`, never a parameter. **[decide] D3:** should the invoker be allowed to approve their own request? Recommendation: no, as an option on the policy (`SEPARATE APPROVER`), on for new policies.
5. **Seeing runs.** You can see a run if you invoked it, or if you hold `VIEW SUMMARY` / `VIEW TRACE` on its agent. A summary shows status, cost, timings, the final answer and the decisions. A trace adds arguments, results, thoughts and messages. Subagent runs follow their root run. Memory plans are readable with `READ` on the scope.
6. **Policies restrict, so creating one is also guarded.** A policy on an agent, tool or skill needs `MANAGE` on that target. A policy on all agents needs `ADMIN`. Only its owner, or `ADMIN`, can change or drop it. An agent's owner can't remove a policy someone else put on their agent.
7. **Default deny.** No grant means no access, except where the compatibility default applies (see [Compatibility](#compatibility)).

## Where each check happens

| Action | Entry point | Check |
|---|---|---|
| Create or alter an object | `create_*`, `attach_skill`, `create_policy` … | `CREATE` on the tenant, or `ALTER` on the object; dependency rule 1 |
| Start a run | `run_agent`, `start_thread`, `send_message` | `INVOKE` on the agent |
| Tool call | Step gate (`steps` insert trigger) | The agent and the run's caller both hold `EXECUTE` (only the agent for `RUN AS OWNER`) |
| Subagent | Step gate, `exec_spawn_children` | The calling agent and the run's caller both hold `INVOKE` on the child |
| Load a skill | Step gate | The agent and the run's caller both hold `USE` |
| Approve | `decide_approval` | `APPROVE` on the policy or plan; separation-of-duty option |
| Cancel, replay, outcome | `cancel_run`, `replay_run`, `record_outcome` | `OPERATE` on the agent (replay also needs `VIEW TRACE`) |
| Read runs, steps, messages | Row-level security on tables or views (phase 3) | Rule 5 |
| Read or write memory | `memory.*` functions; row-level security | `READ` / `WRITE` on the scope |
| Run an eval | `eval_start` (used by `runEval` and `agentsql eval`) | `RUN` on the eval, plus `INVOKE` on its agent |
| Grant or revoke | `agentsql.grant_privilege`, `agentsql.revoke_privilege` | Owner, `MANAGE`, or grant option |

In the gate, a failed check blocks the step the same way a policy does. It's recorded in `policy_result` as `{"policy": "privilege", "outcome": "deny", "message": "refund_agent lacks EXECUTE on issue_refund"}`, so the agent's recovery handles it and the trace shows it. Outside the gate, a failed check raises `AS450 permission denied`, followed by what was missing (`AS403` was already taken by fan-out limits). Revoking a grant that others depend on, without `CASCADE`, raises `AS451`.

## Tools that run outside Postgres

The gate decides inside the database. HTTP, MCP and function tools are then called by the executor, a separate process that holds the credentials. The database can't stop a call it doesn't make, so for those tools the question is what forces the call to go through the gate, and that depends on who you're defending against.

### Who could go around the gate

| Who | What they could do | What stops them |
|---|---|---|
| A user, or the model | Get a tool called without a grant | The gate: tool calls exist only as steps, and steps are checked (phases 1–3) |
| A user with database access | Insert or update steps directly, or set another user's identity | Phase 1 (identity) and phase 3 (lockdown: only the API can change data) |
| A user calling the external system directly with their own credentials | Anything their credentials allow | Out of scope: the external system's own access control governs that path. Agentgres governs the agent path |
| A modified or compromised executor | Skip the gate, call tools that were denied, change arguments after approval, repeat a call | **Today: nothing.** Phase 3b: signed authorizations and the tool broker |
| Someone who steals an executor's credentials | Call the external systems directly | Phase 3b: credentials move into the broker; the executor holds none |

Two rules hold already and stay true:

- **Credentials live only where tools are called.** Tool definitions, models and connections hold references (`env:VAR`), never values. Users, the database and the model never see them.
- **SQL tools and code tools need no extra protection.** SQL tools run inside Postgres, where grants and a per-tool database role enforce them natively. Code tools run in the executor's sandbox with no network or file access, so they can't reach anything external.

### Where today's design falls short

The executor is trusted completely:

- **It holds every credential** for HTTP, MCP and function tools.
- **It holds the signing key for function tools.** Today's signature (`x-agentsql-signature: t=…,v1=…`, HMAC-SHA256 over the timestamp and body) proves "an Agentgres executor sent this", not "the gate approved this step with these arguments".
- **Nothing outside the executor checks that a call matches an allowed step.**

So an executor that skips the gate, or changes the arguments after an approval, can do anything its credentials allow.

### Signed step authorizations

When the gate allows a tool step (`allowed`, or approved after `awaiting_approval`), the database issues an **authorization** for that one call. The executor can request it but can't create one.

```
authorization = sign(key, {
  v: 2,
  step_id, run_id, tenant_id,
  tool, tool_version,
  agent, agent_version,
  invoker,                 -- the principal the run acts for
  args_sha256,             -- hash of the exact arguments the gate checked
  idempotency_key,         -- when the tool has one
  iat, exp                 -- issued at, expires (default 60 s)
})
```

- **Issued only for allowed steps.** The executor calls `agentsql.exec_authorize(step_id)`, a `SECURITY DEFINER` function. It checks that the step is `allowed` and leased by this executor, and that the arguments still hash to what was checked, then signs. Every authorization is recorded in `agentsql.tool_authorizations`.
- **The key is out of the executor's reach.** The signing key sits in a table only `agentsql_owner` can read (phase 3 lockdown). The executor's role can call `exec_authorize` but can't read the key.
- **Arguments are bound.** Changing any argument after approval breaks `args_sha256`.
- **Single use.** The checker rejects an authorization whose `step_id` it has already accepted (an expiry and a seen-set keep that small). For retries after a crash, the step's idempotency key decides whether the original call went through; a retry gets a fresh authorization only while the step is still `allowed` or `running`.
- **Short-lived.** A minute by default, per tool, longer for slow tools.

Sent with each call:

- **Function and HTTP tools:** the header `x-agentsql-authorization: v2.<payload>.<signature>`. Today's `v1` signature is still sent, so existing functions keep working while they upgrade.
- **MCP tools:** the same value in the request's `_meta`, plus the transport header for HTTP-based MCP servers.

**Signing: [decide] D7.**
- *HMAC-SHA256 with a secret per tool or endpoint*, shared only between the database and that endpoint. Simple, works with `pgcrypto`'s `hmac()`, and PGlite has `pgcrypto`. But every endpoint needs its own secret.
- *Ed25519*: one private key, endpoints verify with the public key, which fits many third-party endpoints. Postgres can't sign Ed25519 natively, so a small signer process holds the key and `exec_authorize` calls it, or signing moves into the broker.
- Recommendation: HMAC per endpoint in phase 3b, with Ed25519 through the broker as soon as the broker exists.

### Who checks the authorization

- **Endpoints you own** check it themselves: function tools, your own HTTP APIs and MCP servers. Agentgres ships `verifyAuthorization(header, body, key)` for Node, Python and Go, next to the existing `verify()` for `v1`. It checks the signature, the expiry, the tool name, the argument hash against the body, and that the step hasn't been seen before.
- **Third-party APIs and MCP servers** (Stripe, GitHub, a vendor's MCP server) won't check Agentgres's authorizations. They go through the tool broker.

### The tool broker

A small egress service, deployed next to the executor (or as a sidecar). It is the only place third-party credentials live.

```
executor ──(tool call + authorization)──▶ broker ──(real credentials)──▶ Stripe / GitHub / MCP server
                                            │
                                            └─ checks the authorization, the argument hash and single use;
                                               records the call; attaches the credential; forwards
```

- **The executor holds no third-party credentials.** It reaches external tools only through the broker, with a valid authorization per call. A compromised executor can only make calls the gate approved, with the arguments the gate saw.
- **It's a natural place for:**
  - per-user credentials later: OAuth on behalf of the invoker, looked up by the `invoker` in the authorization;
  - rate limits per tool and per tenant;
  - egress allow-lists, so a tool can reach only its declared host;
  - one audit log of every external call.
- **Configuration** comes from the tool definitions: each HTTP or MCP tool names a credential reference, and the broker holds the values. With `broker = required` on a tool, the executor refuses to call it directly. A tenant-wide setting can require it for every external tool.
- **Deployment:** one stateless container that talks to the database to record calls and check single use, scaled horizontally.

### What can be claimed at each level

| Level | Enforced by | Holds even if |
|---|---|---|
| Phases 1–3 | The gate; credentials only in the executor | A user or the model tries a tool without a grant, or writes to tables directly |
| + Signed authorizations | Your endpoints check the gate's authorization | The executor is compromised, for tools you own |
| + Tool broker | The broker holds third-party credentials and checks every call | The executor is compromised, for third-party tools too |

Until phase 3b ships, the docs say "enforced for every call that goes through Agentgres", not "impossible to get around".

## Grammar

Native SQL, translated by agentsql-proxy into calls to `agentsql.grant_privilege` and `agentsql.revoke_privilege`. The open-source proxy accepts the statements below except those with groups (`CREATE GROUP`, `TO GROUP`, `MEMBER OF`), `IMPERSONATE` and `SHOW WHO CAN CAUSE`, which are for the managed version or later; see [native-sql.md](../native-sql.md#access) for what it accepts. The object keywords (`AGENT`, `TOOL`, `SKILL`, `MEMORY SCOPE` …) aren't Postgres object types, so the proxy can tell these statements apart from Postgres's own `GRANT … ON TABLE`, which it passes through unchanged.

```sql
-- principals and groups
CREATE GROUP support;
CREATE PRINCIPAL "alice@acme.com" KIND user MEMBER OF support;
ALTER GROUP support ADD MEMBER "bob@acme.com";
CREATE PRINCIPAL support_portal KIND service FOR ROLE portal_svc;   -- maps a Postgres role
GRANT IMPERSONATE ON GROUP customers TO SERVICE support_portal;

-- creating
GRANT CREATE AGENT, CREATE TOOL OF KIND mcp, http TO GROUP agent_builders;

-- using
GRANT INVOKE ON AGENT refund_agent TO GROUP support WITH TOOLS;   -- the agent, its tools, skills and subagents
GRANT INVOKE ON AGENT refund_agent TO GROUP auditors;               -- the agent only: their runs can't use tools they lack
GRANT EXECUTE ON TOOL issue_refund TO AGENT refund_agent;          -- usually done by CREATE AGENT
GRANT INVOKE ON AGENT fraud_agent TO AGENT refund_agent;
GRANT USE ON MODEL opus TO GROUP senior_builders;
GRANT READ ON MEMORY SCOPE refund_memory TO GROUP analysts;

-- seeing and approving
GRANT VIEW SUMMARY ON AGENT refund_agent TO GROUP support_leads;
GRANT VIEW TRACE ON AGENT refund_agent TO GROUP auditors;
GRANT APPROVE ON POLICY refund_cap TO GROUP finance;

-- passing on, taking away
GRANT EXECUTE ON TOOL get_order TO GROUP agent_builders WITH GRANT OPTION;
REVOKE EXECUTE ON TOOL issue_refund FROM AGENT hasty_agent;
REVOKE EXECUTE ON TOOL get_order FROM GROUP agent_builders CASCADE;
ALTER AGENT refund_agent OWNER TO GROUP payments;
ALTER AGENT support_bot RUN AS OWNER;               -- needs ADMIN or GRANT RUN AS OWNER; shown in WHO CAN CAUSE

-- looking
SHOW GRANTS FOR "alice@acme.com";            -- what she can do, directly and through groups
SHOW GRANTS ON TOOL issue_refund;            -- who holds it
SHOW WHO CAN CAUSE TOOL issue_refund;        -- including through agents they can invoke
```

Each statement has a function form for plain SQL and the SDK: `agentsql.grant_privilege(privileges text[], object_kind, object_name, grantee, grant_option, with_tools)`, `agentsql.revoke_privilege(…, cascade, with_tools)`, `agentsql.show_grants_for(principal)`, `agentsql.show_grants_on(kind, name)`, and later `agentsql.who_can_cause(…)`.

## Data model

New migration, `V0004__principals_grants.sql`:

```sql
agentsql.principals   (tenant_id, name, kind user|service|group|agent, pg_role, created_by, created_at, disabled_at)
agentsql.memberships  (tenant_id, member, group_name, added_by, added_at)                -- groups inside groups allowed, no cycles
agentsql.grants       (tenant_id, grant_id, object_kind, object_name, privilege, grantee, grant_option,
                       granted_by, granted_by_grant uuid NULL,    -- the grant that allowed this one (for CASCADE)
                       created_at)
agentsql.grant_log    (append-only: every grant, revoke, ownership change, impersonation, with who and when)
-- phase 3b
agentsql.signing_keys        (key_id, tenant_id NULL, scope tool|endpoint|global, algorithm hmac-sha256|ed25519,
                              secret_ref or secret, created_at, retired_at)        -- readable only by agentsql_owner
agentsql.tool_authorizations (step_id, key_id, payload jsonb, issued_at, expires_at, used_at NULL, used_by NULL)
-- owner column (text, default principal()) on agents, tools, skills, policies, models, memory.scopes,
-- eval_datasets, evals, scorers
-- runs: invoked_via (the service that impersonated), rights ('caller' default | 'owner')
-- grants: bundle_id (set by GRANT … WITH TOOLS, so REVOKE … WITH TOOLS removes the set)
```

Functions, all `SECURITY DEFINER` and owned by `agentsql_owner`:

- `agentsql.has_privilege(tenant, principal, object_kind, object_name, privilege, grant_option)`: membership resolved recursively; includes `PUBLIC`, ownership and `ADMIN`. Owners hold every privilege on their objects except `RUN AS OWNER`.
- `agentsql.require(…)`: raises `AS450` with what was missing.
- `agentsql.effective_grants(principal)` and `agentsql.who_can_cause(object_kind, object_name, privilege)`, which follow `INVOKE` chains through `RUN AS OWNER` agents.

**Speed.** With caller rights, the gate checks the agent's and the caller's privileges at each step, which is still a handful of lookups. Indexes on `(tenant_id, object_kind, object_name, privilege)` and `(tenant_id, member)`, plus a per-transaction cache of each principal's groups, should keep this to well under a millisecond. A benchmark goes in the test suite.

## Seeing who can do what

- `SHOW GRANTS` for a principal or an object, with the route to each privilege ("through group support, granted by bob on 2026-12-01").
- `SHOW WHO CAN CAUSE TOOL issue_refund`: every principal that holds `EXECUTE`. Because runs use the caller's rights, no agent widens that set, except `RUN AS OWNER` agents: everyone who can `INVOKE` one that can reach the tool, directly or through subagents, is listed with the chain.
- **Records of every check.** Each gate check is already in `policy_result`. `grant_log` records every change to who-can-what.

## Studio

- **An Access tab on every object:** who holds what, with grant and revoke, previewed as the `GRANT` statement.
- **A People & groups page.**
- **A "Who can…" explorer:** pick a tool and see who can cause it and by what route.
- **The run page shows the invoker** and, if impersonated, which service acted for them.
- **Login.** In open source, the studio token maps to a principal (one shared token remains possible for single-team setups), or a custom `IdentityVerifier`. In the managed version, sign-in goes through the tenant's identity provider.
- **Screens follow privileges.** Buttons for actions you lack are hidden or disabled with the reason. The database still enforces; hiding them is only a convenience.

## Compatibility

- **A security mode per tenant.** `agentsql.security` holds `open` (the default) or `enforced`. In `open` mode owners are recorded and grants can be made, but nothing is refused and an asserted `agentsql.principal` is believed, so existing databases and code behave exactly as before. This replaces the earlier idea of granting everything to `PUBLIC`: no grants have to be cleaned up later, and the switch is one statement.
- **Switching on.** `agentsql.set_security_mode('enforced')` makes the caller `ADMIN` of the tenant, makes the caller the owner of every object that has none yet, and records every agent's grants from its definition. Only an `ADMIN` can switch back to `open`.
- **New databases** start in `open` mode too, so the quickstart and demos need no setup; the getting-started guide shows switching to `enforced` before going to production.
- **PGlite.** Embedded databases have one user, so principals come only from `agentsql.principal` and every caller may impersonate. That keeps tests and demos simple, and the grant logic is tested the same way.
- **Function tools.** The `v1` signature keeps being sent alongside the `v2` authorization, so existing functions work until they switch to the new check.
- **Upgrading.** The TypeScript client and CLI gain `--principal`. The gateway and studio impersonate the user they serve. The executor needs the `agentsql_executor` role, which the upgrade guide sets up.

## Plan

Each phase is a separate PR, and each leaves `main` working.

| Phase | Scope | Size |
|---|---|---|
| **1. Identity** (core done; groups and `IMPERSONATE` in managed) | `principals`, `memberships`, `IMPERSONATE`; `principal()` and `tenant()` honoured only when allowed; tenant membership; `decided_by = principal()`; owner columns; `grant_log` | M |
| **2. Grants** (done; separate approvers in managed) | `grants` table, `has_privilege`, `grant`/`revoke` with grant option and `CASCADE`/`RESTRICT`; checks at every entry point in the table above, the gate included; rule 1 on create and alter; caller rights at every step, `GRANT … WITH TOOLS` bundles, `RUN AS OWNER` with its grant; `APPROVE` with separation of duties; the security mode for existing databases; `show_grants_for` / `show_grants_on`; native `GRANT`/`REVOKE`/`SHOW GRANTS` in the proxy | L |
| **3. Lockdown** (managed) | `SECURITY DEFINER` API owned by `agentsql_owner`; revoke direct table access from everyone but the executor; row-level security for tenants and run visibility (summary vs trace); readable views for the studio and SDK | L |
| **3b. External tools** (managed) | `exec_authorize` and signed step authorizations (HMAC per endpoint); `x-agentsql-authorization: v2` on function, HTTP and MCP calls next to today's `v1`; checkers for Node, Python and Go; the tool broker with credential references, single-use checks, egress allow-lists and `broker = required`; key rotation | L |
| **4. Visibility** (managed) | `who_can_cause` across agent chains; studio Access tabs, People & groups, Who-can explorer; docs; upgrade guide | M |
| **5. Further** | Workspaces; connection grants (SQL tools through MCP); the `CredentialProvider` hook and the `credential_required` pause, which the managed version's per-user OAuth needs | later |

Managed-only work (identity providers, SCIM, verified tokens, per-user OAuth, the hosted broker and vault) is planned in `agentsql-managed/docs/identity-and-access.md`. It depends on phases 1 and 3b here.

Phases 1 and 2 already make the model real for anyone who goes through the API. Phase 3 makes it impossible to get around from the database. Phase 3b extends that to tools outside Postgres, so that even a compromised executor can't make a call the gate didn't approve. That's the claim worth making in public.

## Testing

- **For every row in the check table:** a test that the action is denied without the grant, allowed with it, and denied again after `REVOKE`.
- **Escalation:**
  - creating an agent around a tool you can't grant;
  - attaching a skill that unlocks such a tool;
  - building a subagent chain that reaches a tool you couldn't reach yourself;
  - writing directly to tables after phase 3;
  - setting `agentsql.principal` or `agentsql.tenant_id` without `IMPERSONATE` or membership.
- **Caller rights:**
  - a caller with `INVOKE` but without `EXECUTE` on a tool gets the tool call denied, and the trace names the missing grant;
  - the same holds through a subagent;
  - revoking a caller's grant mid-run denies the next call;
  - a scheduled run uses the grants of whoever scheduled it;
  - `GRANT … WITH TOOLS` makes the agent usable end to end, and `REVOKE … WITH TOOLS` removes exactly that bundle;
  - setting `RUN AS OWNER` without the grant fails, and with it only the agent's grants are checked.
- **Cascade:** revoking a grant removes the agent grants it backed; with `RESTRICT`, the revoke fails while something depends on it.
- **Who-can-cause:** randomly generated graphs of agents and grants, compared with a brute-force search.
- **External tools (phase 3b):**
  - a call without an authorization is refused;
  - a call with an expired authorization is refused;
  - an authorization for another step or tool is refused;
  - a call whose arguments were changed after approval is refused;
  - a second use of an authorization is refused;
  - a step that was blocked or is awaiting approval gets no authorization;
  - an executor role can't read the signing keys;
  - the broker refuses calls without a valid authorization and never returns credentials;
  - after a crash, a retry is deduplicated by the idempotency key.
- **Compatibility:** the whole existing suite passes unchanged in `open` mode, on both PGlite and Postgres.
- **Speed:** gate overhead measured with and without grants, at 1,000 principals and 10,000 grants.

## Decisions

| | Question | Recommendation |
|---|---|---|
| D1 | Where end-user identity comes from | Settled: database roles, `IMPERSONATE` and the `IdentityVerifier` hook in open source; external identity providers in the managed version |
| D2 | Default rights of a run | **Settled: the caller's.** The agent's and the caller's grants are both required, with `GRANT … WITH TOOLS` to keep that practical; `RUN AS OWNER` is an explicit exception that needs a grant |
| D3 | May an invoker approve their own request | Managed version: a `separate_approver` policy option, on by default for new policies there |
| D4 | Workspaces now or later | Later; tenant-level `CREATE` grants first |
| D5 | Should `ADMIN` bypass policies | No: `ADMIN` manages grants and objects, but policies still apply to the runs it starts |
| D6 | Trace redaction finer than summary/trace (per field, per tool) | Not in phase 3; revisit with real audit needs |
| D7 | How step authorizations are signed | HMAC-SHA256 per endpoint in phase 3b; Ed25519 through the broker once it exists |
| D8 | Is the tool broker required for external tools | Optional per tool (`broker = required`) and per tenant; recommended for production and on by default for tools with `side_effect = write` |

### Approvals and changed tools

An approval is for the tool version it was requested for. If the tool changes while a call waits, the approval no longer counts: the gate expires the pending request, or ignores the approved one, and asks again for the new version. Just before running any call, the executor checks again that the tool's version and the caller's privileges are the ones the gate checked.

### Owner rights, plan sign-off and policy saves

- **RUN AS OWNER is checked at every run and every call.** It counts only on the agent's current version, and only while whoever turned it on still holds RUN AS OWNER (an ADMIN does). Revoking that grant, or saving a version without it, returns new runs to caller rights and moves runs in progress, subagents included, back to caller rights at their next call. Pinning an old version with `agent_version` doesn't bring owner rights back.
- **Plan sign-off.** For an agent with `plan_approval`, only a plan that went through sign-off allows tool calls (or, under `new_only`, a plan reused from memory). A to-do list the agent writes with `update_plan`, or a progress review's adjustment, doesn't count. The sign-off is decided with APPROVE PLAN on the agent whose plan it is, a subagent's included, not on the root agent.
- **Saving a policy checks the caller first.** ALTER (or CREATE POLICY, and MANAGE on the target) is checked before the check is compiled or its tests are run, so a failed save says nothing about the data. Adding a policy test needs ALTER on the policy.
- **Replays stay in their tenant**, open tenants included. Activating an older agent version passes the current version's required eval.
- **Redirects:** a redirect to another origin (host, port or scheme) drops the tool's headers; on a 307 or 308 that would resend the body to another origin, the call fails.

### SQL text, internal parameters and the eval gate

- **Functions that take SQL text run it read-only and roll it back.** This covers `step_exists`'s predicate, `dataset_from_runs`'s filter, and `score_sql`'s expression. None of them can change anything, not even a session setting. `dataset_from_runs` with a filter other than `true`, and `score_sql`, need CREATE TOOL:sql. Eval runners score with `score_scorer(name, …)`, which runs the expression saved with the scorer. A failing scorer scores 0 and its error isn't passed on.
- **`p_run` and `p_tenant` parameters are for the executor.** These are on `match_plan`, `upsert_fact`, `get_skill` and `skill_file`, and the memory scope checks behind them. A caller acting as a principal gets AS100 for them. A connection that asserts no principal is a trusted login, as described above.
- **Reading skills.** `export_skill` and `skill_file` check like `get_skill`: USE for the current active version, ALTER for any other.
- **Remembered plans and sign-off.** Under `plan_approval: 'new_only'`, a remembered plan skips sign-off only if one of the successful runs it was learned from had its plan signed off.
- **Owner rights are for the current version only.** A run of an older version or a candidate, pinned with `agent_version`, acts with its caller's rights.
- **The eval gate.** Eval scores are recorded by whoever runs the eval. In an enforced tenant, only eval runs started by someone who may MANAGE the agent count toward its gate, so ALTER and RUN alone can't pass it. A recorded case must be in the eval's dataset, and its run must be the eval's run of that case on that version. Activating any version passes the current version's gate. A candidate's eval is bound when the candidate is saved.
- **At VIEW SUMMARY,** steps show which policy decided and how, without the policy's message. Runs show no `status_reason`, and approvals show no `decision_reason`.
- **Policy tests** can be added only to a policy that exists, with ALTER on it. A new policy of a reused name starts without tests.
- **Secrets listed for a host** go over https to that host, on its default port or a port listed with it (`NAME@host:8443`). Plain http is allowed only to hosts in `AGENTSQL_HTTP_ALLOW`.

### Internal functions and the trusted context

A caller acting as a principal can call any public function. So every function that is internal to Agentgres checks that it runs in a **trusted context**. That means one of two things:

- a connection that asserts no principal (the executor, a trusted login);
- Agentgres's own trigger code, which marks itself with `agentsql.internal` for as long as it runs.

Callers can't set that marker, just as they can't set `agentsql.principal`.

- **Executor-only functions refuse callers acting as a principal (AS100).** These are every `exec_*` function, `fence`, and the memory worker's `claim_extraction`, `apply_extraction` and `fail_extraction`. The executor and the memory worker run each query as the system: in its own transaction, with the principal cleared for that transaction only (`Db.querySystem`). So an executor that shares a connection asserting a principal still works, as with the CLI's `--principal`.
- **Internal functions that public ones also call check the caller themselves:**
  - `start_run` for someone else, or below another run, needs a trusted context;
  - `deliver_answer` needs the run's starter;
  - `cancel_run_tree`, `memory.extract_run` and `memory.record_feedback` need OPERATE;
  - `thread_history` and `memory.build_plan` need VIEW TRACE;
  - `memory.plan_json` needs READ on the scope;
  - posting an agent or system message, `continue_thread` and `emit_event` are Agentgres's own work;
  - `sync_agent_grants` takes only agent versions as stored;
  - `eval_policies` takes only stored runs and their steps;
  - `grant_one` and `log_access` stay in the caller's tenant;
  - `bundle_drift` lists only agents the caller may MANAGE.
- **No SQL-text oracles:**
  - `eval_policy_fn` looks up a compiled policy function rather than splicing text, and evaluates nothing else;
  - `step_exists` takes only a predicate that a saved policy uses;
  - `score_sql` and `score_scorer` each run their own expression read-only, and there is no shared helper that takes one.
- **Eval runs** are recorded by whoever started them, or by someone who may MANAGE the agent. Each result needs the run it scores.
- **Stubbed and mocked runs** teach memory nothing in an enforced tenant.
- **At VIEW SUMMARY,** steps carry no idempotency key (it is a hash of the arguments), and runs carry no lease owner.

### Messages, other tenants' catalogs, and the grant log

- **A message is written as its real author.**
  - `post_message` is internal for every role. People write with `send_message`, which checks where the message goes.
  - The message insert trigger sets the author to the caller (and clears any run or meta the caller supplied) whenever the context isn't trusted.
  - A run started for waiting messages acts for the person who wrote them. Messages from different people wait for separate runs.
- **No loop on runs that end at once.** Messages are marked as taken before their run starts. A thread run that ends at once, because of a budget or a policy, no longer makes the thread start another run for the same message, and so on.
- **Another tenant's catalog is invisible.** Outside Agentgres's own work, helpers asked about another tenant answer as if nothing were there. These are `has_privilege`, `backing_grant`, `object_owner`, `object_exists`, `agent_needs`, `owner_rights`, `skill_tools`, `memory.plan_signed_off`, `memory.scope_opt` and `memory.scope_text`. Helpers that write (`ensure_agent_principal`, `memory.refresh_goal_graph`) refuse.
- **The grant log is written only by the functions that grant, revoke, change owners or modes, and delete objects.** `log_access` is internal.
- **A scope's runs and statistics** (`memory.scope_runs`, `memory.stats_json`) need READ on the scope.

### A thread that can't continue

- **A thread's options are checked when they are given**, including `sandbox` and `priority`, not only when a later run starts with them.
- **A next run that can't start** (its writer lost access, or the thread's options went stale) doesn't undo the status change that ended the run before it. Nor does it undo the reaper's status changes, which run for every tenant in one transaction. The waiting messages stay waiting, and the thread gets a system message saying why.
- **Other tenants:** a plan is recomputed only from its own tenant (or by Agentgres itself), so it is always judged by its own scope's settings. `regate_step` and `resolve_child_wait` ignore other tenants' steps.
- **`set_run_as` checks ALTER (and RUN AS OWNER for `owner`) itself,** even when nothing changes, so its log entry comes only from someone allowed to make it.

### Backing for what a skill unlocks, evals and datasets, ownership

- **A tool a skill unlocks is granted to an agent only while the skill's owner holds EXECUTE WITH GRANT OPTION on it.** The grant hangs off the owner's grant, unless the owner owns the tool or is an ADMIN. So a CASCADE revoke from the skill's owner takes the tool from every agent using the skill. Saving the agent again doesn't bring the tool back. A tool of that name made later by someone else isn't granted.
- **Only an ADMIN gives an object to someone else.** An owner who could hand a skill to an ADMIN would make whatever it unlocks look backed by that ADMIN. Grants an owner made before losing an object stay, as in Postgres: an ADMIN who takes an object away revokes them too if they should go.
- **An eval needs VIEW on its dataset and INVOKE on its agent,** checked when it's saved or retargeted. The eval shows the dataset's cases to whoever runs it.
- **Deleting an agent removes the WITH TOOLS bundles granted with INVOKE on it,** EXECUTE grants included.

### Memory, evals and bundles, from the eleventh review

- **An agent that remembers in a scope needs its author to hold READ there,** plus WRITE for `read_write`. The agent reads what's remembered either way.
- **Evals:**
  - An eval run starts only while the eval's owner still holds VIEW on its dataset and INVOKE on its agent, so revoking VIEW stops the evals built on it.
  - Saving an eval needs VIEW on each scorer it names.
  - A saved SQL scorer runs for those who may VIEW it, or who may RUN an eval that scores with it.
- **WITH TOOLS bundles:**
  - A bundle exists for its INVOKE grant. Revoking that grant, or deleting the agent, takes the bundle's other grants too.
  - A caller can't add grants to a bundle someone else made, or make grants with any `via` other than `grant` or `bundle`.
- **Revoking ADMIN leaves the grants the ex-ADMIN made,** including any to themselves, as in Postgres. When demoting someone, an ADMIN should revoke those too if they should go (`SHOW GRANTS` lists them by grantor).

### From the twelfth review

- **`start_run` is internal.** It trusts its options (thread, version, budget, replay). Callers start runs with `run_agent`, `send_message` or `replay_run`, which check those options first.
- **WITH TOOLS bundles have a root:** the INVOKE they were granted for.
  - A bundle goes when its root goes (revoked, or the agent deleted), even if it also holds INVOKE on a subagent.
  - `REVOKE … WITH TOOLS` takes a whole bundle only for someone who could revoke its root: its grantor, an ADMIN, or MANAGE on that agent. MANAGE on one of its tools isn't enough.
- **Approval requests by access:** with sight of the run's trace, a decider sees the request in full. Otherwise they see the tool and the policy's message, plus the call's arguments if they may see the run at all, but never the run's input or answer. A policy on one's own tool or skill doesn't open other people's runs to its author.
- **History stays with the object it belonged to.** Grants on an agent reach runs and conversations from that agent's first save on (`agent_since`), not those of an earlier agent of the same name. Approvals asked for by an earlier policy of a name aren't for the new policy's approvers. The run's starter and ADMINs keep access.
- **New code needs the code privilege every time.** Changing the SQL or function code of a tool needs CREATE TOOL:sql or :function; changing a policy's check needs CREATE POLICY. ALTER, or owning the object, isn't enough once that privilege is revoked.
- **Trying a policy on contexts of one's choosing** (`eval_policy_fn`) needs ALTER on it, as `test_policies` does.
- **An eval names only scorers that exist** and that its author may VIEW. A scorer runs through an eval only while the eval's owner may still VIEW it.
- **`*` can't be an object's name;** it means "all of them" in grants.

### From the thirteenth review

- **Made-up tool results don't satisfy policies.** See the fourteenth review below: steps with made-up results are marked instead, which covers every route by which they can arrive.
- **A replay is of a run in the caller's own tenant.** A run from another tenant, even an open one, is not found.
- **An idempotency key returns the earlier run only for the same agent in the same conversation.** Otherwise it's refused, so an old run can't become another thread's active run.
- **Granting a subagent WITH TOOLS** refreshes only the bundle granted for that subagent, never one it sits inside.
- **`memory.extract_facts`** needs OPERATE on the run, unless Agentgres itself calls it.
- **Changing a conversation's model** (`set_thread_model`) is for its starter, or someone who may MANAGE the agent. The next runs act for, and cost, the starter.

### From the fourteenth review

- **Steps whose results are made up are marked `synthetic`** (V0007). That covers a result from a mock, a saved mock (`tool_mocks`), a recording replayed in stub mode, or a shadow-mode write, and a subagent's result when the subagent didn't run live.
  - `step_exists` and `step_count` count synthetic steps only for the policy being evaluated, and only when the run's starter may ALTER that policy (its author, testing it). In an open tenant they always count. ALTER on an agent isn't enough: an agent's policies, and its subagents' and tools' policies, are often someone else's, and the call they gate runs live. For everyone else a made-up "verified: true" doesn't open a policy, however the run came to have it (fifteenth review).
  - Mocks, stub mode and shadow mode need no privilege of their own, so an eval runner with only RUN on the eval can run its cases with their mocks.
- **`replay_of` is set only by `replay_run`,** which checks the run it replays. Other entry points (`run_agent`, `start_thread`, `send_message`) refuse it.
- **A tool name that isn't a tool** (made up by the model, or put in its mouth by content it read) is blocked with a message to the model, and the run goes on. It used to fail the run.
- **The extraction model's facts don't replace facts a tool reported or someone set.** They're skipped, so run input can't steer a shared scope's facts.
- **Bearer tokens** for the gateway and studio are compared in constant time.

### Writing policies that gate on earlier steps

- **Use `step_exists` and `step_count`.** They skip made-up results. A check that queries `agentsql.steps` directly should add `AND NOT synthetic` itself.
- **What `step_exists('ask_user', …)` checks:** an `ask_user` answer is what the run's starter typed. It doesn't verify anything the starter claims.
- **Function tools in shadow mode** receive `sandbox: 'shadow'`. A function that fakes a dry-run result then has it stored as a real one, so a verifier shouldn't do that.
- **A policy names tools by name.** If a verifier tool is deleted and the name is made again, possibly by someone else, the policy trusts the new tool. Delete or change such policies with the tool.
- **A thread's options can't hold mocks.** They would apply to the runs of whoever writes in the thread later.

### From the sixteenth review

- **A remembered plan counts as signed off only for the agent it was signed off for.** Under `plan_approval: 'new_only'` it must have been learned from a run of the same agent that succeeded with its plan approved, so under APPROVE PLAN on that agent. Another agent sharing the memory scope, signed off by its own approvers, doesn't count. Neither does a success flag set afterwards with `record_outcome`.
- **Approval requests say the run's sandbox mode.** In a stub or shadow run, earlier results in the trace may be made up.
- **Evals of agents gated by someone else's `step_exists` policy:** in stub mode, a case's mocks satisfy that policy only when whoever runs the eval may ALTER the policy. Otherwise the policy denies (fails closed). Give such evals to the policy's author, or let the gated tools run live.

### From the seventeenth review

- **A sign-off covers the tools its plan names.** The plan step records `allowed_tools`: the agent's tools the plan text names, plus the tools of any skills it names. A plan reused from memory records the tools its own steps called. The approval request shows the list, and the planning prompt asks the model to name every tool by its exact name. After sign-off, the gate blocks any other tool ("not in the signed-off plan"), and the executor writes a new plan that needs a new sign-off. Built-ins (`update_plan`, `ask_user`, `load_skill`, `read_skill_file`) stay allowed.
- **A reused plan shows only itself.** With sign-off, the plan step for a remembered plan is that plan's checklist, not the goal's merged graph, which also holds paths nobody approved.
- **Goals keep text in every script.** `normalize_goal` drops ASCII punctuation and digits only. Text in another script, or in full-width letters, stays part of the goal, so a request with instructions written that way no longer matches a signed-off one.
- **With sign-off, a new message is a new request.** A message sent to a plan-gated agent's thread while a run is active doesn't join that run (`delivered: 'next_run'`). It starts the next run when this one ends, and that run gets its own sign-off.
- **A sign-off belongs to the agent incarnation it was given to.** `plan_signed_off` ignores runs from before the agent was last created.

### From the eighteenth review

- **A sign-off's tools come only from what the approver sees.** `allowed_tools` is read from the plan's checklist items, not from notes the planner wrote around them ("pay is not needed" no longer unlocks `pay`). Studio's approval card lists the tools that approving unlocks.
- **A run takes only its own person's messages.** A waiting message from someone else (one whose own run couldn't start, say because their access was revoked) no longer joins another person's run and runs with their rights.
- **An email-shaped token is an address only if it looks like one.** `normalize_goal` replaces an email only when its local part has short parts and at most two dots. A long dotted "address" that hides an instruction stays in the goal as words.
