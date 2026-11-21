# CSQL — Cloud Infrastructure as Relational State
*Concept brief + grammar sketch (working name; "Cloud SQL" is taken by Google Cloud)*

---

## 1. One-liner
A SQL dialect where cloud infrastructure is a set of **typed, constrained relations**, changes are **transactions with a reviewable plan**, and governance is enforced by the **database engine itself**, not by a separate policy tool.

## 2. Problem
- IaC (Terraform/OpenTofu, Pulumi) is good at *declaring* infra but bad at *asking questions* about it ("which public buckets are attached to prod roles?").
- SQL-over-cloud tools (Steampipe, CloudQuery) are good at questions but read-only.
- Existing SQL provisioning tools (StackQL, IaSQL) map `INSERT` to an API call. That gives SQL syntax, but not SQL **semantics**: no multi-resource transactions, no plan, no referential integrity, no constraints.
- AI agents are increasingly asked to provision infra. They write SQL well, but today they get raw API access with no guardrails, no dry-run and no rollback.

## 3. Prior art and the gap

| Tool | Read | Write | Multi-cloud | Plan / dry-run | Multi-resource txn | Policy as constraints | Agent (MCP) |
|---|---|---|---|---|---|---|---|
| Steampipe / CloudQuery | ✅ | ❌ | ✅ | — | — | ❌ | partial |
| StackQL | ✅ | ✅ (INSERT → API call) | ✅ | ❌ | ❌ | ❌ | ✅ |
| IaSQL (AWS, Postgres; development appears stalled) | ✅ | ✅ (2-way sync) | ❌ | partial | ✅ | partial (FKs) | ❌ |
| Terraform / OpenTofu | weak | ✅ | ✅ | ✅ | apply-level | via OPA/Sentinel | partial |
| **CSQL** | ✅ | ✅ | ✅ | ✅ `EXPLAIN` | ✅ `BEGIN/COMMIT` | ✅ native | ✅ first-class |

**StackQL is the main competitor.** It already does multi-cloud SQL writes and ships an MCP server. CSQL wins on **semantics and governance**, not on syntax.

## 4. Core design principles
1. **Desired state is a relation.** Rows describe what *should* exist. A reconciler converges the cloud to match, like Kubernetes but queryable.
2. **Every write is a transaction with a plan.** Nothing touches the cloud until `COMMIT`. `EXPLAIN` shows the diff, cost delta and blast radius.
3. **Integrity is enforced, not hoped for.** Foreign keys (subnet → VPC), `CHECK` constraints (no `0.0.0.0/0` on port 22) and cost budgets are schema objects.
4. **Agents are a principal type.** Agent sessions get row-level security, mandatory plan review and spend caps.
5. **Don't hand-write providers.** Generate schemas from Terraform/OpenTofu provider schemas and OpenAPI specs to get broad coverage on day one.

## 5. Grammar sketch

### 5.1 Connect and attach providers
```sql
ATTACH PROVIDER aws   AS aws   WITH (profile = 'prod', regions = ('us-east-1','us-west-2'));
ATTACH PROVIDER azure AS az    WITH (subscription = 'b1f…');
ATTACH PROVIDER cdp   AS cldr  WITH (environment = 'prod-hybrid');   -- on-prem / private cloud
```

### 5.2 First-class DDL for common resources (sugar over rows)
```sql
CREATE VPC prod_vpc
  ON aws
  WITH (cidr = '10.0.0.0/16', region = 'us-east-1')
  TAGS (env = 'prod', owner = 'platform');

CREATE SUBNET prod_private_a
  IN VPC prod_vpc
  WITH (cidr = '10.0.1.0/24', az = 'us-east-1a', public = false);
```

### 5.3 Generic DML (works for any generated resource type)
```sql
INSERT INTO aws.ec2_instances (name, instance_type, subnet, ami, tags)
SELECT 'web-' || g, 't3.medium', 'prod_private_a', 'ami-0abc…', '{"env":"prod"}'
FROM generate_series(1, 3) AS g;

UPDATE aws.ec2_instances
SET instance_type = 't3.large'
WHERE tags->>'env' = 'prod' AND cpu_p95_7d > 80;   -- joins live metrics

DELETE FROM aws.ebs_volumes
WHERE attached = false AND age > INTERVAL '30 days';
```

### 5.4 Transactions, plan and apply
```sql
BEGIN;
  CREATE VPC staging_vpc ON aws WITH (cidr = '10.1.0.0/16');
  CREATE SUBNET staging_a IN VPC staging_vpc WITH (cidr = '10.1.1.0/24');
  INSERT INTO aws.rds_instances (name, engine, subnet_group, size)
    VALUES ('staging-db', 'postgres16', 'staging_a', 'db.t3.medium');

EXPLAIN;            -- shows: + 3 create, 0 update, 0 destroy | est. +$142/mo | deps graph
COMMIT;             -- reconciler executes in dependency order; on failure → compensating rollback
-- or ROLLBACK;     -- nothing touched the cloud
```

`EXPLAIN` output (example):
```
PLAN  txn_8f21  (principal: agent:provisioner-01)
  + aws.vpc            staging_vpc       10.1.0.0/16
  + aws.subnet         staging_a         → staging_vpc
  + aws.rds_instance   staging-db        postgres16 / db.t3.medium
COST DELTA   +$142.30 / month
POLICY       ✅ 6 passed   ⚠ 1 warning (rds: backup_retention < 7d)
REQUIRES     human approval (agent principal, cost > $100)
```

### 5.5 Policy as schema
```sql
ALTER TABLE aws.security_group_rules
  ADD CONSTRAINT no_public_ssh
  CHECK (NOT (port = 22 AND cidr = '0.0.0.0/0'));

ALTER TABLE aws.s3_buckets
  ADD CONSTRAINT prod_buckets_private
  CHECK (tags->>'env' <> 'prod' OR public_access_block = true);

CREATE BUDGET team_ml ON (tags->>'team' = 'ml') LIMIT 25000 USD PER MONTH;
```

### 5.6 Agent governance
```sql
CREATE PRINCIPAL agent_provisioner TYPE AGENT;

GRANT INSERT, UPDATE ON aws.ec2_instances TO agent_provisioner
  WHERE tags->>'env' IN ('dev','staging');           -- row-level scope

ALTER PRINCIPAL agent_provisioner
  SET require_plan_approval = true,
      max_cost_delta = 200 USD,
      forbid DELETE;
```

### 5.7 Drift and audit
```sql
SELECT * FROM csql.drift WHERE provider = 'aws';     -- desired vs actual
SELECT * FROM csql.history                            -- every txn, plan, principal, approver
WHERE principal_type = 'AGENT' AND committed_at > now() - INTERVAL '7 days';
```

## 6. Architecture (high level)
1. **Parser/planner:** a Postgres-compatible dialect (extend DuckDB or Postgres via an extension or wire protocol) so every SQL client and BI tool works.
2. **Catalog:** resource schemas generated from Terraform/OpenTofu provider schemas and OpenAPI specs, with FKs inferred from reference attributes.
3. **State store:** desired state plus observed state (periodic and event-driven refresh), with a history table.
4. **Reconciler:** a dependency-ordered executor that reuses provider plugins, with compensating actions for rollback.
5. **Policy engine:** constraints, budgets and RLS evaluated at `EXPLAIN` and again at `COMMIT`.
6. **Interfaces:** psql wire protocol, an MCP server for agents and a GitOps mode (`.sql` migrations in a repo, applied by CI).

## 7. Honest risks
- **"Declarative wins" objection.** Answer it by making desired-state rows *the* declarative model, with DML as just the editing surface.
- **Cross-resource rollback isn't truly atomic.** Clouds don't support 2PC. Be explicit that this is saga-style compensation.
- **Provider coverage** is where IaSQL struggled. Generated schemas are a must.
- **StackQL moving up-stack** into plans and policy. Speed and the governance depth are the moat.
- **Naming:** avoid Cloud SQL (GCP) and SkySQL (MariaDB).

## 8. Possible wedge
**"Safe infra provisioning for AI agents."** Lead with plan, approval, constraints and audit for agent principals, which no SQL-over-cloud tool has. Hybrid/on-prem coverage is a second differentiator that most cloud-native tools lack.

## 9. MVP scope (8–10 weeks)
- AWS only, about 15 core resources (VPC, subnet, SG, EC2, S3, IAM role, RDS, EKS).
- `BEGIN / EXPLAIN / COMMIT / ROLLBACK`, FKs, `CHECK` constraints, cost delta.
- MCP server with an agent principal and approval gate.
- Drift view and history table.
