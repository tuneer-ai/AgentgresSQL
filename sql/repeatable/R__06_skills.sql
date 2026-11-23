-- Skills: reusable, governed know-how in the Agent Skills (SKILL.md) format.
-- Agents see skill names and descriptions; loading one is a recorded, policy-checked step
-- (load_skill) that unlocks the skill's allowed tools and its skill-scoped policies.

CREATE OR REPLACE FUNCTION agentsql.create_skill(name text, description text, body text, options jsonb DEFAULT '{}')
RETURNS int LANGUAGE plpgsql AS $$
DECLARE v int; st text := coalesce(options->>'status', 'active'); tl text[];
BEGIN
  IF name !~ '^[a-z0-9]+(-[a-z0-9]+)*$' OR length(name) > 64 THEN
    PERFORM agentsql.raise('AS103', format('skill name "%s" must be 1-64 lowercase letters, digits and single hyphens', name));
  END IF;
  IF description IS NULL OR length(description) = 0 OR length(description) > 1024 THEN
    PERFORM agentsql.raise('AS103', 'skill description must be 1-1024 characters');
  END IF;
  tl := CASE
          WHEN jsonb_typeof(options->'tools') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(options->'tools'))
          WHEN options->'frontmatter' ? 'allowed-tools' THEN regexp_split_to_array(btrim(options->'frontmatter'->>'allowed-tools'), '\s+')
          ELSE '{}' END;
  SELECT coalesce(max(k.version), 0) + 1 INTO v FROM agentsql.skills k WHERE k.tenant_id = agentsql.tenant() AND k.name = create_skill.name;
  IF st = 'active' THEN
    UPDATE agentsql.skills k SET is_current = false WHERE k.tenant_id = agentsql.tenant() AND k.name = create_skill.name;
  END IF;
  INSERT INTO agentsql.skills (name, version, description, body, frontmatter, files, tools, status, source, source_plan, is_current)
  VALUES (name, v, description, body, coalesce(options->'frontmatter', '{}'), coalesce(options->'files', '{}'),
          coalesce(tl, '{}'), st, coalesce(options->>'source', 'authored'), (options->>'source_plan')::uuid, st = 'active');
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION agentsql.publish_skill(name text, version int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agentsql.skills k WHERE k.tenant_id = agentsql.tenant() AND k.name = publish_skill.name AND k.version = publish_skill.version) THEN
    PERFORM agentsql.raise('AS101', format('skill %s v%s not found', name, version));
  END IF;
  UPDATE agentsql.skills k SET is_current = false WHERE k.tenant_id = agentsql.tenant() AND k.name = publish_skill.name;
  UPDATE agentsql.skills k SET is_current = true, status = 'active'
  WHERE k.tenant_id = agentsql.tenant() AND k.name = publish_skill.name AND k.version = publish_skill.version;
END $$;

CREATE OR REPLACE FUNCTION agentsql.retire_skill(name text) RETURNS void LANGUAGE sql AS $$
  UPDATE agentsql.skills k SET status = 'retired' WHERE k.tenant_id = agentsql.tenant() AND k.name = retire_skill.name AND k.is_current
$$;

CREATE OR REPLACE FUNCTION agentsql.attach_skill(agent text, skill text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agentsql.skills k WHERE k.tenant_id = agentsql.tenant() AND k.name = skill AND k.is_current AND k.status = 'active') THEN
    PERFORM agentsql.raise('AS101', format('no active skill "%s"', skill));
  END IF;
  UPDATE agentsql.agents a SET skills = array_append(a.skills, skill)
  WHERE a.tenant_id = agentsql.tenant() AND a.name = agent AND a.is_current AND NOT (skill = ANY (a.skills));
END $$;

CREATE OR REPLACE FUNCTION agentsql.detach_skill(agent text, skill text) RETURNS void LANGUAGE sql AS $$
  UPDATE agentsql.agents a SET skills = array_remove(a.skills, skill)
  WHERE a.tenant_id = agentsql.tenant() AND a.name = agent AND a.is_current
$$;

-- Current active version by default; any version (including drafts) when given.
-- p_tenant: executors pass the run's tenant (their pooled connections carry no tenant setting)
DROP FUNCTION IF EXISTS agentsql.get_skill(text, int);
-- A skill as an agent sees it. Called with p_tenant by the executor for a run's load_skill (the agent's
-- USE was checked in the gate); otherwise the caller needs USE on the skill, or ALTER for a version that
-- isn't the current one (a draft made from a memory plan, say).
CREATE OR REPLACE FUNCTION agentsql.get_skill(name text, version int DEFAULT NULL, p_tenant text DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE out jsonb; cur boolean;
BEGIN
  IF p_tenant IS NOT NULL THEN PERFORM agentsql.require_unasserted('p_tenant'); END IF;
  IF p_tenant IS NULL AND agentsql.enforced() THEN
    SELECT k.is_current AND k.status = 'active' INTO cur FROM agentsql.skills k
    WHERE k.tenant_id = agentsql.tenant() AND k.name = get_skill.name AND (get_skill.version IS NULL OR k.version = get_skill.version)
    ORDER BY k.is_current DESC LIMIT 1;
    IF cur IS NULL THEN RETURN NULL; END IF;
    PERFORM agentsql.require('skill', get_skill.name, CASE WHEN cur THEN 'USE' ELSE 'ALTER' END);
  END IF;
  SELECT jsonb_build_object('name', k.name, 'version', k.version, 'description', k.description, 'instructions', k.body,
           'files', (SELECT coalesce(jsonb_agg(f ORDER BY f), '[]') FROM jsonb_object_keys(k.files) f),
           'unlocks_tools', to_jsonb(k.tools), 'frontmatter', k.frontmatter, 'status', k.status, 'source', k.source,
           'source_plan', k.source_plan)
  INTO out
  FROM agentsql.skills k
  WHERE k.tenant_id = coalesce(p_tenant, agentsql.tenant()) AND k.name = get_skill.name
    AND CASE WHEN get_skill.version IS NULL THEN k.is_current AND k.status = 'active' ELSE k.version = get_skill.version END;
  RETURN out;
END $$;

DROP FUNCTION IF EXISTS agentsql.skill_file(text, text);
-- A file of a skill's current version: USE on the skill, as for get_skill (p_tenant is the executor's).
CREATE OR REPLACE FUNCTION agentsql.skill_file(name text, path text, p_tenant text DEFAULT NULL) RETURNS text LANGUAGE plpgsql AS $$
DECLARE out text;
BEGIN
  IF p_tenant IS NOT NULL THEN PERFORM agentsql.require_unasserted('p_tenant');
  ELSIF EXISTS (SELECT 1 FROM agentsql.skills k WHERE k.tenant_id = agentsql.tenant() AND k.name = skill_file.name) THEN
    PERFORM agentsql.require('skill', skill_file.name, 'USE');
  END IF;
  SELECT k.files->>skill_file.path INTO out FROM agentsql.skills k
  WHERE k.tenant_id = coalesce(p_tenant, agentsql.tenant()) AND k.name = skill_file.name AND k.is_current AND k.status = 'active';
  RETURN out;
END $$;

-- Full export (all fields and file contents) for writing a SKILL.md folder.
-- Exporting is reading the whole thing: USE for the current active version, ALTER for any other (a draft).
CREATE OR REPLACE FUNCTION agentsql.export_skill(name text, version int DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE k agentsql.skills;
BEGIN
  SELECT * INTO k FROM agentsql.skills x
  WHERE x.tenant_id = agentsql.tenant() AND x.name = export_skill.name
    AND CASE WHEN export_skill.version IS NULL THEN x.is_current ELSE x.version = export_skill.version END;
  IF k.name IS NULL THEN RETURN NULL; END IF;
  PERFORM agentsql.require('skill', k.name, CASE WHEN k.is_current AND k.status = 'active' THEN 'USE' ELSE 'ALTER' END);
  RETURN to_jsonb(k);
END $$;

-- ---------------------------------------------------------------- learned skills
-- Draft a skill from a memory plan. Drafts are invisible to agents until agentsql.publish_skill().
CREATE OR REPLACE FUNCTION memory.draft_skill_from_plan(p_plan uuid, skill_name text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE p memory.plans; steps text; tools text; body text; descr text;
BEGIN
  SELECT * INTO p FROM memory.plans WHERE plan_id = p_plan AND tenant_id = agentsql.tenant();
  IF p.plan_id IS NULL THEN PERFORM agentsql.raise('AS101', 'plan not found'); END IF;
  PERFORM memory.require_scope(p.scope, 'READ');
  SELECT string_agg(format('%s. Call `%s`%s.', o, e->>'tool',
           CASE WHEN jsonb_array_length(e->'args') > 0
                THEN ' with ' || (SELECT string_agg(a, ', ') FROM jsonb_array_elements_text(e->'args') a) ELSE '' END), E'\n' ORDER BY o),
         string_agg(DISTINCT e->>'tool', ', ')
    INTO steps, tools
  FROM jsonb_array_elements(p.plan->'steps') WITH ORDINALITY AS x(e, o);
  descr := left(format('Learned procedure for requests like "%s". Uses %s. Success score %s over %s runs.',
                       p.goal_text, tools, round(p.score, 2), p.uses), 1024);
  body := format(E'# %s\n\nUse this skill for requests like: **%s**\n\nTrack record: %s uses, success score %s, average cost $%s.\n\n## Procedure\n\n%s\n\n## Scenarios\n\n```gherkin\n%s\n```\n\n## Notes\n\nDrafted automatically from memory plan `%s`. Review and edit before publishing.\n',
                 initcap(replace(skill_name, '-', ' ')), p.goal_text, p.uses, round(p.score, 2), round(coalesce(p.avg_cost_usd, 0), 4),
                 steps, p.gherkin, p.plan_id);
  RETURN agentsql.create_skill(skill_name, descr, body, jsonb_build_object(
    'status', 'draft', 'source', 'learned', 'source_plan', p.plan_id,
    'frontmatter', jsonb_build_object('name', skill_name, 'description', descr,
                     'metadata', jsonb_build_object('source', 'agentsql-memory', 'plan_id', p.plan_id, 'score', p.score, 'uses', p.uses))));
END $$;
