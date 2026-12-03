# 15 — Skills

## 1. Purpose
Give agents **reusable, governed know-how** that is loaded only when needed, using the open **Agent Skills** format (a folder with a `SKILL.md`, now hosted by the Agentic AI Foundation), and close the loop between what agents **learn** (memory plans) and what teams **codify** (skills).

| Layer | Standard | Agentgres's role |
|---|---|---|
| Tools | MCP | Calls them, governs every call |
| Agent-to-agent | A2A | (Future) exposes agents as A2A agents |
| Know-how | **Agent Skills** | Stores, versions, governs and loads skills; drafts new skills from learned plans |
| Runs and governance | (none) | The run record, policy decisions and approvals |

## 2. Concepts
- **Skill:** a named, versioned package of instructions (the `SKILL.md` body), optional bundled files (references, templates, scripts), the tools it unlocks, and the policies that apply while it is in use.
- **Attached skill:** an agent lists the skills it may use. The model sees only each skill's name and description until it loads one.
- **Loading:** reading a skill's full instructions is a step (`load_skill`). It goes through the gate like any other action and is recorded in the run.
- **Skill-unlocked tools:** tools listed in a skill's `allowed-tools` become available to the agent **only after the skill is loaded in that run**. Capability follows know-how.
- **Skill-scoped policies:** policies targeted at a skill (`{"kind":"skill","name":"refund-procedure"}`) apply to a run only once that skill is loaded.
- **Learned skill:** a draft skill generated from a promoted memory plan, reviewed by a person, then published.

## 3. Format compatibility
Agentgres reads and writes the standard folder layout:

```
refund-procedure/
├── SKILL.md            # YAML frontmatter + Markdown instructions
├── references/         # optional documents the agent can read on demand
├── assets/             # optional templates
└── scripts/            # optional code (stored; executed only via sandboxed code tools, Phase 4)
```

`SKILL.md` frontmatter fields:

| Field | Required | Notes |
|---|---|---|
| `name` | ✅ | 1–64 chars, lowercase letters, digits and hyphens; matches the folder name |
| `description` | ✅ | ≤ 1024 chars; what the skill does and when to use it (this is what the model sees before loading) |
| `license` | | Kept as metadata |
| `compatibility` | | Kept as metadata |
| `metadata` | | Free-form map, kept |
| `allowed-tools` | | Space-separated tool names. **Agentgres meaning:** the Agentgres tools this skill unlocks once loaded |

Anything else in the frontmatter is preserved in `frontmatter` and written back on export.

## 4. Data model
```sql
CREATE TABLE agentsql.skills (
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  name        text NOT NULL CHECK (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(name) <= 64),
  version     int  NOT NULL DEFAULT 1,
  description text NOT NULL CHECK (length(description) BETWEEN 1 AND 1024),
  body        text NOT NULL,                 -- SKILL.md instructions (Markdown)
  frontmatter jsonb NOT NULL DEFAULT '{}',   -- full frontmatter as imported
  files       jsonb NOT NULL DEFAULT '{}',   -- {"references/policy.md": "…"} text files
  tools       text[] NOT NULL DEFAULT '{}',  -- allowed-tools: unlocked once loaded
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('draft','active','retired')),
  source      text NOT NULL DEFAULT 'authored' CHECK (source IN ('authored','imported','learned')),
  source_plan uuid,                          -- memory plan it was learned from
  is_current  boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name, version)
);
ALTER TABLE agentsql.agents ADD COLUMN skills text[] NOT NULL DEFAULT '{}';
-- policies.target_kind gains 'skill'
```

## 5. Runtime behaviour
1. **Context:** when an agent has skills, the model is told (system prompt) the list of skill names and descriptions, and gets two built-in tools:
   - `load_skill(name)` → returns the skill's instructions, the list of bundled files and the tools it unlocks;
   - `read_skill_file(name, path)` → returns one bundled file (third level of progressive disclosure).
2. **Gate:** `load_skill` is allowed only for skills attached to the agent, or skills an agent wrote (`write_skills`), which any run may load; `read_skill_file` only for loaded skills. Both can be targeted by ordinary policies (e.g. `CHECK (:name <> 'payments-admin' OR invoker_has_role('finance'))`).
3. **Unlocked tools:** a tool call is structurally allowed if the tool is in the agent's own tools **or** in `allowed-tools` of a skill loaded earlier in the run. Otherwise, when a skill offers it, it's blocked with `tool "X" is unlocked by skill Y; load it first with load_skill`.
4. **Skill-scoped policies** join the applicable policy set once their skill is loaded.
5. **Record:** loads appear in the step history like any tool call, so audits show which know-how was used for each decision.

## 6. Learned skills (memory → skills)
```
runs → plans (learned, scored) → promoted plan → memory.draft_skill_from_plan() → draft skill
     → human review/edit → agentsql.publish_skill() → active skill → attach to agents / export
```
- The draft's body contains the goal, when to use it, the step-by-step procedure (from the plan's Gherkin), the tools involved and the plan's track record (uses, success score, average cost).
- Drafts are `status = 'draft'`, `is_current = false`, `source = 'learned'` and are never visible to agents until published.
- Phase 3 replaces the template with model-written instructions; the review gate stays.

## 7. API
SQL:
```sql
agentsql.create_skill(name, description, body, options jsonb)  → version
    -- options: files {path: text}, tools text[] (allowed-tools), frontmatter, status, source
agentsql.publish_skill(name, version)                          → void   (draft → active, current)
agentsql.retire_skill(name)                                    → void
agentsql.attach_skill(agent, skill) / agentsql.detach_skill(agent, skill)
agentsql.get_skill(name, version DEFAULT current)              → jsonb
memory.draft_skill_from_plan(plan_id, skill_name)              → version (draft)
-- agents: create_agent(..., options => {"skills": ["refund-procedure"]})
-- policies: create_policy(..., target => {"kind":"skill","name":"refund-procedure"})
```
SDK: `client.createSkill()`, `client.attachSkill()`, `client.publishSkill()`, `importSkill(client, dir)`, `exportSkill(client, name, dir)`.
CLI: `agentsql skill import <dir>`, `agentsql skill export <name> <dir>`, `agentsql skill list`.

## 8. Governance and safety
- Skills are versioned; agents use the current active version at load time, and the step records the version loaded.
- Only attached skills (and skills agents wrote) can be loaded; tools only unlock through loaded skills; skill-scoped policies apply automatically.
- Bundled scripts are stored but **not executed** in this release; execution will go through sandboxed `code` tools (doc 13).
- Imported skills are data. Their instructions are shown to the model, so treat third-party skills like third-party code: review before attaching.
- Future: require an eval to pass before a new skill version becomes current (same mechanism as agent versions, doc 14).

## 9. Status
| Item | 0.2 alpha |
|---|---|
| Skills table, versions, create/publish/retire/attach | ✅ |
| `load_skill`, `read_skill_file` built-ins; recorded steps | ✅ |
| Skill-unlocked tools, skill-scoped policies | ✅ |
| Import/export Agent Skills folders | ✅ |
| Draft skill from a memory plan; publish | ✅ (template-based) |
| Eval gate on skill versions | Planned |
| Executing bundled scripts | Planned (Phase 4, sandboxed code tools) |
| Model-written learned skills | Planned (Phase 3) |

## Addendum (0.2.4): skill scripts (planned)

Skills can bundle `scripts/`, which Agentgres stores but doesn't run yet. The plan reuses tool folders:
- `agentsql skill deploy <dir>` turns each script into a tool the skill unlocks (`allowed-tools`);
- scripts with no dependencies become sandbox `code` tools (JavaScript or Python);
- the rest become `function` tools, deployed like `agentsql tool deploy`.

Draft skill versions, publish approval when a skill unlocks write tools or includes scripts, `TEST SKILL` against the agent's eval dataset, S3-backed reference files, and `IMPORT SKILL FROM S3/GIT` are planned with the tool registry work.
