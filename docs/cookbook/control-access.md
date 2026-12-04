# Control who can use what

**You want** to decide who may run which agents, who may use which tools, and who may approve. For example, a support bot exposed to customers through your app shouldn't be able to do what only staff may do.

Everything has an owner, and access is granted in SQL. Nothing is refused until you turn checks on:

```sql
SET SECURITY MODE enforced;                      -- you become ADMIN

CREATE PRINCIPAL portal KIND service FOR ROLE portal_svc;   -- your app, mapped to its database role
CREATE PRINCIPAL "alice@acme.com";

GRANT INVOKE ON AGENT support_bot TO SERVICE portal WITH TOOLS;   -- run it, and use its tools, skills and subagents
GRANT EXECUTE ON TOOL get_order TO "alice@acme.com";
GRANT APPROVE ON POLICY refund_cap TO "alice@acme.com";
GRANT CREATE AGENT, CREATE TOOL OF KIND sql, http TO bob;

REVOKE INVOKE ON AGENT support_bot FROM portal WITH TOOLS;
SHOW GRANTS FOR "alice@acme.com";
```

## The rules

- **Who's calling** is the connection's database role (mapped with `FOR ROLE`), or the `agentsql.principal` setting; only an ADMIN may act as someone else.
- **Runs use the caller's rights.** A tool call needs `EXECUTE` for both the agent and whoever started the run, so an agent can't be used to do what its caller couldn't. (`ALTER AGENT … RUN AS OWNER` is the explicit exception, for an ADMIN.)
- **You can't build around a grant.** Making an agent with a tool needs `EXECUTE … WITH GRANT OPTION` on it.
- **Revokes apply at the next step** of running runs.
- **Rows:** for data each person may only partly see, use [app entities](build-an-app.md): their actions run under row-level security as the caller.

## Tenants

Separate teams or customers completely with tenants: each connection carries `agentsql.tenant_id` (`--tenant` on the CLI). Everything is scoped to the tenant.


## Why it works this way

An agent can be reached by people who shouldn't be able to do everything it can: a customer chatting with a support bot shouldn't be able to trigger what only staff may do.

- **Runs use the caller's rights,** so an agent can never be used as a way around permissions: it can only do what both it *and* the person asking may do.
- **It's off until you turn it on,** so a single person or a small team isn't slowed down by permissions they don't need yet.
- **Permissions use the same database rights system** you may already use for your data.

See also: [Access statements](../native-sql.md#access).
