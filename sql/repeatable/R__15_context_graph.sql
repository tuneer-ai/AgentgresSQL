-- The context graph, phase 1 (docs/design/19-context-graph.md): nodes and edges written by triggers from what the
-- runtime records (runs, committed steps, facts, the feed, workspace files), and traversal in plain SQL
-- (neighbors, path, lineage). No model is involved. Every edge carries the run and step that made it and the time it
-- held; queries see only the caller's tenant and the runs the caller may see.

-- ---------------------------------------------------------------- writing

-- memory.entity_key (an entity's key) is defined in V0016, with the facts index that uses it.

-- The node for (kind, ref), made if it isn't there yet; props are merged in when they add something.
CREATE OR REPLACE FUNCTION memory.gnode(p_tenant text, p_kind text, p_ref text, p_name text, p_props jsonb DEFAULT '{}') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE id uuid;
BEGIN
  SELECT node_id INTO id FROM memory.nodes WHERE tenant_id = p_tenant AND kind = p_kind AND ref = p_ref;
  IF id IS NULL THEN
    INSERT INTO memory.nodes (tenant_id, kind, ref, name, props)
    VALUES (p_tenant, p_kind, p_ref, left(coalesce(nullif(btrim(p_name), ''), p_ref), 300), coalesce(p_props, '{}'))
    ON CONFLICT (tenant_id, kind, ref) DO NOTHING RETURNING node_id INTO id;
    IF id IS NULL THEN SELECT node_id INTO id FROM memory.nodes WHERE tenant_id = p_tenant AND kind = p_kind AND ref = p_ref; END IF;
  ELSIF p_props IS NOT NULL AND p_props <> '{}' THEN
    UPDATE memory.nodes SET props = props || p_props WHERE node_id = id AND NOT props @> p_props;
  END IF;
  RETURN id;
END $$;

-- An edge, unless the same one already holds.
CREATE OR REPLACE FUNCTION memory.gedge(p_tenant text, p_src uuid, p_rel text, p_dst uuid, p_run uuid DEFAULT NULL, p_step uuid DEFAULT NULL,
                                        p_props jsonb DEFAULT '{}', p_confidence numeric DEFAULT 1, p_from timestamptz DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO memory.edges (tenant_id, src, rel, dst, props, confidence, source_run_id, source_step_id, valid_from)
  SELECT p_tenant, p_src, p_rel, p_dst, coalesce(p_props, '{}'), coalesce(p_confidence, 1), p_run, p_step, coalesce(p_from, clock_timestamp())
  WHERE p_src IS NOT NULL AND p_dst IS NOT NULL AND p_src <> p_dst
  ON CONFLICT (tenant_id, src, rel, dst) WHERE valid_to IS NULL DO NOTHING
$$;

CREATE OR REPLACE FUNCTION memory.gnode_thread(p_thread uuid) RETURNS uuid LANGUAGE sql AS $$
  SELECT memory.gnode(t.tenant_id, 'thread', t.thread_id::text, coalesce(t.title, 'conversation with ' || t.agent_name), jsonb_build_object('agent', t.agent_name))
  FROM agentsql.threads t WHERE t.thread_id = p_thread
$$;

CREATE OR REPLACE FUNCTION memory.gnode_run(p_run uuid) RETURNS uuid LANGUAGE sql AS $$
  SELECT memory.gnode(r.tenant_id, 'run', r.run_id::text, r.agent_name || ' run',
    jsonb_build_object('agent', r.agent_name, 'started', r.created_at))
  FROM agentsql.runs r WHERE r.run_id = p_run
$$;

-- A step's node, with its step_of edge to its run.
CREATE OR REPLACE FUNCTION memory.gnode_step(p_step uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE s agentsql.steps; id uuid;
BEGIN
  SELECT * INTO s FROM agentsql.steps WHERE step_id = p_step;
  IF s.step_id IS NULL THEN RETURN NULL; END IF;
  id := memory.gnode(s.tenant_id, 'step', s.step_id::text, coalesce(s.tool_name, s.kind) || ' (step ' || s.seq || ')',
    jsonb_build_object('run_id', s.run_id, 'seq', s.seq, 'tool', s.tool_name));
  PERFORM memory.gedge(s.tenant_id, id, 'step_of', memory.gnode_run(s.run_id), s.run_id, s.step_id, '{}', 1, s.created_at);
  RETURN id;
END $$;

-- A workspace file (workspace id and path), written by a step or attached to a conversation. Called by the workspace's
-- own trigger (the workspace schema belongs to the agent that defines it, e.g. Pingu's setup).
CREATE OR REPLACE FUNCTION memory.graph_file(p_tenant text, p_workspace uuid, p_path text, p_step uuid DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE f uuid; run uuid; th uuid;
BEGIN
  f := memory.gnode(p_tenant, 'file', p_workspace || ':' || p_path, p_path, jsonb_build_object('workspace', p_workspace, 'path', p_path));
  IF p_step IS NOT NULL THEN
    SELECT run_id INTO run FROM agentsql.steps WHERE step_id = p_step;
    IF run IS NOT NULL THEN PERFORM memory.gedge(p_tenant, memory.gnode_step(p_step), 'wrote', f, run, p_step); END IF;
  ELSE
    SELECT thread_id INTO th FROM agentsql.threads WHERE thread_id = p_workspace AND tenant_id = p_tenant;
    IF th IS NOT NULL THEN PERFORM memory.gedge(p_tenant, f, 'attached_to', memory.gnode_thread(th)); END IF;
  END IF;
  RETURN f;
END $$;

-- A fact: its node, an about edge to its subject, and the predicate as an edge from subject to object when the
-- object is a name. Those two carry the fact's id, so superseding the fact closes them; the asserted edge from the
-- step that stated it stays (that it was asserted is history, not a claim).
CREATE OR REPLACE FUNCTION memory.graph_fact(f memory.facts) RETURNS void LANGUAGE plpgsql AS $$
DECLARE fn uuid; subj uuid; obj text; src uuid; tag jsonb := jsonb_build_object('fact_id', f.fact_id);
BEGIN
  obj := CASE WHEN jsonb_typeof(f.object) = 'string' THEN f.object #>> '{}' ELSE f.object::text END;
  fn := memory.gnode(f.tenant_id, 'fact', f.fact_id::text, left(f.subject || ' ' || f.predicate || ' ' || obj, 300),
    jsonb_build_object('scope', f.scope, 'subject', f.subject, 'predicate', f.predicate, 'object', f.object, 'confidence', f.confidence));
  subj := memory.gnode(f.tenant_id, 'entity', memory.entity_key(f.subject), f.subject);
  PERFORM memory.gedge(f.tenant_id, fn, 'about', subj, f.source_run_id, f.source_step_id, tag, f.confidence, f.valid_from);
  IF jsonb_typeof(f.object) = 'string' AND memory.entity_key(obj) <> '' AND length(obj) <= 200 THEN
    PERFORM memory.gedge(f.tenant_id, subj, replace(memory.entity_key(f.predicate), ' ', '_'), memory.gnode(f.tenant_id, 'entity', memory.entity_key(obj), obj),
      f.source_run_id, f.source_step_id, tag, f.confidence, f.valid_from);
  END IF;
  src := CASE WHEN f.source_step_id IS NOT NULL THEN memory.gnode_step(f.source_step_id)
              WHEN f.source_run_id IS NOT NULL THEN memory.gnode_run(f.source_run_id) END;
  -- that the step asserted it stays true when the fact is superseded (only what it claimed stops holding)
  PERFORM memory.gedge(f.tenant_id, src, 'asserted', fn, f.source_run_id, f.source_step_id, '{}', 1, f.valid_from);
  IF f.valid_to IS NOT NULL THEN
    UPDATE memory.edges SET valid_to = f.valid_to WHERE props->>'fact_id' = f.fact_id::text AND valid_to IS NULL;
  END IF;
END $$;

-- ---------------------------------------------------------------- triggers
-- The graph never stops the work it records: a failure here is a warning, and the run, step or fact goes ahead.

CREATE OR REPLACE FUNCTION memory.graph_on_run() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n uuid;
BEGIN
  BEGIN
    n := memory.gnode_run(NEW.run_id);
    IF NEW.thread_id IS NOT NULL THEN PERFORM memory.gedge(NEW.tenant_id, n, 'in_thread', memory.gnode_thread(NEW.thread_id), NEW.run_id, NULL, '{}', 1, NEW.created_at); END IF;
    IF NEW.parent_run_id IS NOT NULL THEN
      PERFORM memory.gedge(NEW.tenant_id, n, 'subrun_of', memory.gnode_run(NEW.parent_run_id), NEW.parent_run_id, NEW.parent_step_id, '{}', 1, NEW.created_at);
    END IF;
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'context graph: run %: %', NEW.run_id, SQLERRM;
  END;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS graph_run ON agentsql.runs;
CREATE TRIGGER graph_run AFTER INSERT OR UPDATE OF thread_id, parent_run_id ON agentsql.runs
  FOR EACH ROW EXECUTE FUNCTION memory.graph_on_run();

-- tool and subagent steps, once they've happened (committed, or failed)
CREATE OR REPLACE FUNCTION memory.graph_on_step() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s uuid;
BEGIN
  IF NEW.kind NOT IN ('tool', 'subagent') OR NEW.status NOT IN ('committed', 'failed') OR NEW.tool_name IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IN ('committed', 'failed') THEN RETURN NULL; END IF;
  BEGIN
    s := memory.gnode_step(NEW.step_id);
    IF NEW.status = 'failed' THEN UPDATE memory.nodes SET props = props || '{"failed": true}' WHERE node_id = s; END IF;
    IF NEW.kind = 'tool' THEN
      PERFORM memory.gedge(NEW.tenant_id, s, 'called', memory.gnode(NEW.tenant_id, 'tool', NEW.tool_name, NEW.tool_name), NEW.run_id, NEW.step_id, '{}', 1, NEW.created_at);
    ELSE
      PERFORM memory.gedge(NEW.tenant_id, s, 'delegated_to', memory.gnode(NEW.tenant_id, 'agent', NEW.tool_name, NEW.tool_name), NEW.run_id, NEW.step_id, '{}', 1, NEW.created_at);
    END IF;
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'context graph: step %: %', NEW.step_id, SQLERRM;
  END;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS graph_step ON agentsql.steps;
CREATE TRIGGER graph_step AFTER INSERT OR UPDATE OF status ON agentsql.steps
  FOR EACH ROW EXECUTE FUNCTION memory.graph_on_step();

CREATE OR REPLACE FUNCTION memory.graph_on_fact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    IF TG_OP = 'INSERT' THEN PERFORM memory.graph_fact(NEW);
    ELSIF OLD.valid_to IS NULL AND NEW.valid_to IS NOT NULL THEN
      -- superseded or retracted: its edges stop holding, and stay as history
      UPDATE memory.edges SET valid_to = NEW.valid_to WHERE props->>'fact_id' = NEW.fact_id::text AND valid_to IS NULL;
    END IF;
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'context graph: fact %: %', NEW.fact_id, SQLERRM;
  END;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS graph_fact ON memory.facts;
CREATE TRIGGER graph_fact AFTER INSERT OR UPDATE OF valid_to ON memory.facts
  FOR EACH ROW EXECUTE FUNCTION memory.graph_on_fact();

CREATE OR REPLACE FUNCTION memory.graph_on_feed_post() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    IF NEW.made_in_run IS NOT NULL THEN
      PERFORM memory.gedge(NEW.tenant_id, memory.gnode_run(NEW.made_in_run), 'made',
        memory.gnode(NEW.tenant_id, NEW.kind, NEW.name, NEW.name, jsonb_build_object('summary', left(NEW.summary, 300))), NEW.made_in_run);
    END IF;
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'context graph: feed post %: %', NEW.post_id, SQLERRM;
  END;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS graph_feed_post ON agentsql.feed_posts;
CREATE TRIGGER graph_feed_post AFTER INSERT ON agentsql.feed_posts FOR EACH ROW EXECUTE FUNCTION memory.graph_on_feed_post();

CREATE OR REPLACE FUNCTION memory.graph_on_feed_use() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p agentsql.feed_posts;
BEGIN
  BEGIN
    SELECT * INTO p FROM agentsql.feed_posts WHERE post_id = NEW.post_id;
    PERFORM memory.gedge(NEW.tenant_id, memory.gnode_run(NEW.run_id), 'reused', memory.gnode(NEW.tenant_id, p.kind, p.name, p.name), NEW.run_id, NEW.step_id);
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'context graph: feed use %: %', NEW.use_id, SQLERRM;
  END;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS graph_feed_use ON agentsql.feed_uses;
CREATE TRIGGER graph_feed_use AFTER INSERT ON agentsql.feed_uses FOR EACH ROW EXECUTE FUNCTION memory.graph_on_feed_use();

-- Everything recorded before the graph existed. Safe to run again: nodes and edges that exist are kept.
CREATE OR REPLACE FUNCTION memory.graph_backfill() RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r record; f memory.facts; n int := 0; e0 bigint; n0 bigint;
BEGIN
  IF NOT agentsql.trusted() THEN PERFORM agentsql.require_admin('backfill the context graph'); END IF;
  SELECT count(*) INTO n0 FROM memory.nodes; SELECT count(*) INTO e0 FROM memory.edges;
  FOR r IN SELECT * FROM agentsql.runs ORDER BY created_at LOOP
    PERFORM memory.gnode_run(r.run_id);
    IF r.thread_id IS NOT NULL THEN PERFORM memory.gedge(r.tenant_id, memory.gnode_run(r.run_id), 'in_thread', memory.gnode_thread(r.thread_id), r.run_id, NULL, '{}', 1, r.created_at); END IF;
    IF r.parent_run_id IS NOT NULL THEN PERFORM memory.gedge(r.tenant_id, memory.gnode_run(r.run_id), 'subrun_of', memory.gnode_run(r.parent_run_id), r.parent_run_id, r.parent_step_id, '{}', 1, r.created_at); END IF;
  END LOOP;
  FOR r IN SELECT * FROM agentsql.steps WHERE kind IN ('tool', 'subagent') AND status IN ('committed', 'failed') AND tool_name IS NOT NULL LOOP
    PERFORM memory.gedge(r.tenant_id, memory.gnode_step(r.step_id), CASE WHEN r.kind = 'tool' THEN 'called' ELSE 'delegated_to' END,
      memory.gnode(r.tenant_id, CASE WHEN r.kind = 'tool' THEN 'tool' ELSE 'agent' END, r.tool_name, r.tool_name), r.run_id, r.step_id, '{}', 1, r.created_at);
  END LOOP;
  FOR f IN SELECT * FROM memory.facts ORDER BY created_at LOOP PERFORM memory.graph_fact(f); END LOOP;
  FOR r IN SELECT * FROM agentsql.feed_posts WHERE made_in_run IS NOT NULL LOOP
    PERFORM memory.gedge(r.tenant_id, memory.gnode_run(r.made_in_run), 'made', memory.gnode(r.tenant_id, r.kind, r.name, r.name), r.made_in_run);
  END LOOP;
  FOR r IN SELECT u.*, p.kind AS pkind, p.name AS pname FROM agentsql.feed_uses u JOIN agentsql.feed_posts p USING (post_id) LOOP
    PERFORM memory.gedge(r.tenant_id, memory.gnode_run(r.run_id), 'reused', memory.gnode(r.tenant_id, r.pkind, r.pname, r.pname), r.run_id, r.step_id);
  END LOOP;
  IF to_regclass('workspace.files') IS NOT NULL THEN
    FOR r IN EXECUTE 'SELECT tenant_id, root_run_id, path, step_id FROM workspace.files' LOOP
      PERFORM memory.graph_file(r.tenant_id, r.root_run_id, r.path, r.step_id);
    END LOOP;
  END IF;
  RETURN jsonb_build_object('nodes', (SELECT count(*) FROM memory.nodes) - n0, 'edges', (SELECT count(*) FROM memory.edges) - e0);
END $$;

-- ---------------------------------------------------------------- reading

-- Whether the caller may see a node: their tenant, and for runs, steps and conversations, the same access as their
-- traces (agentsql.run_access). Edges are seen when both their ends are.
CREATE OR REPLACE FUNCTION memory.graph_visible(n memory.nodes) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT (n.tenant_id = agentsql.tenant() OR agentsql.trusted()) AND CASE n.kind
    WHEN 'run' THEN agentsql.run_access(n.ref::uuid) IS NOT NULL
    WHEN 'step' THEN agentsql.run_access((n.props->>'run_id')::uuid) IS NOT NULL
    WHEN 'thread' THEN NOT agentsql.enforced(n.tenant_id)
      OR EXISTS (SELECT 1 FROM agentsql.threads t WHERE t.thread_id = n.ref::uuid AND t.created_by = agentsql.principal())
      OR agentsql.is_admin(n.tenant_id, agentsql.principal())
    ELSE true END
$$;

-- A node's id, by kind and reference (a run_id, a tool's name, an entity's name, workspace:path for a file).
CREATE OR REPLACE FUNCTION memory.graph_node(p_kind text, p_ref text) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT node_id FROM memory.nodes n WHERE n.tenant_id = agentsql.tenant() AND n.kind = p_kind
    AND n.ref = CASE WHEN p_kind = 'entity' THEN memory.entity_key(p_ref) ELSE p_ref END AND memory.graph_visible(n)
$$;

-- Nodes whose name matches, best first: where to start exploring.
CREATE OR REPLACE FUNCTION memory.graph_search(p_text text, p_kinds text[] DEFAULT NULL, p_limit int DEFAULT 20)
RETURNS TABLE (node_id uuid, kind text, ref text, name text, props jsonb, degree bigint) LANGUAGE sql STABLE AS $$
  SELECT n.node_id, n.kind, n.ref, n.name, n.props,
         (SELECT count(*) FROM memory.edges e WHERE (e.src = n.node_id OR e.dst = n.node_id) AND e.valid_to IS NULL) AS degree
  FROM memory.nodes n
  WHERE n.tenant_id = agentsql.tenant() AND (p_kinds IS NULL OR n.kind = ANY (p_kinds))
    AND (n.name ILIKE '%' || p_text || '%' OR n.ref = p_text OR memory.entity_key(n.name) = memory.entity_key(p_text))
    AND memory.graph_visible(n)
  ORDER BY (memory.entity_key(n.name) = memory.entity_key(p_text)) DESC, length(n.name), n.created_at DESC
  LIMIT least(coalesce(p_limit, 20), 200)
$$;

-- The nodes within p_depth hops of a node (up to 4), with the edge that first reached each: a breadth-first walk
-- that visits each node once, so a busy graph costs what it returns. Only edges holding now, or at p_at. Tools,
-- skills and agents are shown but not walked through (that two runs called run_python doesn't relate them), unless
-- one is where the walk starts.
CREATE OR REPLACE FUNCTION memory.neighbors(p_node uuid, p_depth int DEFAULT 1, p_rels text[] DEFAULT NULL, p_direction text DEFAULT 'both',
                                            p_at timestamptz DEFAULT NULL, p_limit int DEFAULT 200)
RETURNS TABLE (depth int, edge_id uuid, src uuid, rel text, dst uuid, node_id uuid, kind text, ref text, name text, props jsonb,
               confidence numeric, source_run_id uuid, source_step_id uuid, valid_from timestamptz, valid_to timestamptz)
LANGUAGE plpgsql STABLE AS $$
DECLARE seen uuid[]; frontier uuid[]; d int := 0; lim int := least(coalesce(p_limit, 200), 1000); got int := 0; nxt uuid[]; r record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM memory.nodes n WHERE n.node_id = p_node AND memory.graph_visible(n)) THEN RETURN; END IF;
  seen := ARRAY[p_node]; frontier := ARRAY[p_node];
  WHILE d < least(greatest(coalesce(p_depth, 1), 1), 4) AND cardinality(frontier) > 0 AND got < lim LOOP
    d := d + 1; nxt := ARRAY[]::uuid[];
    FOR r IN
      SELECT DISTINCT ON (nx.node_id) e.*, nx.node_id AS nid, nx.kind AS nkind, nx.ref AS nref, nx.name AS nname, nx.props AS nprops
      FROM memory.edges e
      JOIN memory.nodes cur ON cur.node_id = CASE WHEN e.src = ANY (frontier) THEN e.src ELSE e.dst END
      JOIN memory.nodes nx ON nx.node_id = CASE WHEN e.src = cur.node_id THEN e.dst ELSE e.src END
      WHERE ((p_direction IN ('both', 'out') AND e.src = ANY (frontier)) OR (p_direction IN ('both', 'in') AND e.dst = ANY (frontier)))
        AND (cur.node_id = p_node OR cur.kind NOT IN ('tool', 'skill', 'agent'))
        AND (p_rels IS NULL OR e.rel = ANY (p_rels))
        AND CASE WHEN p_at IS NULL THEN e.valid_to IS NULL ELSE e.valid_from <= p_at AND (e.valid_to IS NULL OR e.valid_to > p_at) END
        AND NOT nx.node_id = ANY (seen)
        AND memory.graph_visible(nx)
      ORDER BY nx.node_id, e.valid_from DESC
    LOOP
      EXIT WHEN got >= lim;
      depth := d; edge_id := r.edge_id; src := r.src; rel := r.rel; dst := r.dst; node_id := r.nid; kind := r.nkind; ref := r.nref;
      name := r.nname; props := r.nprops; confidence := r.confidence; source_run_id := r.source_run_id; source_step_id := r.source_step_id;
      valid_from := r.valid_from; valid_to := r.valid_to;
      RETURN NEXT;
      got := got + 1; nxt := nxt || r.nid;
    END LOOP;
    seen := seen || nxt; frontier := nxt;
  END LOOP;
END $$;

-- The shortest path between two nodes (along edges either way), up to p_max hops (6 at most): one row per hop.
-- Breadth-first, each node visited once.
CREATE OR REPLACE FUNCTION memory.path(p_from uuid, p_to uuid, p_max int DEFAULT 6)
RETURNS TABLE (hop int, edge_id uuid, src uuid, rel text, dst uuid, src_name text, dst_name text) LANGUAGE plpgsql STABLE AS $$
DECLARE parent jsonb := '{}'; seen uuid[]; frontier uuid[]; nxt uuid[]; d int := 0; r record; at uuid; chain uuid[] := '{}'; e uuid;
BEGIN
  IF p_from = p_to OR NOT EXISTS (SELECT 1 FROM memory.nodes n WHERE n.node_id = p_from AND memory.graph_visible(n))
     OR NOT EXISTS (SELECT 1 FROM memory.nodes n WHERE n.node_id = p_to AND memory.graph_visible(n)) THEN RETURN; END IF;
  seen := ARRAY[p_from]; frontier := ARRAY[p_from];
  WHILE d < least(coalesce(p_max, 6), 6) AND cardinality(frontier) > 0 AND NOT parent ? p_to::text LOOP
    d := d + 1; nxt := ARRAY[]::uuid[];
    FOR r IN
      SELECT DISTINCT ON (nx.node_id) e2.edge_id AS eid, nx.node_id AS nid
      FROM memory.edges e2
      JOIN memory.nodes cur ON cur.node_id = CASE WHEN e2.src = ANY (frontier) THEN e2.src ELSE e2.dst END
      JOIN memory.nodes nx ON nx.node_id = CASE WHEN e2.src = cur.node_id THEN e2.dst ELSE e2.src END
      WHERE (e2.src = ANY (frontier) OR e2.dst = ANY (frontier)) AND e2.valid_to IS NULL
        AND (cur.node_id = p_from OR cur.kind NOT IN ('tool', 'skill', 'agent'))
        AND NOT nx.node_id = ANY (seen) AND memory.graph_visible(nx)
      ORDER BY nx.node_id, e2.valid_from DESC
    LOOP
      parent := parent || jsonb_build_object(r.nid::text, r.eid); nxt := nxt || r.nid;
    END LOOP;
    seen := seen || nxt; frontier := nxt;
  END LOOP;
  IF NOT parent ? p_to::text THEN RETURN; END IF;
  at := p_to;
  WHILE at <> p_from LOOP
    e := (parent->>at::text)::uuid; chain := e || chain;
    SELECT CASE WHEN x.src = at THEN x.dst ELSE x.src END INTO at FROM memory.edges x WHERE x.edge_id = e;
  END LOOP;
  RETURN QUERY SELECT h.ord::int, x.edge_id, x.src, x.rel, x.dst, a.name, b.name
    FROM unnest(chain) WITH ORDINALITY AS h(eid, ord) JOIN memory.edges x ON x.edge_id = h.eid
    JOIN memory.nodes a ON a.node_id = x.src JOIN memory.nodes b ON b.node_id = x.dst ORDER BY h.ord;
END $$;

-- Where a node came from: the steps that wrote or asserted it, their runs, the runs those were part of, and the
-- conversations, up to p_max hops. For an entity, the facts about it and where each came from.
CREATE OR REPLACE FUNCTION memory.lineage(p_node uuid, p_max int DEFAULT 6)
RETURNS TABLE (depth int, rel text, node_id uuid, kind text, ref text, name text, props jsonb, valid_from timestamptz) LANGUAGE sql STABLE AS $$
  WITH RECURSIVE up(depth, rel, node_id, seen, valid_from) AS (
    SELECT 0, NULL::text, n.node_id, ARRAY[n.node_id], NULL::timestamptz FROM memory.nodes n WHERE n.node_id = p_node AND memory.graph_visible(n)
    UNION ALL
    SELECT u.depth + 1, e.rel, nx.node_id, u.seen || nx.node_id, e.valid_from
    FROM up u
    JOIN memory.edges e ON (e.dst = u.node_id AND e.rel IN ('wrote', 'asserted', 'about', 'made'))
                        OR (e.src = u.node_id AND e.rel IN ('step_of', 'in_thread', 'subrun_of', 'attached_to'))
    JOIN memory.nodes nx ON nx.node_id = CASE WHEN e.dst = u.node_id THEN e.src ELSE e.dst END
    WHERE u.depth < least(coalesce(p_max, 6), 10) AND NOT nx.node_id = ANY (u.seen) AND memory.graph_visible(nx)
  )
  SELECT * FROM (
    SELECT DISTINCT ON (u.node_id) u.depth, u.rel, n.node_id, n.kind, n.ref, n.name, n.props, u.valid_from
    FROM up u JOIN memory.nodes n ON n.node_id = u.node_id
    ORDER BY u.node_id, u.depth
  ) x ORDER BY x.depth, x.valid_from DESC NULLS FIRST
$$;

-- a database that had runs before the graph existed gets them now, once
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM memory.nodes) AND (EXISTS (SELECT 1 FROM agentsql.runs) OR EXISTS (SELECT 1 FROM memory.facts)) THEN
    PERFORM memory.graph_backfill();
  END IF;
END $$;

-- ================================================================ phase 2: entities and context (19 §6–7)

-- A setting for the graph: agentsql.graph_<name> if set (SET or ALTER DATABASE), else the default.
CREATE OR REPLACE FUNCTION memory.graph_opt(p_name text, p_default float8) RETURNS float8 LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('agentsql.graph_' || p_name, true), '')::float8, p_default)
$$;

-- Whether two entities are already linked as one, or were found not to be.
CREATE OR REPLACE FUNCTION memory.entities_settled(p_a uuid, p_b uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM memory.edges e WHERE e.rel = 'same_as' AND e.valid_to IS NULL
                   AND ((e.src = p_a AND e.dst = p_b) OR (e.src = p_b AND e.dst = p_a)))
      OR EXISTS (SELECT 1 FROM memory.entity_checks c WHERE ((c.a = p_a AND c.b = p_b) OR (c.a = p_b AND c.b = p_a)))
$$;

-- Entity resolution (19 §6), when an entity's name is embedded: an entity this close in meaning
-- (agentsql.graph_same_as, default 0.93) is linked same_as, with the similarity as confidence; one in the band
-- below it (from agentsql.graph_ask_from, default 0.85) is queued for a model to decide (memory.entity_checks).
-- Facts are never rewritten: traversal follows same_as.
CREATE OR REPLACE FUNCTION memory.resolve_entity(p_node uuid, p_model text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE v float8[]; t text; r record; n int := 0;
BEGIN
  SELECT e.embedding, e.tenant_id INTO v, t FROM memory.embeddings e WHERE e.kind = 'entity' AND e.ref_id = p_node AND e.model = p_model;
  IF v IS NULL THEN RETURN 0; END IF;
  FOR r IN SELECT x.ref_id, x.similarity FROM memory.nearest(t, 'entity', p_model, v, 5, memory.graph_opt('ask_from', 0.85)) x
           WHERE x.ref_id <> p_node ORDER BY x.similarity DESC LOOP
    CONTINUE WHEN memory.entities_settled(p_node, r.ref_id);
    IF r.similarity >= memory.graph_opt('same_as', 0.93) THEN
      PERFORM memory.gedge(t, p_node, 'same_as', r.ref_id, NULL, NULL,
        jsonb_build_object('method', 'embedding', 'similarity', round(r.similarity::numeric, 4)), round(r.similarity::numeric, 4));
    ELSE
      INSERT INTO memory.entity_checks (tenant_id, a, b, similarity) VALUES (t, p_node, r.ref_id, r.similarity) ON CONFLICT (a, b) DO NOTHING;
    END IF;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- Say yourself that two names are one thing (or, with unalias, that they aren't): a same_as edge with
-- confidence 1, and each name kept among the other's aliases.
CREATE OR REPLACE FUNCTION memory.alias_entity(p_a text, p_b text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); na uuid; nb uuid;
BEGIN
  IF memory.entity_key(p_a) = '' OR memory.entity_key(p_b) = '' OR memory.entity_key(p_a) = memory.entity_key(p_b) THEN
    RAISE EXCEPTION 'give two different names';
  END IF;
  na := memory.gnode(t, 'entity', memory.entity_key(p_a), p_a); nb := memory.gnode(t, 'entity', memory.entity_key(p_b), p_b);
  DELETE FROM memory.entity_checks c WHERE (c.a = na AND c.b = nb) OR (c.a = nb AND c.b = na);
  PERFORM memory.gedge(t, na, 'same_as', nb, NULL, NULL, jsonb_build_object('method', 'manual', 'by', agentsql.principal()), 1);
  UPDATE memory.nodes SET aliases = (SELECT array_agg(DISTINCT x) FROM unnest(aliases || p_b) x) WHERE node_id = na;
  UPDATE memory.nodes SET aliases = (SELECT array_agg(DISTINCT x) FROM unnest(aliases || p_a) x) WHERE node_id = nb;
  RETURN jsonb_build_object('a', na, 'b', nb);
END $$;

CREATE OR REPLACE FUNCTION memory.unalias_entity(p_a text, p_b text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); na uuid := memory.graph_node('entity', p_a); nb uuid := memory.graph_node('entity', p_b); n int;
BEGIN
  IF na IS NULL OR nb IS NULL THEN RETURN 0; END IF;
  UPDATE memory.edges SET valid_to = clock_timestamp()
   WHERE rel = 'same_as' AND valid_to IS NULL AND ((src = na AND dst = nb) OR (src = nb AND dst = na));
  GET DIAGNOSTICS n = ROW_COUNT;
  -- and never linked again by resolution
  DELETE FROM memory.entity_checks c WHERE (c.a = na AND c.b = nb) OR (c.a = nb AND c.b = na);
  INSERT INTO memory.entity_checks (tenant_id, a, b, similarity, status, reason, decided_at)
  VALUES (t, na, nb, 0, 'different', 'unaliased by ' || coalesce(agentsql.principal(), 'na person'), clock_timestamp());
  UPDATE memory.nodes SET aliases = array_remove(aliases, p_b) WHERE node_id = na;
  UPDATE memory.nodes SET aliases = array_remove(aliases, p_a) WHERE node_id = nb;
  RETURN n;
END $$;

-- What a node's facts say, for a model deciding whether two entities are the same (a few lines each).
CREATE OR REPLACE FUNCTION memory.entity_facts(p_node uuid, p_limit int DEFAULT 6) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(x.line), '[]') FROM (
    SELECT o.name AS line FROM memory.edges e JOIN memory.nodes o ON o.node_id = e.src
     WHERE e.dst = p_node AND e.rel = 'about' AND e.valid_to IS NULL
    UNION
    SELECT n.name || ' ' || replace(e.rel, '_', ' ') || ' ' || m.name FROM memory.edges e
      JOIN memory.nodes n ON n.node_id = e.src JOIN memory.nodes m ON m.node_id = e.dst
     WHERE e.dst = p_node AND e.valid_to IS NULL AND e.rel NOT IN ('about', 'same_as') AND n.kind = 'entity'
    LIMIT p_limit) x
$$;

-- The entity checks protocol (executors only): claim one, decide it with a model, apply the answer.
-- The model is the one of the run that last said something about either entity.
CREATE OR REPLACE FUNCTION memory.claim_entity_check(p_worker text, p_lease int DEFAULT 120) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE j memory.entity_checks; a memory.nodes; b memory.nodes; r agentsql.runs; ag agentsql.agents; m agentsql.models; run uuid;
BEGIN
  PERFORM agentsql.require_unasserted('claim_entity_check');
  SELECT * INTO j FROM memory.entity_checks
   WHERE (status = 'pending' OR (status = 'running' AND lease_until < now())) AND attempts < 3
   ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE memory.entity_checks SET status = 'running', worker = p_worker, attempts = attempts + 1,
         lease_until = now() + make_interval(secs => p_lease) WHERE check_id = j.check_id;
  SELECT * INTO a FROM memory.nodes WHERE node_id = j.a; SELECT * INTO b FROM memory.nodes WHERE node_id = j.b;
  SELECT e.source_run_id INTO run FROM memory.edges e
   WHERE (e.src IN (j.a, j.b) OR e.dst IN (j.a, j.b)) AND e.source_run_id IS NOT NULL ORDER BY e.valid_from DESC LIMIT 1;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = run;
  SELECT * INTO ag FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND is_current;
  SELECT * INTO m FROM agentsql.models WHERE tenant_id = r.tenant_id AND name = r.model_name;
  RETURN jsonb_build_object('check_id', j.check_id, 'tenant_id', j.tenant_id, 'similarity', j.similarity, 'run_id', r.run_id,
    'a', jsonb_build_object('name', a.name, 'facts', memory.entity_facts(a.node_id)),
    'b', jsonb_build_object('name', b.name, 'facts', memory.entity_facts(b.node_id)),
    'model', to_jsonb(m), 'agent', jsonb_build_object('name', ag.name, 'version', ag.version));
END $$;

CREATE OR REPLACE FUNCTION memory.apply_entity_check(p_check uuid, p_worker text, p_same boolean, p_reason text, p_cost numeric DEFAULT 0)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE j memory.entity_checks;
BEGIN
  PERFORM agentsql.require_unasserted('apply_entity_check');
  SELECT * INTO j FROM memory.entity_checks WHERE check_id = p_check AND status = 'running' AND worker = p_worker FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_claimed'; END IF;
  UPDATE memory.entity_checks SET status = CASE WHEN p_same THEN 'same' ELSE 'different' END, reason = left(p_reason, 500),
         cost_usd = cost_usd + coalesce(p_cost, 0), decided_at = clock_timestamp(), lease_until = NULL WHERE check_id = p_check;
  IF p_same THEN
    PERFORM memory.gedge(j.tenant_id, j.a, 'same_as', j.b, NULL, NULL,
      jsonb_build_object('method', 'model', 'similarity', round(j.similarity::numeric, 4), 'reason', left(p_reason, 300)), 0.9);
  END IF;
  RETURN CASE WHEN p_same THEN 'same' ELSE 'different' END;
END $$;

CREATE OR REPLACE FUNCTION memory.fail_entity_check(p_check uuid, p_worker text, p_error text, p_cost numeric DEFAULT 0) RETURNS void LANGUAGE sql AS $$
  UPDATE memory.entity_checks SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END, reason = left(p_error, 500),
         cost_usd = cost_usd + coalesce(p_cost, 0), lease_until = NULL
   WHERE check_id = p_check AND worker = p_worker AND status = 'running'
$$;

-- Relations that record what happened, not what is known: memory.context doesn't walk them.
CREATE OR REPLACE FUNCTION memory.structural_rels() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['in_thread', 'subrun_of', 'step_of', 'called', 'delegated_to', 'wrote', 'attached_to', 'asserted', 'about', 'made', 'reused']
$$;

DROP FUNCTION IF EXISTS memory.context(text, float8[], text, text, int, int, int);
-- What is known that bears on a question (19 §5, §7): the facts, best first, as short lines with when they were
-- learned and the run that learned them. Starts from the entities the question names, and with a vector (the
-- question embedded by p_model) from the entities and facts closest in meaning; walks what is known about them
-- (fact relations and same_as, never what merely happened) up to p_hops; ranks by how directly each fact was
-- reached, its confidence and how recent it is. Only facts that hold now, in p_scope when given.
CREATE OR REPLACE FUNCTION memory.context(p_question text, p_vector float8[] DEFAULT NULL, p_model text DEFAULT NULL, p_scope text DEFAULT NULL,
                                          p_k int DEFAULT 5, p_hops int DEFAULT 2, p_budget int DEFAULT 20, p_tenant text DEFAULT NULL)
RETURNS TABLE (line text, score float8, fact_id uuid, entity text, hops int, source_run_id uuid, valid_from timestamptz)
LANGUAGE plpgsql STABLE AS $$
DECLARE t text := coalesce(p_tenant, agentsql.tenant()); q text := ' ' || memory.entity_key(p_question) || ' ';
BEGIN
  -- another tenant's only for executors (a run's tools and its start pass the run's tenant)
  IF t IS DISTINCT FROM agentsql.tenant() THEN PERFORM agentsql.require_unasserted('memory.context in another tenant'); END IF;
  RETURN QUERY
  WITH RECURSIVE named AS (
    -- entities the question names (by name or alias)
    SELECT n.node_id, n.ref FROM memory.nodes n
     WHERE n.tenant_id = t AND n.kind = 'entity' AND length(n.ref) >= 3
       AND (position(' ' || n.ref || ' ' IN q) > 0
            OR EXISTS (SELECT 1 FROM unnest(n.aliases) al WHERE length(memory.entity_key(al)) >= 3 AND position(' ' || memory.entity_key(al) || ' ' IN q) > 0))
  ),
  -- the question's other distinctive words: in one or two entity names ("billing"), not common ones ("team")
  words AS (
    SELECT w.x FROM (SELECT DISTINCT x FROM unnest(string_to_array(trim(q), ' ')) x WHERE length(x) >= 4) w
     WHERE NOT EXISTS (SELECT 1 FROM named nm WHERE position(' ' || w.x || ' ' IN ' ' || nm.ref || ' ') > 0)
       AND (SELECT count(*) FROM memory.nodes n WHERE n.tenant_id = t AND n.kind = 'entity'
             AND position(' ' || w.x || ' ' IN ' ' || n.ref || ' ') > 0) BETWEEN 1 AND 2
  ),
  seeds AS (
    SELECT nm.node_id, 1.0::float8 AS s FROM named nm
    UNION ALL
    -- entities sharing a distinctive word with it, weaker the more of the name is missing
    SELECT n.node_id, 0.5 * w.hit / w.total FROM memory.nodes n
    CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE x IN (SELECT wd.x FROM words wd))::float8 AS hit,
                               count(*)::float8 AS total FROM unnest(string_to_array(n.ref, ' ')) x) w
     WHERE n.tenant_id = t AND n.kind = 'entity' AND w.hit > 0 AND NOT EXISTS (SELECT 1 FROM named nm WHERE nm.node_id = n.node_id)
    UNION ALL
    -- entities close in meaning
    SELECT x.ref_id, x.similarity FROM memory.nearest(t, 'entity', p_model, p_vector, greatest(p_k, 1), 0.5) x
    UNION ALL
    -- facts close in meaning: their subjects
    SELECT e.dst, x.similarity FROM memory.nearest(t, 'fact', p_model, p_vector, greatest(p_k, 1), 0.5) x
      JOIN memory.nodes fn ON fn.tenant_id = t AND fn.kind = 'fact' AND fn.ref = x.ref_id::text
      JOIN memory.edges e ON e.src = fn.node_id AND e.rel = 'about' AND e.valid_to IS NULL
  ),
  walk(node_id, s, hops, seen) AS (
    SELECT sd.node_id, max(sd.s), 0, ARRAY[sd.node_id] FROM seeds sd GROUP BY sd.node_id
    UNION ALL
    SELECT z.nx, w.s * CASE WHEN e.rel = 'same_as' THEN e.confidence::float8 ELSE 0.6 END,
           w.hops + CASE WHEN e.rel = 'same_as' THEN 0 ELSE 1 END, w.seen || z.nx
    FROM walk w
    JOIN memory.edges e ON (e.src = w.node_id OR e.dst = w.node_id) AND e.valid_to IS NULL AND NOT e.rel = ANY (memory.structural_rels())
    CROSS JOIN LATERAL (SELECT CASE WHEN e.src = w.node_id THEN e.dst ELSE e.src END AS nx) z
    JOIN memory.nodes n2 ON n2.node_id = z.nx AND n2.kind = 'entity'
    WHERE (w.hops < least(greatest(coalesce(p_hops, 2), 0), 3) OR e.rel = 'same_as')
      AND NOT z.nx = ANY (w.seen) AND cardinality(w.seen) < 8
  ),
  reached AS (SELECT w.node_id, max(w.s) AS s, min(w.hops) AS h FROM walk w GROUP BY w.node_id),
  known AS (
    SELECT f.*, r.h, n.name AS ename,
           r.s * f.confidence::float8 * (0.8 + 0.2 / (1 + extract(epoch FROM (now() - f.valid_from)) / 2592000.0)) AS sc
    FROM reached r
    JOIN memory.nodes n ON n.node_id = r.node_id
    JOIN memory.edges a ON a.dst = r.node_id AND a.rel = 'about' AND a.valid_to IS NULL
    JOIN memory.nodes fn ON fn.node_id = a.src AND fn.kind = 'fact'
    JOIN memory.facts f ON f.fact_id = fn.ref::uuid AND f.valid_to IS NULL AND (p_scope IS NULL OR f.scope = p_scope)
  )
  SELECT x.line, x.sc, x.fact_id, x.ename, x.h, x.source_run_id, x.valid_from FROM (
    SELECT DISTINCT ON (k.fact_id)
           k.subject || ' — ' || replace(k.predicate, '_', ' ') || ': ' || (k.object #>> '{}') || ' (since ' || to_char(k.valid_from, 'YYYY-MM-DD') || ')' AS line,
           k.sc, k.fact_id, k.ename, k.h, k.source_run_id, k.valid_from
    FROM known k ORDER BY k.fact_id, k.sc DESC
  ) x ORDER BY x.sc DESC, x.valid_from DESC
  LIMIT least(greatest(coalesce(p_budget, 20), 1), 100);
END $$;
