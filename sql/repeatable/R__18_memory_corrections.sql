-- Corrections that reach what was built on a fact (docs/design/22-memory-corrections.md). What an agent was shown is
-- recorded, and so is what it then saved from it: a fact it says it worked out, or a file or fact that repeats what it
-- read. When a fact changes, everything resting on it is out of date until it is said again, corrected or confirmed.

-- The work a run belongs to: its conversation, or the task it is part of. As the workspace_id of its files.
CREATE OR REPLACE FUNCTION memory.work_of(p_run uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT coalesce(r.thread_id, r.root_run_id, r.run_id) FROM agentsql.runs r WHERE r.run_id = p_run
$$;

-- What a step showed the agent: the facts its result (or the note of what is known, at the start) names by id.
CREATE OR REPLACE FUNCTION memory.reads_on_step() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ids text[];
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NULL; END IF;
  BEGIN
    IF NEW.kind = 'note' AND NEW.args->>'source' = 'context' THEN
      SELECT array_agg(DISTINCT x #>> '{}') INTO ids FROM jsonb_path_query(NEW.args, '$.facts[*]') x;
    ELSIF NEW.kind = 'tool' AND NEW.result::text LIKE '%"fact_id"%' THEN
      SELECT array_agg(DISTINCT x #>> '{}') INTO ids FROM jsonb_path_query(NEW.result, 'strict $.**.fact_id') x WHERE jsonb_typeof(x) = 'string';
    END IF;
    IF ids IS NULL THEN RETURN NULL; END IF;
    INSERT INTO memory.fact_reads (work_id, fact_id, tenant_id, run_id, step_id)
    SELECT memory.work_of(NEW.run_id), f.fact_id, f.tenant_id, NEW.run_id, NEW.step_id
      FROM memory.facts f JOIN agentsql.runs r ON r.run_id = NEW.run_id
     WHERE f.fact_id::text = ANY (ids) AND f.tenant_id = NEW.tenant_id AND memory.sees(f.owner, r.invoker, f.tenant_id)
    ON CONFLICT DO NOTHING;
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'what step % read: %', NEW.step_id, SQLERRM;
  END;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS fact_reads ON agentsql.steps;
CREATE TRIGGER fact_reads AFTER INSERT OR UPDATE OF status ON agentsql.steps
  FOR EACH ROW WHEN (NEW.status = 'committed') EXECUTE FUNCTION memory.reads_on_step();

-- Whether a text (as an entity_key) repeats a fact: both what it is about and its value.
CREATE OR REPLACE FUNCTION memory.repeats(p_key text, f memory.facts) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT f.subject <> 'me' AND memory.entity_key(f.subject) <> '' AND memory.entity_key(f.object #>> '{}') <> ''
     AND position(' ' || memory.entity_key(f.subject) || ' ' IN ' ' || p_key || ' ') > 0
     AND position(' ' || memory.entity_key(f.object #>> '{}') || ' ' IN ' ' || p_key || ' ') > 0
$$;

-- A fact an agent (or a model reading its work) saved rests on what that work had read and it repeats.
CREATE OR REPLACE FUNCTION memory.fact_rests_on() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_run_id IS NULL OR NEW.trust > 1 OR NEW.source = 'tool' THEN RETURN NULL; END IF;
  INSERT INTO memory.rests_on (kind, ref, fact_id, tenant_id, scope, declared, run_id)
  SELECT 'fact', NEW.fact_id::text, f.fact_id, NEW.tenant_id, NEW.scope, false, NEW.source_run_id
    FROM memory.fact_reads x JOIN memory.facts f ON f.fact_id = x.fact_id
   WHERE x.work_id = memory.work_of(NEW.source_run_id) AND f.scope = NEW.scope AND f.fact_id <> NEW.fact_id
     AND (memory.entity_key(f.subject), memory.entity_key(f.predicate)) IS DISTINCT FROM (memory.entity_key(NEW.subject), memory.entity_key(NEW.predicate))
     AND memory.repeats(memory.entity_key(NEW.subject || ' ' || NEW.predicate || ' ' || (NEW.object #>> '{}')), f)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS fact_rests_on ON memory.facts;
CREATE TRIGGER fact_rests_on AFTER INSERT ON memory.facts FOR EACH ROW EXECUTE FUNCTION memory.fact_rests_on();

-- What an agent says a fact was worked out from: ids of facts this work was shown. It replaces what was recorded
-- before, so saying a fact again after checking it brings it up to date.
CREATE OR REPLACE FUNCTION memory.rest_fact_on(p_fact uuid, p_because jsonb, p_run uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE f memory.facts; unread text;
BEGIN
  PERFORM agentsql.require_trusted('rest_fact_on');
  SELECT * INTO f FROM memory.facts x WHERE x.fact_id = p_fact;
  p_because := CASE jsonb_typeof(p_because) WHEN 'array' THEN p_because WHEN 'string' THEN jsonb_build_array(p_because) ELSE '[]' END;
  SELECT string_agg(b, ', ') INTO unread FROM jsonb_array_elements_text(p_because) b
   WHERE NOT EXISTS (SELECT 1 FROM memory.fact_reads x JOIN memory.facts y ON y.fact_id = x.fact_id
                      WHERE x.work_id = memory.work_of(p_run) AND y.scope = f.scope AND x.fact_id::text = b);
  IF unread IS NOT NULL THEN
    PERFORM agentsql.raise('MEM204', format('because takes the fact_id of facts you looked up in this conversation (recall and explore_context give them), not %s', unread));
  END IF;
  DELETE FROM memory.rests_on x WHERE x.kind = 'fact' AND x.ref = p_fact::text AND x.run_id IS DISTINCT FROM p_run;
  INSERT INTO memory.rests_on (kind, ref, fact_id, tenant_id, scope, declared, run_id)
  SELECT DISTINCT 'fact', p_fact::text, b::uuid, f.tenant_id, f.scope, true, p_run FROM jsonb_array_elements_text(p_because) b WHERE b <> p_fact::text
  ON CONFLICT (kind, ref, fact_id) DO UPDATE SET declared = true, run_id = EXCLUDED.run_id;
  IF f.rule_pred IS NOT NULL THEN PERFORM memory.rules_changed(f.tenant_id, f.scope); END IF;
END $$;

-- A file's text as it is now: it rests on the facts this work had read and it repeats, and no longer on those it
-- doesn't. For the trigger of the table that holds the files.
CREATE OR REPLACE FUNCTION memory.file_rests_on(p_tenant text, p_work uuid, p_path text, p_step uuid, p_content text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE k text; v_ref text := p_work || ':' || p_path; v_run uuid := (SELECT s.run_id FROM agentsql.steps s WHERE s.step_id = p_step);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM memory.fact_reads x WHERE x.work_id = p_work) AND NOT EXISTS (SELECT 1 FROM memory.rests_on x WHERE x.kind = 'file' AND x.ref = v_ref) THEN RETURN; END IF;
  k := memory.entity_key(p_content);
  DELETE FROM memory.rests_on x WHERE x.kind = 'file' AND x.ref = v_ref
     AND NOT EXISTS (SELECT 1 FROM memory.facts f WHERE f.fact_id = x.fact_id AND memory.repeats(k, f));
  INSERT INTO memory.rests_on (kind, ref, fact_id, tenant_id, scope, declared, run_id)
  SELECT 'file', v_ref, f.fact_id, f.tenant_id, f.scope, false, v_run
    FROM memory.fact_reads x JOIN memory.facts f ON f.fact_id = x.fact_id
   WHERE p_step IS NOT NULL AND x.work_id = p_work AND x.tenant_id = p_tenant AND memory.repeats(k, f)
  ON CONFLICT DO NOTHING;
END $$;

-- A fact that stops holding: the rules of its scope must look again if something rests on it, and what rested on a
-- forgotten one is told so.
CREATE OR REPLACE FUNCTION memory.basis_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM memory.rests_on x WHERE x.kind = 'fact' AND x.ref = OLD.fact_id::text;
    DELETE FROM memory.fact_reads x WHERE x.fact_id = OLD.fact_id;
    UPDATE memory.rests_on x SET gone_at = clock_timestamp() WHERE x.fact_id = OLD.fact_id;
  ELSIF NEW.valid_to IS NULL OR OLD.valid_to IS NOT NULL THEN RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM memory.rests_on x WHERE x.fact_id = OLD.fact_id AND x.kind = 'fact') THEN PERFORM memory.rules_changed(OLD.tenant_id, OLD.scope); END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS basis_changed ON memory.facts;
CREATE TRIGGER basis_changed AFTER UPDATE OF valid_to OR DELETE ON memory.facts FOR EACH ROW EXECUTE FUNCTION memory.basis_changed();

-- What is out of date in a scope (every scope: NULL): each current fact or file, and the changed fact behind it,
-- through any number of facts in between. A fact that was replaced and then said again still holds.
CREATE OR REPLACE FUNCTION memory.outdated(p_tenant text, p_scope text) RETURNS TABLE (kind text, ref text, basis uuid, since timestamptz) LANGUAGE sql STABLE AS $$
  WITH RECURSIVE late AS (
    SELECT r.kind, r.ref, r.fact_id AS basis, coalesce(r.gone_at, f.valid_to) AS since
      FROM memory.rests_on r LEFT JOIN memory.facts f ON f.fact_id = r.fact_id
     WHERE r.tenant_id = p_tenant AND (p_scope IS NULL OR r.scope = p_scope) AND (f.fact_id IS NULL OR f.valid_to IS NOT NULL)
       AND (r.kind = 'file' OR EXISTS (SELECT 1 FROM memory.facts d WHERE d.fact_id::text = r.ref AND d.valid_to IS NULL))
       AND NOT EXISTS (SELECT 1 FROM memory.facts n WHERE n.tenant_id = f.tenant_id AND n.scope = f.scope AND n.valid_to IS NULL AND n.object = f.object
                         AND memory.entity_key(n.subject) = memory.entity_key(f.subject) AND memory.entity_key(n.predicate) = memory.entity_key(f.predicate))
    UNION
    SELECT r.kind, r.ref, l.basis, l.since
      FROM late l JOIN memory.rests_on r ON l.kind = 'fact' AND r.fact_id = l.ref::uuid
     WHERE r.kind = 'file' OR EXISTS (SELECT 1 FROM memory.facts d WHERE d.fact_id::text = r.ref AND d.valid_to IS NULL)
  )
  SELECT * FROM late
$$;

-- What changed, for someone who may see it: "launch review — day: Tuesday" is now "Wednesday".
CREATE OR REPLACE FUNCTION memory.what_changed(p_basis uuid, p_viewer text) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE f memory.facts; now_is text;
BEGIN
  SELECT * INTO f FROM memory.facts x WHERE x.fact_id = p_basis;
  IF f.fact_id IS NULL THEN RETURN 'something it rests on was forgotten'; END IF;
  IF NOT memory.sees(f.owner, p_viewer, f.tenant_id) THEN RETURN 'something it rests on changed'; END IF;
  SELECT string_agg(n.object #>> '{}', ', ' ORDER BY n.valid_from) INTO now_is FROM memory.facts n
   WHERE n.tenant_id = f.tenant_id AND n.scope = f.scope AND n.valid_to IS NULL AND n.owner IS NOT DISTINCT FROM f.owner
     AND memory.entity_key(n.subject) = memory.entity_key(f.subject) AND memory.entity_key(n.predicate) = memory.entity_key(f.predicate);
  RETURN format('"%s — %s: %s" %s', f.subject, replace(f.predicate, '_', ' '), f.object #>> '{}', coalesce('is now "' || now_is || '"', 'no longer holds'));
END $$;

-- The out-of-date facts and files a person sees, each with everything that changed under it. For lookups by an executor.
CREATE OR REPLACE FUNCTION memory.outdated_for(p_tenant text, p_scope text, p_viewer text) RETURNS TABLE (kind text, ref text, because text, since timestamptz)
LANGUAGE plpgsql STABLE AS $$
DECLARE v text := memory.viewer(p_viewer);
BEGIN
  IF p_tenant IS DISTINCT FROM agentsql.tenant() THEN PERFORM agentsql.require_unasserted('memory of another tenant'); END IF;
  RETURN QUERY SELECT o.kind, o.ref, string_agg(DISTINCT memory.what_changed(o.basis, v), '; '), max(o.since) FROM memory.outdated(p_tenant, p_scope) o
   WHERE CASE o.kind
     WHEN 'fact' THEN EXISTS (SELECT 1 FROM memory.facts f WHERE f.fact_id::text = o.ref AND memory.sees(f.owner, v, p_tenant))
     ELSE memory.sees_work(p_tenant, split_part(o.ref, ':', 1)::uuid, v) END
   GROUP BY o.kind, o.ref;
END $$;

-- Whether a piece of work, and so its files, is a person's: their conversation or task.
CREATE OR REPLACE FUNCTION memory.sees_work(p_tenant text, p_work uuid, p_viewer text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM agentsql.threads t WHERE t.thread_id = p_work AND t.tenant_id = p_tenant AND t.created_by = p_viewer)
      OR EXISTS (SELECT 1 FROM agentsql.runs r WHERE r.run_id = p_work AND r.tenant_id = p_tenant AND r.invoker = p_viewer)
$$;

CREATE OR REPLACE FUNCTION memory.show_outdated(p_scope text) RETURNS TABLE (kind text, id text, what text, because text, since timestamptz) LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM memory.require_scope(p_scope, 'READ');
  RETURN QUERY SELECT o.kind, o.ref,
      CASE o.kind WHEN 'fact' THEN (SELECT f.subject || ' — ' || replace(f.predicate, '_', ' ') || ': ' || (f.object #>> '{}') FROM memory.facts f WHERE f.fact_id::text = o.ref)
                  ELSE substr(o.ref, 38) END,
      o.because, o.since
    FROM memory.outdated_for(agentsql.tenant(), p_scope, NULL) o ORDER BY o.since DESC, 3;
END $$;

-- A person says a file is right as it is.
CREATE OR REPLACE FUNCTION memory.confirm_file(p_ref text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('agentsql.tool_run', true), '') <> '' THEN PERFORM agentsql.raise('MEM303', 'only a person can confirm a file, not an agent or a tool'); END IF;
  IF p_ref !~* '^[0-9a-f-]{36}:.' OR NOT memory.sees_work(agentsql.tenant(), left(p_ref, 36)::uuid, agentsql.principal())
     OR NOT EXISTS (SELECT 1 FROM memory.rests_on x WHERE x.kind = 'file' AND x.ref = p_ref AND x.tenant_id = agentsql.tenant()) THEN
    PERFORM agentsql.raise('MEM203', 'no file of yours with that id rests on a fact: SHOW OUTDATED MEMORY lists them');
  END IF;
  DELETE FROM memory.rests_on x WHERE x.kind = 'file' AND x.ref = p_ref AND x.tenant_id = agentsql.tenant();
  RETURN p_ref;
END $$;
