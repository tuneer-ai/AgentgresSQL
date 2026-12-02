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
