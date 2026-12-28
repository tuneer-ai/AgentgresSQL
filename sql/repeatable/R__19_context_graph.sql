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
DROP FUNCTION IF EXISTS memory.gedge(text, uuid, text, uuid, uuid, uuid, jsonb, numeric, timestamptz);   -- before owners
-- p_owner: the person whose edge it is (theirs alone), or NULL for a shared one.
CREATE OR REPLACE FUNCTION memory.gedge(p_tenant text, p_src uuid, p_rel text, p_dst uuid, p_run uuid DEFAULT NULL, p_step uuid DEFAULT NULL,
                                        p_props jsonb DEFAULT '{}', p_confidence numeric DEFAULT 1, p_from timestamptz DEFAULT NULL,
                                        p_owner text DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO memory.edges (tenant_id, src, rel, dst, props, confidence, source_run_id, source_step_id, valid_from, owner)
  SELECT p_tenant, p_src, p_rel, p_dst, coalesce(p_props, '{}'), coalesce(p_confidence, 1), p_run, p_step, coalesce(p_from, clock_timestamp()), p_owner
  WHERE p_src IS NOT NULL AND p_dst IS NOT NULL AND p_src <> p_dst
  ON CONFLICT (tenant_id, src, rel, dst, (coalesce(owner, ''))) WHERE valid_to IS NULL DO NOTHING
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
  PERFORM memory.gedge(f.tenant_id, fn, 'about', subj, f.source_run_id, f.source_step_id, tag, f.confidence, f.valid_from, f.owner);
  IF jsonb_typeof(f.object) = 'string' AND memory.entity_key(obj) <> '' AND length(obj) <= 200 THEN
    -- what extraction noticed about this subject and predicate (phase 3) gives way to what was stated: confirmed when
    -- the same, replaced when not
    IF f.valid_to IS NULL THEN
      UPDATE memory.edges x SET valid_to = clock_timestamp(), props = x.props || jsonb_build_object('settled_by_fact', f.fact_id)
       WHERE x.src = subj AND x.rel = replace(memory.entity_key(f.predicate), ' ', '_') AND x.valid_to IS NULL
         AND x.props->>'method' = 'extraction' AND (x.props->>'scope') IS NOT DISTINCT FROM f.scope
         AND (f.owner IS NULL OR x.owner = f.owner);   -- a shared fact settles everyone's; a personal one, that person's
    END IF;
    PERFORM memory.gedge(f.tenant_id, subj, replace(memory.entity_key(f.predicate), ' ', '_'), memory.gnode(f.tenant_id, 'entity', memory.entity_key(obj), obj),
      f.source_run_id, f.source_step_id, tag, f.confidence, f.valid_from, f.owner);
  END IF;
  src := CASE WHEN f.source_step_id IS NOT NULL THEN memory.gnode_step(f.source_step_id)
              WHEN f.source_run_id IS NOT NULL THEN memory.gnode_run(f.source_run_id) END;
  -- that the step asserted it stays true when the fact is superseded (only what it claimed stops holding)
  PERFORM memory.gedge(f.tenant_id, src, 'asserted', fn, f.source_run_id, f.source_step_id, '{}', 1, f.valid_from, f.owner);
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
  -- and the decisions (phase 3), when their functions are there
  IF to_regprocedure('memory.graph_backfill_decisions()') IS NOT NULL THEN PERFORM memory.graph_backfill_decisions(); END IF;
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
    -- someone's own fact is theirs; a name is seen by those who see something about it (so a name said only in a
    -- private conversation stays there)
    WHEN 'fact' THEN EXISTS (SELECT 1 FROM memory.facts f WHERE f.fact_id = n.ref::uuid AND memory.sees(f.owner, agentsql.principal()))
    WHEN 'entity' THEN EXISTS (SELECT 1 FROM memory.edges e WHERE (e.src = n.node_id OR e.dst = n.node_id) AND memory.sees(e.owner, agentsql.principal()))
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
         (SELECT count(*) FROM memory.edges e WHERE (e.src = n.node_id OR e.dst = n.node_id) AND e.valid_to IS NULL AND memory.sees(e.owner, agentsql.principal())) AS degree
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
DROP FUNCTION IF EXISTS memory.neighbors(uuid, int, text[], text, timestamptz, int);
DROP FUNCTION IF EXISTS memory.view_edges(uuid, timestamptz);
DROP FUNCTION IF EXISTS memory.graph_view(uuid, int, timestamptz, int);
CREATE OR REPLACE FUNCTION memory.neighbors(p_node uuid, p_depth int DEFAULT 1, p_rels text[] DEFAULT NULL, p_direction text DEFAULT 'both',
                                            p_at timestamptz DEFAULT NULL, p_limit int DEFAULT 200, p_except text[] DEFAULT NULL)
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
        AND (p_rels IS NULL OR e.rel = ANY (p_rels)) AND (p_except IS NULL OR NOT e.rel = ANY (p_except)) AND memory.sees(e.owner, agentsql.principal())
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
      WHERE (e2.src = ANY (frontier) OR e2.dst = ANY (frontier)) AND e2.valid_to IS NULL AND memory.sees(e2.owner, agentsql.principal())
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
    JOIN memory.edges e ON (e.dst = u.node_id AND e.rel IN ('wrote', 'asserted', 'about', 'made', 'decided'))
                        OR (e.src = u.node_id AND e.rel IN ('step_of', 'in_thread', 'subrun_of', 'attached_to', 'informed_by'))
    JOIN memory.nodes nx ON nx.node_id = CASE WHEN e.dst = u.node_id THEN e.src ELSE e.dst END
    WHERE u.depth < least(coalesce(p_max, 6), 10) AND NOT nx.node_id = ANY (u.seen) AND memory.graph_visible(nx) AND memory.sees(e.owner, agentsql.principal())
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
-- Whose a name is: NULL when something shared is said about it; the one person who has said anything about it;
-- '*' when only several people have, privately (then it isn't linked to anything: a link would show each of them
-- that the others know the name).
CREATE OR REPLACE FUNCTION memory.entity_owner(p_node uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN bool_or(e.owner IS NULL) THEN NULL WHEN count(DISTINCT e.owner) = 1 THEN min(e.owner) ELSE '*' END
  FROM memory.edges e WHERE (e.src = p_node OR e.dst = p_node) AND e.rel <> 'same_as'
$$;

-- Who a link between two names belongs to: shared when both are; the person whose name it is when one or both are
-- theirs; '*' (no link) when they belong to different people.
-- A person inside the other's group: theirs (they see both names; nobody else learns anything).
CREATE OR REPLACE FUNCTION memory.link_owner(p_a uuid, p_b uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN oa IS NULL THEN ob WHEN ob IS NULL THEN oa WHEN oa = ob THEN oa
              WHEN oa = '*' OR ob = '*' THEN '*'
              WHEN oa = ANY (memory.viewer_groups(t, ob)) THEN ob
              WHEN ob = ANY (memory.viewer_groups(t, oa)) THEN oa
              ELSE '*' END
  FROM (SELECT memory.entity_owner(p_a) AS oa, memory.entity_owner(p_b) AS ob,
               (SELECT n.tenant_id FROM memory.nodes n WHERE n.node_id = p_a) AS t) x
$$;

CREATE OR REPLACE FUNCTION memory.resolve_entity(p_node uuid, p_model text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE v float8[]; t text; r record; n int := 0;
BEGIN
  SELECT e.embedding, e.tenant_id INTO v, t FROM memory.embeddings e WHERE e.kind = 'entity' AND e.ref_id = p_node AND e.model = p_model;
  IF v IS NULL THEN RETURN 0; END IF;
  FOR r IN SELECT x.ref_id, x.similarity FROM memory.nearest(t, 'entity', p_model, v, 5, memory.graph_opt('ask_from', 0.85)) x
           WHERE x.ref_id <> p_node ORDER BY x.similarity DESC LOOP
    CONTINUE WHEN memory.entities_settled(p_node, r.ref_id) OR memory.link_owner(p_node, r.ref_id) IS NOT DISTINCT FROM '*';
    IF r.similarity >= memory.graph_opt('same_as', 0.93) THEN
      PERFORM memory.gedge(t, p_node, 'same_as', r.ref_id, NULL, NULL,
        jsonb_build_object('method', 'embedding', 'similarity', round(r.similarity::numeric, 4)), round(r.similarity::numeric, 4), NULL,
        memory.link_owner(p_node, r.ref_id));
    ELSE
      INSERT INTO memory.entity_checks (tenant_id, a, b, similarity) VALUES (t, p_node, r.ref_id, r.similarity) ON CONFLICT (a, b) DO NOTHING;
    END IF;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- Say yourself that two names are one thing (or, with unalias, that they aren't): a same_as edge with
-- confidence 1, and each name kept among the other's aliases.
DROP FUNCTION IF EXISTS memory.alias_entity(text, text);   -- before p_scope
-- p_scope: also one thing for that memory scope's rules, which takes ALTER on it (R__24).
CREATE OR REPLACE FUNCTION memory.alias_entity(p_a text, p_b text, p_scope text DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); na uuid; nb uuid;
BEGIN
  IF p_scope IS NOT NULL THEN
    PERFORM memory.alias_for_rules(p_scope, p_a, p_b);
    IF memory.entity_key(p_a) = memory.entity_key(p_b) THEN RETURN '{}'; END IF;   -- one node in the graph already
  END IF;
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

DROP FUNCTION IF EXISTS memory.unalias_entity(text, text);   -- before p_scope
CREATE OR REPLACE FUNCTION memory.unalias_entity(p_a text, p_b text, p_scope text DEFAULT NULL) RETURNS int LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); na uuid := memory.graph_node('entity', p_a); nb uuid := memory.graph_node('entity', p_b); n int;
BEGIN
  IF p_scope IS NOT NULL THEN PERFORM memory.unalias_for_rules(p_scope, p_a, p_b); END IF;
  IF na = nb THEN RETURN 0; END IF;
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
  IF p_same AND memory.link_owner(j.a, j.b) IS DISTINCT FROM '*' THEN
    PERFORM memory.gedge(j.tenant_id, j.a, 'same_as', j.b, NULL, NULL,
      jsonb_build_object('method', 'model', 'similarity', round(j.similarity::numeric, 4), 'reason', left(p_reason, 300)), 0.9, NULL,
      memory.link_owner(j.a, j.b));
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
  SELECT ARRAY['in_thread', 'subrun_of', 'step_of', 'called', 'delegated_to', 'wrote', 'attached_to', 'asserted', 'about', 'made', 'reused',
               'decided', 'informed_by', 'mentions']
$$;

DROP FUNCTION IF EXISTS memory.context(text, float8[], text, text, int, int, int);
DROP FUNCTION IF EXISTS memory.context(text, float8[], text, text, int, int, int, text);   -- before owners
-- What is known that bears on a question (19 §5, §7): the facts, best first, as short lines with when they were
-- learned and the run that learned them. Starts from the entities the question names, and with a vector (the
-- question embedded by p_model) from the entities and facts closest in meaning; walks what is known about them
-- (fact relations and same_as, never what merely happened) up to p_hops; ranks by how directly each fact was
-- reached, its confidence and how recent it is. Only facts that hold now, in p_scope when given.
CREATE OR REPLACE FUNCTION memory.context(p_question text, p_vector float8[] DEFAULT NULL, p_model text DEFAULT NULL, p_scope text DEFAULT NULL,
                                          p_k int DEFAULT 5, p_hops int DEFAULT 2, p_budget int DEFAULT 20, p_tenant text DEFAULT NULL,
                                          p_viewer text DEFAULT NULL)
RETURNS TABLE (line text, score float8, fact_id uuid, entity text, hops int, source_run_id uuid, valid_from timestamptz)
LANGUAGE plpgsql STABLE AS $$
-- p_viewer: whose personal memory counts besides what's shared (default the caller; a run's tools and its start
-- pass the person who started it)
DECLARE t text := coalesce(p_tenant, agentsql.tenant()); q text := ' ' || memory.entity_key(p_question) || ' '; v text := memory.viewer(p_viewer);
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
      JOIN memory.edges e ON e.src = fn.node_id AND e.rel = 'about' AND e.valid_to IS NULL AND memory.sees(e.owner, v, t)
  ),
  walk(node_id, s, hops, seen) AS (
    SELECT sd.node_id, max(sd.s), 0, ARRAY[sd.node_id] FROM seeds sd GROUP BY sd.node_id
    UNION ALL
    SELECT z.nx, w.s * CASE WHEN e.rel = 'same_as' THEN e.confidence::float8
                            WHEN e.props->>'method' = 'extraction' THEN 0.6 * e.confidence::float8 ELSE 0.6 END,
           w.hops + CASE WHEN e.rel = 'same_as' THEN 0 ELSE 1 END, w.seen || z.nx
    FROM walk w
    JOIN memory.edges e ON (e.src = w.node_id OR e.dst = w.node_id) AND e.valid_to IS NULL AND NOT e.rel = ANY (memory.structural_rels())
                        AND (e.props->>'method' IS DISTINCT FROM 'extraction' OR p_scope IS NULL OR e.props->>'scope' = p_scope)
                        AND memory.sees(e.owner, v, t)
    CROSS JOIN LATERAL (SELECT CASE WHEN e.src = w.node_id THEN e.dst ELSE e.src END AS nx) z
    JOIN memory.nodes n2 ON n2.node_id = z.nx AND n2.kind = 'entity'
    WHERE (w.hops < least(greatest(coalesce(p_hops, 2), 0), 3) OR e.rel = 'same_as')
      AND NOT z.nx = ANY (w.seen) AND cardinality(w.seen) < 8
  ),
  reached AS (SELECT w.node_id, max(w.s) AS s, min(w.hops) AS h FROM walk w GROUP BY w.node_id),
  known AS (
    SELECT f.*, r.h, n.name AS ename,
           r.s * f.confidence::float8 * (0.8 + 0.2 / (1 + extract(epoch FROM (now() - f.valid_from)) / 2592000.0))
             * CASE WHEN f.owner IS NULL THEN 1 WHEN f.owner = v THEN 1.06 ELSE 1.03 END AS sc   -- the more specific first, for this person
    FROM reached r
    JOIN memory.nodes n ON n.node_id = r.node_id
    JOIN memory.edges a ON a.dst = r.node_id AND a.rel = 'about' AND a.valid_to IS NULL AND memory.sees(a.owner, v, t)
    JOIN memory.nodes fn ON fn.node_id = a.src AND fn.kind = 'fact'
    JOIN memory.facts f ON f.fact_id = fn.ref::uuid AND f.valid_to IS NULL AND (p_scope IS NULL OR f.scope = p_scope) AND memory.sees(f.owner, v, t)
  ),
  -- what background extraction noticed between reached entities (phase 3): weaker than what was stated, and said so
  noticed AS (
    SELECT e.edge_id, a.name || ' — ' || replace(e.rel, '_', ' ') || ': ' || b.name
             || ' (noticed in your work ' || to_char(e.valid_from, 'YYYY-MM-DD') || ', unconfirmed)' AS line,
           r.s * e.confidence::float8 * (0.8 + 0.2 / (1 + extract(epoch FROM (now() - e.valid_from)) / 2592000.0)) AS sc,
           CASE WHEN e.src = r.node_id THEN a.name ELSE b.name END AS ename, r.h, e.source_run_id, e.valid_from
    FROM reached r
    JOIN memory.edges e ON (e.src = r.node_id OR e.dst = r.node_id) AND e.valid_to IS NULL AND e.props->>'method' = 'extraction'
                        AND e.rel <> 'mentions' AND (p_scope IS NULL OR e.props->>'scope' = p_scope) AND memory.sees(e.owner, v, t)
    JOIN memory.nodes a ON a.node_id = e.src AND a.kind = 'entity' AND NOT memory.is_file_name(a.name)
    JOIN memory.nodes b ON b.node_id = e.dst AND b.kind = 'entity' AND NOT memory.is_file_name(b.name)
  )
  SELECT x.line || coalesce(' [may be out of date: ' || o.because || ']', ''), x.sc, x.fact_id, x.ename, x.h, x.source_run_id, x.valid_from FROM (
    -- one line per statement: the shared one when someone also has it as their own
    SELECT DISTINCT ON (memory.entity_key(k.subject), memory.entity_key(k.predicate), k.object)
           k.subject || ' — ' || replace(k.predicate, '_', ' ') || ': ' || (k.object #>> '{}') || ' (since ' || to_char(k.valid_from, 'YYYY-MM-DD')
             || CASE WHEN k.owner IS NULL THEN '' WHEN k.owner = v THEN ', yours' ELSE ', ' || k.owner || '''s' END || ')' AS line,
           k.sc, k.fact_id, k.ename, k.h, k.source_run_id, k.valid_from
    FROM known k ORDER BY memory.entity_key(k.subject), memory.entity_key(k.predicate), k.object, k.owner IS NULL DESC, k.owner = v, k.sc DESC
  ) x
  LEFT JOIN memory.outdated_for(t, p_scope, v) o ON o.kind = 'fact' AND o.ref = x.fact_id::text
  UNION ALL
  SELECT y.line, y.sc, NULL::uuid, y.ename, y.h, y.source_run_id, y.valid_from FROM (
    SELECT DISTINCT ON (n.edge_id) n.* FROM noticed n ORDER BY n.edge_id, n.sc DESC
  ) y
  ORDER BY 2 DESC, 7 DESC
  LIMIT least(greatest(coalesce(p_budget, 20), 1), 100);
END $$;

-- ================================================================ phase 3: decisions and extraction (19 §8–9)

-- What informed a decision: the run's goal, and the step results the model had in view when it was made (those after
-- the last compaction, before the step, the most recent 8; steps of the same turn hadn't happened yet).
CREATE OR REPLACE FUNCTION memory.graph_informed_by(p_decision uuid, s agentsql.steps) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; p record;
BEGIN
  SELECT * INTO r FROM agentsql.runs WHERE run_id = s.run_id;
  PERFORM memory.gedge(s.tenant_id, p_decision, 'informed_by', memory.gnode_run(s.run_id), s.run_id, s.step_id, '{"as": "goal"}');
  FOR p IN SELECT x.step_id, x.seq FROM agentsql.steps x
            WHERE x.run_id = s.run_id AND x.seq < s.seq AND x.seq > coalesce(r.summary_upto_seq, 0)
              AND x.kind IN ('tool', 'subagent', 'message') AND x.status IN ('committed', 'failed')
            ORDER BY x.seq DESC, x.group_seq LIMIT 8 LOOP
    PERFORM memory.gedge(s.tenant_id, p_decision, 'informed_by', memory.gnode_step(p.step_id), s.run_id, s.step_id, jsonb_build_object('seq', p.seq));
  END LOOP;
END $$;

-- The decisions a step records: a policy's outcome on it (deny, approval needed, warning); what the agent chose to do
-- (an action that changes something, a delegation, its answer, a change of plan); the person's answer to its question.
-- Safe to call again: nodes and edges that exist are kept.
CREATE OR REPLACE FUNCTION memory.graph_decide(p_step uuid) RETURNS int LANGUAGE plpgsql AS $$
DECLARE s agentsql.steps; sn uuid; d uuid; pr jsonb; n int := 0; fx text; agent text; asker text; tgt text; label text;
BEGIN
  SELECT * INTO s FROM agentsql.steps WHERE step_id = p_step;
  IF s.step_id IS NULL OR s.status = 'proposed' THEN RETURN 0; END IF;
  SELECT agent_name, invoker INTO agent, asker FROM agentsql.runs WHERE run_id = s.run_id;
  -- a policy's outcome
  FOR pr IN SELECT x FROM jsonb_array_elements(coalesce(s.policy_result, '[]')) x WHERE x->>'outcome' IN ('deny', 'require_approval', 'warn') LOOP
    sn := coalesce(sn, memory.gnode_step(s.step_id));
    d := memory.gnode(s.tenant_id, 'decision', s.step_id || ':policy:' || coalesce(pr->>'policy', '?'),
      format('%s %s %s', coalesce(pr->>'policy', 'a policy'),
             CASE pr->>'outcome' WHEN 'deny' THEN 'stopped' WHEN 'require_approval' THEN 'asked for approval of' ELSE 'warned about' END,
             coalesce(s.tool_name, s.kind)),
      jsonb_build_object('what', 'policy', 'by', 'policy:' || coalesce(pr->>'policy', '?'), 'outcome', pr->>'outcome',
                         'message', left(pr->>'message', 500), 'tool', s.tool_name, 'run_id', s.run_id));
    PERFORM memory.gedge(s.tenant_id, sn, 'decided', d, s.run_id, s.step_id, '{}', 1, s.created_at);
    n := n + 1;
  END LOOP;
  IF s.status NOT IN ('committed', 'failed') THEN RETURN n; END IF;
  IF s.kind = 'tool' THEN
    SELECT t.side_effect INTO fx FROM agentsql.tools t WHERE t.tenant_id = s.tenant_id AND t.name = s.tool_name
     ORDER BY (t.version = s.tool_version) DESC, t.is_current DESC LIMIT 1;
  END IF;
  -- the person's answer to the agent's question
  IF s.tool_name = 'ask_user' AND s.status = 'committed' THEN
    sn := coalesce(sn, memory.gnode_step(s.step_id));
    d := memory.gnode(s.tenant_id, 'decision', s.step_id || ':answer', 'the person answered: ' || left(coalesce(s.result->>'answer', ''), 120),
      jsonb_build_object('what', 'answer', 'by', asker, 'question', left(s.args->>'question', 500), 'answer', left(s.result->>'answer', 1000), 'run_id', s.run_id));
    PERFORM memory.gedge(s.tenant_id, sn, 'decided', d, s.run_id, s.step_id, '{}', 1, coalesce(s.ended_at, s.created_at));
    RETURN n + 1;
  END IF;
  -- what the agent chose to do
  IF s.kind IN ('subagent', 'output') OR s.tool_name = 'update_plan' OR fx = 'write'
     OR s.tool_name IN ('build_tool', 'write_skill', 'create_agent', 'define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector', 'define_app') THEN
    sn := coalesce(sn, memory.gnode_step(s.step_id));
    -- what it acted on: the file it saved (where it was saved), or what it was asked to save
    tgt := coalesce(
      CASE WHEN jsonb_typeof(s.result) = 'array' THEN s.result->0->>'path' END,
      s.result->>'saved',
      (SELECT string_agg(x->>'path', ', ') FROM (SELECT x FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.result->'files_saved') = 'array'
                                                     THEN s.result->'files_saved' END) x LIMIT 3) y),
      s.args->>'path', s.args->>'save_as');
    label := CASE WHEN s.kind = 'output' THEN 'gave its answer' WHEN s.kind = 'subagent' THEN 'delegated to ' || s.tool_name
             WHEN s.tool_name = 'update_plan' THEN 'changed its plan'
             WHEN s.tool_name = 'write_file' AND tgt IS NOT NULL THEN 'wrote ' || tgt
             WHEN s.tool_name = 'edit_file' AND tgt IS NOT NULL THEN 'edited ' || tgt
             WHEN s.tool_name = 'run_python' THEN 'ran Python' || coalesce(', saving ' || tgt, '')
             WHEN s.tool_name = 'remember' THEN 'remembered ' || coalesce(s.args->>'subject', '') || coalesce(' — ' || (s.args->>'predicate'), '')
             ELSE 'called ' || s.tool_name || coalesce(' (' || tgt || ')', '') END
             || CASE WHEN s.status = 'failed' THEN ' (failed)' ELSE '' END;
    d := memory.gnode(s.tenant_id, 'decision', s.step_id || ':act', label,
      jsonb_build_object('what', CASE WHEN s.kind = 'output' THEN 'answer_given' WHEN s.tool_name = 'update_plan' THEN 'plan' ELSE 'act' END,
                         'by', 'agent:' || agent, 'tool', s.tool_name, 'args', left(s.args::text, 1000), 'thought', left(s.thought, 1000),
                         'failed', s.status = 'failed', 'run_id', s.run_id, 'target', tgt));
    UPDATE memory.nodes SET name = left(label, 300), props = props || jsonb_build_object('target', tgt)   -- named before it said (v1)
     WHERE node_id = d AND (name IS DISTINCT FROM left(label, 300) OR NOT props ? 'target');
    PERFORM memory.gedge(s.tenant_id, sn, 'decided', d, s.run_id, s.step_id, '{}', 1, s.created_at);
    PERFORM memory.graph_informed_by(d, s);
    n := n + 1;
  END IF;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION memory.graph_on_step_decide() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NULL; END IF;
  BEGIN
    PERFORM memory.graph_decide(NEW.step_id);
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'context graph: decisions of step %: %', NEW.step_id, SQLERRM;
  END;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS graph_step_decide ON agentsql.steps;
CREATE TRIGGER graph_step_decide AFTER INSERT OR UPDATE OF status ON agentsql.steps
  FOR EACH ROW WHEN (NEW.status <> 'proposed') EXECUTE FUNCTION memory.graph_on_step_decide();

-- A person's approval or refusal: a decision on the step, informed by the policy that asked for it.
CREATE OR REPLACE FUNCTION memory.graph_approval(a agentsql.approvals) RETURNS void LANGUAGE plpgsql AS $$
DECLARE sn uuid; d uuid; pol uuid; tl text;
BEGIN
  IF a.status NOT IN ('approved', 'denied') THEN RETURN; END IF;
  SELECT tool_name INTO tl FROM agentsql.steps WHERE step_id = a.step_id;
  sn := memory.gnode_step(a.step_id);
  d := memory.gnode(a.tenant_id, 'decision', a.approval_id || ':approval',
    format('%s %s %s', coalesce(a.decided_by, 'someone'), a.status, coalesce(tl, 'the step')) || coalesce(': ' || left(a.decision_reason, 120), ''),
    jsonb_build_object('what', 'approval', 'by', a.decided_by, 'outcome', a.status, 'policy', a.policy_name, 'reason', left(a.decision_reason, 1000),
                       'run_id', a.run_id));
  PERFORM memory.gedge(a.tenant_id, sn, 'decided', d, a.run_id, a.step_id, '{}', 1, coalesce(a.decided_at, a.created_at));
  SELECT node_id INTO pol FROM memory.nodes WHERE tenant_id = a.tenant_id AND kind = 'decision' AND ref = a.step_id || ':policy:' || a.policy_name;
  PERFORM memory.gedge(a.tenant_id, d, 'informed_by', pol, a.run_id, a.step_id, '{"as": "request"}');
END $$;

CREATE OR REPLACE FUNCTION memory.graph_on_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    PERFORM memory.graph_approval(NEW);
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'context graph: approval %: %', NEW.approval_id, SQLERRM;
  END;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS graph_approval ON agentsql.approvals;
CREATE TRIGGER graph_approval AFTER UPDATE OF status ON agentsql.approvals
  FOR EACH ROW WHEN (NEW.status IN ('approved', 'denied') AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION memory.graph_on_approval();

-- Decisions recorded before phase 3. Safe to run again.
CREATE OR REPLACE FUNCTION memory.graph_backfill_decisions() RETURNS int LANGUAGE plpgsql AS $$
DECLARE r record; ap agentsql.approvals; n int := 0;
BEGIN
  IF NOT agentsql.trusted() THEN PERFORM agentsql.require_admin('backfill the context graph'); END IF;
  FOR r IN SELECT step_id FROM agentsql.steps WHERE status <> 'proposed' ORDER BY run_id, seq LOOP n := n + memory.graph_decide(r.step_id); END LOOP;
  FOR ap IN SELECT * FROM agentsql.approvals WHERE status IN ('approved', 'denied') LOOP PERFORM memory.graph_approval(ap); END LOOP;
  RETURN n;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM memory.nodes WHERE kind = 'decision') AND EXISTS (SELECT 1 FROM memory.nodes) THEN
    PERFORM memory.graph_backfill_decisions();
  END IF;
END $$;

-- Why something was done (19 §8): for a decision, a step, a file or fact a step made, or a run, the decisions behind
-- it, who made each, and what informed each (the goal, the results in view), oldest decision first.
-- A proof as indented lines, for reading: at most 200.
CREATE OR REPLACE FUNCTION memory.proof_text(p_tree jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE stack jsonb := jsonb_build_array(jsonb_build_array(p_tree->>'root', 0)); top jsonb; n jsonb; f jsonb; pad text; seen text[] := '{}'; out text[] := '{}';
BEGIN
  IF p_tree IS NULL THEN RETURN NULL; END IF;
  WHILE jsonb_array_length(stack) > 0 AND cardinality(out) < 200 LOOP
    top := stack->-1; stack := stack - (jsonb_array_length(stack) - 1); pad := repeat('  ', (top->>1)::int); n := p_tree->'nodes'->(top->>0); f := n->'fact';
    CONTINUE WHEN n IS NULL;
    IF top->>0 = ANY (seen) AND n ? 'premises' THEN out := out || (pad || (n->>'claim') || '  (shown above)'); CONTINUE; END IF;
    seen := seen || (top->>0);
    out := out || (pad || (n->>'claim') || CASE
      WHEN n ? 'redacted' THEN ''
      WHEN f IS NOT NULL THEN format('  %s fact%s%s%s', n->>'trust', coalesce(' from ' || (f->>'from'), ''), coalesce(', run ' || left(f->>'run_id', 8), ''), coalesce(', ' || replace(left(f->>'at', 16), 'T', ' '), ''))
      WHEN n ? 'rule' THEN format('  %s, by rule %s', n->>'trust', n->>'rule')
      WHEN n ? 'premises' THEN '  two values where there can be one'
      ELSE '  ' || (n->>'trust') END);
    IF n ? 'absent' THEN out := out || (pad || '  ' || (SELECT string_agg('nothing says ' || a, '; ') FROM jsonb_array_elements_text(n->'absent') a)); END IF;
    stack := stack || coalesce((SELECT jsonb_agg(jsonb_build_array(c, (top->>1)::int + 1) ORDER BY k DESC) FROM jsonb_array_elements_text(n->'premises') WITH ORDINALITY x(c, k)), '[]');
  END LOOP;
  RETURN array_to_string(out, E'\n');
END $$;

DROP FUNCTION IF EXISTS memory.why(uuid, int);
-- proof: what a policy proved, or couldn't, about the step (R__25)
CREATE OR REPLACE FUNCTION memory.why(p_node uuid, p_limit int DEFAULT 20)
RETURNS TABLE (decision_id uuid, decision text, what text, decided_by text, made_at timestamptz, step_id uuid,
               informed_by text, informed_kind text, seq int, detail text, proof text) LANGUAGE sql STABLE AS $$
  WITH start AS (SELECT n.* FROM memory.nodes n WHERE n.node_id = p_node AND memory.graph_visible(n)),
  -- the steps behind the node
  steps AS (
    SELECT s.node_id FROM start s WHERE s.kind = 'step'
    UNION SELECT e.src FROM start s JOIN memory.edges e ON e.dst = s.node_id AND e.rel IN ('wrote', 'asserted') WHERE s.kind IN ('file', 'fact')
    UNION SELECT e.src FROM start s JOIN memory.edges e ON e.dst = s.node_id AND e.rel = 'step_of' WHERE s.kind = 'run'
  ),
  decs AS (
    SELECT s.node_id AS d FROM start s WHERE s.kind = 'decision'
    UNION SELECT e.dst FROM steps st JOIN memory.edges e ON e.src = st.node_id AND e.rel = 'decided'
  ),
  dd AS (
    SELECT n.*, (SELECT e.src FROM memory.edges e WHERE e.dst = n.node_id AND e.rel = 'decided' LIMIT 1) AS by_step,
           (SELECT min(e.valid_from) FROM memory.edges e WHERE e.dst = n.node_id AND e.rel = 'decided') AS at
    FROM decs JOIN memory.nodes n ON n.node_id = decs.d AND memory.graph_visible(n)
    ORDER BY at LIMIT least(coalesce(p_limit, 20), 100)
  )
  SELECT dd.node_id, dd.name, dd.props->>'what', dd.props->>'by', dd.at, (sn.ref)::uuid,
         i.name, i.kind, (ie.props->>'seq')::int,
         CASE i.kind
           WHEN 'run' THEN 'the goal: ' || left(coalesce((SELECT CASE WHEN jsonb_typeof(r.input) = 'string' THEN r.input #>> '{}' ELSE r.input::text END
                                                       FROM agentsql.runs r WHERE r.run_id = i.ref::uuid), ''), 300)
           WHEN 'step' THEN (SELECT left(coalesce(CASE WHEN s.kind = 'message' THEN s.thought END, s.result::text, s.error::text, ''), 300)
                              FROM agentsql.steps s WHERE s.step_id = i.ref::uuid)
           WHEN 'decision' THEN i.props->>'message' END,
         (SELECT string_agg(coalesce(memory.proof_text(p.tree), p.missing), E'\n' ORDER BY p.at) FROM memory.proofs p
           WHERE p.step_id::text = sn.ref AND p.used_for = 'policy' AND memory.sees(p.owner, agentsql.principal()))
  FROM dd
  LEFT JOIN memory.nodes sn ON sn.node_id = dd.by_step
  LEFT JOIN memory.edges ie ON ie.src = dd.node_id AND ie.rel = 'informed_by'
  LEFT JOIN memory.nodes i ON i.node_id = ie.dst AND memory.graph_visible(i)
  ORDER BY dd.at, dd.node_id, i.kind = 'run' DESC, (ie.props->>'seq')::int DESC NULLS LAST
$$;

-- ---------------------------------------------------------------- background extraction

-- After a run of an agent with option graph_extraction succeeds (and its memory isn't off), queue it.
CREATE OR REPLACE FUNCTION memory.graph_on_run_done() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ag agentsql.agents;
BEGIN
  BEGIN
    SELECT * INTO ag FROM agentsql.agents WHERE tenant_id = NEW.tenant_id AND name = NEW.agent_name AND is_current;
    IF coalesce((ag.options->>'graph_extraction')::boolean, false) AND NEW.memory_mode <> 'off' THEN
      INSERT INTO memory.graph_extractions (tenant_id, run_id, scope) VALUES (NEW.tenant_id, NEW.run_id, ag.memory_scope)
      ON CONFLICT (run_id) DO NOTHING;
    END IF;
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'context graph: extraction for run %: %', NEW.run_id, SQLERRM;
  END;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS graph_run_done ON agentsql.runs;
CREATE TRIGGER graph_run_done AFTER UPDATE OF status ON agentsql.runs
  FOR EACH ROW WHEN (NEW.status = 'succeeded' AND OLD.status IS DISTINCT FROM 'succeeded') EXECUTE FUNCTION memory.graph_on_run_done();

-- Tools whose results restate memory or the agent's own bookkeeping: not material for extraction.
CREATE OR REPLACE FUNCTION memory.graph_unread_tools() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['update_plan', 'load_skill', 'read_skill_file', 'search_tools', 'search_feed', 'recall', 'remember', 'explore_context',
               'search_chats', 'read_chat', 'list_files', 'prove', 'propose_rule']
$$;

-- Claim a job: what the run saw and made, as labeled passages (goal, S<seq> for steps, F<n> for files, answer), at most
-- ~30k characters, and the model to read it (the scope's extractor_model, else the run's). Executors only.
CREATE OR REPLACE FUNCTION memory.claim_graph_extraction(p_worker text, p_lease int DEFAULT 180) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE j memory.graph_extractions; r agentsql.runs; ag agentsql.agents; m agentsql.models; s record; f record;
  parts text[] := '{}'; src jsonb := '{}'; used int := 0; budget int := 30000; piece text; k int := 0; mname text;
BEGIN
  PERFORM agentsql.require_unasserted('claim_graph_extraction');
  SELECT * INTO j FROM memory.graph_extractions
   WHERE (status = 'pending' OR (status = 'running' AND lease_until < now())) AND attempts < 3
   ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = j.run_id;
  SELECT * INTO ag FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND is_current;
  mname := coalesce(CASE WHEN j.scope IS NOT NULL THEN memory.scope_text(j.scope, 'extractor_model', j.tenant_id) END, r.model_name);
  SELECT * INTO m FROM agentsql.models WHERE tenant_id = r.tenant_id AND name = mname;
  -- the goal
  piece := left(CASE WHEN jsonb_typeof(r.input) = 'string' THEN r.input #>> '{}' ELSE r.input::text END, 3000);
  parts := parts || ('[goal] ' || piece); used := length(piece); src := src || jsonb_build_object('goal', memory.gnode_run(r.run_id));
  -- what its steps saw and said
  FOR s IN SELECT * FROM agentsql.steps x WHERE x.run_id = r.run_id AND x.status = 'committed'
             AND (x.kind IN ('subagent', 'output', 'message') OR (x.kind = 'tool' AND NOT x.tool_name = ANY (memory.graph_unread_tools())))
           ORDER BY x.seq, x.group_seq LOOP
    EXIT WHEN used >= budget;
    piece := CASE
      WHEN s.kind = 'output' THEN '[answer] ' || left(coalesce(s.args->>'answer', s.args::text, s.result::text), 4000)
      WHEN s.kind = 'message' THEN format('[S%s] the person wrote: %s', s.seq, left(coalesce(s.thought, s.args::text), 2000))
      WHEN s.tool_name = 'ask_user' THEN format('[S%s] asked: %s; the person answered: %s', s.seq, left(s.args->>'question', 500), left(s.result->>'answer', 1500))
      ELSE format('[S%s] %s(%s) returned: %s', s.seq, s.tool_name, left(coalesce(s.args::text, ''), 300), left(coalesce(s.result::text, ''), 3000)) END;
    parts := parts || piece; used := used + length(piece);
    src := src || jsonb_build_object(CASE WHEN s.kind = 'output' THEN 'answer' ELSE 'S' || s.seq END, memory.gnode_step(s.step_id));
  END LOOP;
  -- the text files it wrote
  IF to_regclass('workspace.files') IS NOT NULL THEN
    FOR f IN EXECUTE 'SELECT w.root_run_id, w.path, w.step_id, w.content FROM workspace.files w JOIN agentsql.steps x ON x.step_id = w.step_id
                       WHERE x.run_id = $1 AND w.encoding = ''utf8'' AND w.content IS NOT NULL AND w.content <> '''' ORDER BY w.path' USING r.run_id LOOP
      EXIT WHEN used >= budget;
      k := k + 1;
      piece := format('[F%s] the file %s:%s%s', k, f.path, E'\n', left(f.content, 5000));
      parts := parts || piece; used := used + length(piece);
      src := src || jsonb_build_object('F' || k, memory.graph_file(r.tenant_id, f.root_run_id, f.path, f.step_id));
    END LOOP;
  END IF;
  UPDATE memory.graph_extractions SET status = 'running', worker = p_worker, attempts = attempts + 1, sources = src,
         lease_until = now() + make_interval(secs => p_lease) WHERE extraction_id = j.extraction_id;
  RETURN jsonb_build_object('extraction_id', j.extraction_id, 'tenant_id', j.tenant_id, 'run_id', r.run_id, 'scope', j.scope,
    'predicates', memory.vocabulary(j.tenant_id, j.scope), 'material', array_to_string(parts, E'\n\n'), 'labels', (SELECT jsonb_agg(k2) FROM jsonb_object_keys(src) k2),
    'model', to_jsonb(m), 'agent', jsonb_build_object('name', ag.name, 'version', ag.version));
END $$;

-- Apply what the model proposed: {entities: [{name, type, sources: [label]}], relations: [{subject, relation, object,
-- source, confidence}]}. Entities get mentions edges from the passages that named them; relations become edges
-- between entities, at most 0.9 confident (default 0.7), marked method extraction with the scope and the source.
-- Names with personal data or secrets, made-up labels and the graph's own relations are skipped.
-- A name that is a file in one conversation's workspace (outputs/docs/document-2.md, report.pdf), not a thing in the
-- organization. Extraction read "[F1] the file outputs/…" and kept the path as an entity; a later conversation was then
-- told "diagram — part of: outputs/docs/document-2-2.md" and went looking for a file it never had.
CREATE OR REPLACE FUNCTION memory.is_file_name(p text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(btrim(p) ~* '^(uploads|outputs|work|results|reports|notes|data|docs)/'
      OR btrim(p) ~* '^[^ ]+\.(md|txt|csv|tsv|json|xlsx?|docx?|pptx?|pdf|html?|png|jpe?g|gif|svg|ipynb)$', false)
$$;

CREATE OR REPLACE FUNCTION memory.apply_graph_extraction(p_id uuid, p_worker text, p jsonb, p_cost numeric DEFAULT 0) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE j memory.graph_extractions; e jsonb; x jsonb; nm text; ent uuid; a uuid; b uuid; lbl text; srcn uuid; v_rel text; conf numeric; who text;
  stp uuid; ents int := 0; rels int := 0; skipped int := 0; mentions int := 0; tag jsonb; nfacts int := 0; rn agentsql.runs;
  subj text; pred text; val text; ag agentsql.agents;
  reserved text[] := memory.structural_rels() || ARRAY['same_as'];
BEGIN
  PERFORM agentsql.require_unasserted('apply_graph_extraction');
  SELECT * INTO j FROM memory.graph_extractions WHERE extraction_id = p_id AND status = 'running' AND worker = p_worker FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  tag := jsonb_build_object('method', 'extraction', 'extraction_id', j.extraction_id, 'scope', j.scope);
  -- what was noticed in someone's work is theirs: it came from their conversation, which only they see
  SELECT r.invoker INTO who FROM agentsql.runs r WHERE r.run_id = j.run_id;
  FOR e IN SELECT * FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p->'entities') = 'array' THEN p->'entities' ELSE '[]' END) LIMIT 40 LOOP
    nm := btrim(CASE WHEN jsonb_typeof(e) = 'string' THEN e #>> '{}' ELSE e->>'name' END);
    IF nm IS NULL OR length(nm) < 2 OR length(nm) > 120 OR memory.entity_key(nm) = '' OR memory.is_file_name(nm) OR agentsql.contains_pii(nm) OR agentsql.contains_secret(nm) THEN
      skipped := skipped + 1; CONTINUE;
    END IF;
    ent := memory.gnode(j.tenant_id, 'entity', memory.entity_key(nm), nm);
    ents := ents + 1;
    IF jsonb_typeof(e->'type') = 'string' THEN
      UPDATE memory.nodes SET props = props || jsonb_build_object('type', left(e->>'type', 40)) WHERE node_id = ent AND NOT props ? 'type';
    END IF;
    FOR lbl IN SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(e->'sources') = 'array' THEN e->'sources' ELSE '[]' END) LOOP
      srcn := (j.sources->>lbl)::uuid;
      IF srcn IS NULL THEN CONTINUE; END IF;
      stp := CASE WHEN lbl LIKE 'S%' OR lbl = 'answer' THEN (SELECT n.ref::uuid FROM memory.nodes n WHERE n.node_id = srcn AND n.kind = 'step') END;
      PERFORM memory.gedge(j.tenant_id, srcn, 'mentions', ent, j.run_id, stp, tag || jsonb_build_object('source', lbl), 0.7, NULL, who);
    END LOOP;
  END LOOP;
  FOR x IN SELECT * FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p->'relations') = 'array' THEN p->'relations' ELSE '[]' END) LIMIT 60 LOOP
    v_rel := left(replace(memory.entity_key(coalesce(x->>'relation', '')), ' ', '_'), 40);
    IF v_rel = '' OR v_rel = ANY (reserved) OR coalesce(length(x->>'subject'), 0) NOT BETWEEN 2 AND 120 OR coalesce(length(x->>'object'), 0) NOT BETWEEN 2 AND 120
       OR memory.entity_key(x->>'subject') IN ('', memory.entity_key(x->>'object'))
       OR memory.is_file_name(x->>'subject') OR memory.is_file_name(x->>'object')
       OR agentsql.contains_pii(x::text) OR agentsql.contains_secret(x::text) THEN
      skipped := skipped + 1; CONTINUE;
    END IF;
    -- a relation the scope declares is a fact, on the agent's word only; anything else is a noticed edge
    IF j.scope IS NOT NULL AND who IS NOT NULL AND (memory.find_predicate(j.tenant_id, j.scope, x->>'relation')).name IS NOT NULL THEN
      lbl := x->>'source';
      BEGIN
        PERFORM memory.upsert_fact(j.scope, btrim(x->>'subject'), x->>'relation', to_jsonb(btrim(x->>'object')),
          least(greatest(coalesce(CASE WHEN jsonb_typeof(x->'confidence') = 'number' THEN (x->>'confidence')::numeric END, 0.7), 0.3), 0.9), 'model', j.run_id,
          CASE WHEN lbl ~ '^S\d+$' THEN (SELECT st.step_id FROM agentsql.steps st WHERE st.run_id = j.run_id AND st.seq = substr(lbl, 2)::int AND st.status = 'committed' LIMIT 1) END, j.tenant_id, who);
        nfacts := nfacts + 1;
      EXCEPTION WHEN OTHERS THEN skipped := skipped + 1;
      END;
      CONTINUE;
    END IF;
    a := memory.gnode(j.tenant_id, 'entity', memory.entity_key(x->>'subject'), btrim(x->>'subject'));
    b := memory.gnode(j.tenant_id, 'entity', memory.entity_key(x->>'object'), btrim(x->>'object'));
    conf := least(greatest(coalesce(CASE WHEN jsonb_typeof(x->'confidence') = 'number' THEN (x->>'confidence')::numeric END, 0.7), 0.3), 0.9);
    lbl := x->>'source'; srcn := CASE WHEN lbl IS NOT NULL THEN (j.sources->>lbl)::uuid END;
    stp := CASE WHEN srcn IS NOT NULL AND (lbl LIKE 'S%' OR lbl = 'answer') THEN (SELECT n.ref::uuid FROM memory.nodes n WHERE n.node_id = srcn AND n.kind = 'step') END;
    -- a fact already states this subject and relation (in this scope): what was stated wins
    IF EXISTS (SELECT 1 FROM memory.edges y WHERE y.src = a AND y.rel = v_rel AND y.valid_to IS NULL AND y.props ? 'fact_id'
                 AND EXISTS (SELECT 1 FROM memory.facts f WHERE f.fact_id = (y.props->>'fact_id')::uuid AND f.scope IS NOT DISTINCT FROM j.scope
                                AND memory.sees(f.owner, who))) THEN
      skipped := skipped + 1; CONTINUE;
    END IF;
    PERFORM memory.gedge(j.tenant_id, a, v_rel, b, j.run_id, stp, tag || jsonb_build_object('source', lbl), conf, NULL, who);
    rels := rels + 1;
    IF srcn IS NOT NULL THEN
      PERFORM memory.gedge(j.tenant_id, srcn, 'mentions', a, j.run_id, stp, tag || jsonb_build_object('source', lbl), 0.7, NULL, who);
      PERFORM memory.gedge(j.tenant_id, srcn, 'mentions', b, j.run_id, stp, tag || jsonb_build_object('source', lbl), 0.7, NULL, who);
    END IF;
  END LOOP;
  -- Facts the person stated in this message (mid-conversation memory): what they said about themselves (subject "me") or
  -- about their work, saved as their own facts, as if the agent had called remember or remember_about_user. Only from
  -- the person's own words (the message, or their answer to ask_user), never from what tools returned or the agent
  -- wrote; not a fact the run already saved, nor one the person asked to forget in it. Agent option fact_extraction
  -- false turns this off.
  SELECT * INTO rn FROM agentsql.runs WHERE run_id = j.run_id;
  SELECT * INTO ag FROM agentsql.agents WHERE tenant_id = rn.tenant_id AND name = rn.agent_name AND is_current;
  IF j.scope IS NOT NULL AND who IS NOT NULL AND coalesce((ag.options->>'fact_extraction')::boolean, true) THEN
    FOR x IN SELECT * FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p->'facts') = 'array' THEN p->'facts' ELSE '[]' END) LIMIT 10 LOOP
      subj := btrim(coalesce(x->>'subject', '')); pred := btrim(coalesce(x->>'predicate', ''));
      val := btrim(CASE WHEN jsonb_typeof(x->'value') = 'string' THEN x->>'value' ELSE coalesce((x->'value')::text, '') END);
      IF lower(subj) IN ('i', 'me', 'myself', 'the person', 'the user', 'user') THEN subj := 'me'; END IF;
      lbl := x->>'source'; stp := NULL;
      IF lbl ~ '^S\d+$' THEN
        SELECT st.step_id INTO stp FROM agentsql.steps st WHERE st.run_id = j.run_id AND st.seq = substr(lbl, 2)::int
           AND (st.kind = 'message' OR st.tool_name = 'ask_user') LIMIT 1;
      END IF;
      IF NOT (lbl = 'goal' OR stp IS NOT NULL)
         OR length(subj) NOT BETWEEN 2 AND 120 OR memory.entity_key(pred) = '' OR length(pred) > 60 OR val = '' OR length(val) > 500
         OR memory.is_file_name(subj) OR memory.is_file_name(val)
         OR agentsql.contains_pii(subj || ' ' || val) OR agentsql.contains_secret(subj || ' ' || val)
         -- already saved in this run, or forgotten in it
         OR EXISTS (SELECT 1 FROM memory.facts f WHERE f.tenant_id = j.tenant_id AND f.scope = j.scope AND f.owner IS NOT DISTINCT FROM who
                      AND memory.entity_key(f.subject) = memory.entity_key(subj) AND memory.entity_key(f.predicate) = memory.entity_key(pred)
                      AND (f.source_run_id = j.run_id OR f.valid_to >= rn.created_at))
         OR (subj = 'me' AND (SELECT count(*) FROM memory.facts f WHERE f.tenant_id = j.tenant_id AND f.scope = j.scope AND f.owner = who
                                AND f.subject = 'me' AND f.valid_to IS NULL) >= 50) THEN
        skipped := skipped + 1; CONTINUE;
      END IF;
      BEGIN
        PERFORM memory.upsert_fact(j.scope, subj, pred, to_jsonb(val), least(greatest(coalesce(CASE WHEN jsonb_typeof(x->'confidence') = 'number'
                  THEN (x->>'confidence')::numeric END, 0.8), 0.5), 0.9), 'said', j.run_id, stp, j.tenant_id, who);
        nfacts := nfacts + 1;
      EXCEPTION WHEN OTHERS THEN skipped := skipped + 1;
      END;
    END LOOP;
  END IF;
  SELECT count(*) INTO mentions FROM memory.edges y WHERE y.rel = 'mentions' AND y.props->>'extraction_id' = p_id::text;
  UPDATE memory.graph_extractions SET status = 'done', cost_usd = cost_usd + coalesce(p_cost, 0), finished_at = clock_timestamp(), lease_until = NULL,
         found = jsonb_build_object('entities', ents, 'relations', rels, 'mentions', mentions, 'facts', nfacts, 'skipped', skipped)
   WHERE extraction_id = p_id RETURNING graph_extractions.found INTO e;
  RETURN e;
END $$;

CREATE OR REPLACE FUNCTION memory.fail_graph_extraction(p_id uuid, p_worker text, p_error text, p_cost numeric DEFAULT 0) RETURNS void LANGUAGE sql AS $$
  UPDATE memory.graph_extractions SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END, error = left(p_error, 500),
         cost_usd = cost_usd + coalesce(p_cost, 0), lease_until = NULL
   WHERE extraction_id = p_id AND worker = p_worker AND status = 'running'
$$;

-- ================================================================ the knowledge view (19 §10)
-- What a person looks at by default: the things agents know about and what they made, not how they worked. Steps
-- are folded into their runs; tools, skills, agents, decisions and fact nodes are left out (a fact is its edge
-- between two entities); "informed by" is shown as text (memory.why), never drawn.

-- A node's label for people: a run by its goal, a conversation by its current title.
CREATE OR REPLACE FUNCTION memory.node_label(n memory.nodes) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE n.kind
    WHEN 'run' THEN coalesce((SELECT '“' || left(regexp_replace(CASE WHEN jsonb_typeof(r.input) = 'string' THEN r.input #>> '{}' ELSE r.input::text END,
                                                   '\s+', ' ', 'g'), 60) || '”' FROM agentsql.runs r WHERE r.run_id = n.ref::uuid), n.name)
    WHEN 'thread' THEN coalesce((SELECT t.title FROM agentsql.threads t WHERE t.thread_id = n.ref::uuid), n.name)
    ELSE n.name END
$$;

-- An edge in the knowledge view: current at p_at, and shared or the caller's own.
CREATE OR REPLACE FUNCTION memory.edge_at(e memory.edges, p_at timestamptz) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_at IS NULL THEN e.valid_to IS NULL ELSE e.valid_from <= p_at AND (e.valid_to IS NULL OR e.valid_to > p_at) END
     AND memory.sees(e.owner, agentsql.principal())
$$;

-- A step stands for its run in the knowledge view.
CREATE OR REPLACE FUNCTION memory.lift(p_node uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT e.dst FROM memory.edges e JOIN memory.nodes s ON s.node_id = e.src AND s.kind = 'step'
                    WHERE e.src = p_node AND e.rel = 'step_of' LIMIT 1), p_node)
$$;

-- Where the knowledge view centers for a node: a step or decision on its run, a fact on its subject; null for a
-- tool, skill or agent (only the activity view says anything about those).
CREATE OR REPLACE FUNCTION memory.view_center(p_node uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT CASE n.kind
    WHEN 'step' THEN memory.lift(n.node_id)
    WHEN 'decision' THEN (SELECT memory.lift(e.src) FROM memory.edges e WHERE e.dst = n.node_id AND e.rel = 'decided' LIMIT 1)
    WHEN 'fact' THEN coalesce((SELECT e.dst FROM memory.edges e WHERE e.src = n.node_id AND e.rel = 'about' ORDER BY e.valid_to IS NULL DESC LIMIT 1), n.node_id)
    WHEN 'tool' THEN NULL WHEN 'skill' THEN NULL WHEN 'agent' THEN NULL
    ELSE n.node_id END
  FROM memory.nodes n WHERE n.node_id = p_node
$$;

-- The knowledge view's edges at one node (as of p_at): between entities, what they say about each other (stated
-- facts, what extraction noticed, same_as); a run made a file, learned about an entity, mentions one; a run is in
-- a conversation or under another run; a file is attached to a conversation, mentions an entity.
CREATE OR REPLACE FUNCTION memory.view_edges(p_node uuid, p_at timestamptz DEFAULT NULL)
RETURNS TABLE (src uuid, rel text, dst uuid, confidence numeric, source_run_id uuid, valid_from timestamptz, valid_to timestamptz, noticed boolean, owner text, edge_id uuid)
LANGUAGE sql STABLE AS $$
  WITH me AS (SELECT * FROM memory.nodes WHERE node_id = p_node),
  -- a run's steps (for a run), or nothing
  steps AS (SELECT e.src AS s FROM me JOIN memory.edges e ON e.dst = me.node_id AND e.rel = 'step_of' WHERE me.kind = 'run'),
  raw AS (
    -- entity: to other entities
    SELECT e.src, e.rel, e.dst, e.confidence, e.source_run_id, e.valid_from, e.valid_to, e.props->>'method' = 'extraction' AS noticed, e.owner, e.edge_id AS eid FROM me
      JOIN memory.edges e ON (e.src = me.node_id OR e.dst = me.node_id) AND memory.edge_at(e, p_at)
      JOIN memory.nodes o ON o.node_id = CASE WHEN e.src = me.node_id THEN e.dst ELSE e.src END AND o.kind = 'entity'
     WHERE me.kind = 'entity' AND NOT e.rel = ANY (memory.structural_rels())
    UNION ALL   -- entity: who mentions it (a step as its run)
    SELECT memory.lift(e.src), 'mentions', me.node_id, e.confidence, e.source_run_id, e.valid_from, e.valid_to, e.props->>'method' = 'extraction', e.owner, e.edge_id FROM me
      JOIN memory.edges e ON e.dst = me.node_id AND e.rel = 'mentions' AND memory.edge_at(e, p_at) WHERE me.kind = 'entity'
    UNION ALL   -- entity: the runs that learned something about it (a fact stated in one of its steps)
    SELECT memory.lift(a.src), 'learned', me.node_id, ab.confidence, ab.source_run_id, ab.valid_from, ab.valid_to, false, ab.owner, NULL::uuid FROM me
      JOIN memory.edges ab ON ab.dst = me.node_id AND ab.rel = 'about' AND memory.edge_at(ab, p_at)
      JOIN memory.edges a ON a.dst = ab.src AND a.rel = 'asserted' WHERE me.kind = 'entity'
    UNION ALL   -- file: the runs that made it
    SELECT memory.lift(e.src), 'made', me.node_id, e.confidence, e.source_run_id, e.valid_from, e.valid_to, e.props->>'method' = 'extraction', e.owner, e.edge_id FROM me
      JOIN memory.edges e ON e.dst = me.node_id AND e.rel = 'wrote' AND memory.edge_at(e, p_at) WHERE me.kind = 'file'
    UNION ALL   -- file: attached to a conversation; what it mentions
    SELECT e.src, e.rel, e.dst, e.confidence, e.source_run_id, e.valid_from, e.valid_to, e.props->>'method' = 'extraction', e.owner, e.edge_id FROM me
      JOIN memory.edges e ON e.src = me.node_id AND e.rel IN ('attached_to', 'mentions') AND memory.edge_at(e, p_at) WHERE me.kind = 'file'
    UNION ALL   -- run: its conversation, parent and sub-runs
    SELECT e.src, e.rel, e.dst, e.confidence, e.source_run_id, e.valid_from, e.valid_to, e.props->>'method' = 'extraction', e.owner, e.edge_id FROM me
      JOIN memory.edges e ON (e.src = me.node_id OR e.dst = me.node_id) AND e.rel IN ('in_thread', 'subrun_of') AND memory.edge_at(e, p_at) WHERE me.kind = 'run'
    UNION ALL   -- run: the files its steps made
    SELECT me.node_id, 'made', e.dst, e.confidence, e.source_run_id, e.valid_from, e.valid_to, e.props->>'method' = 'extraction', e.owner, e.edge_id FROM me CROSS JOIN steps
      JOIN memory.edges e ON e.src = steps.s AND e.rel = 'wrote' AND memory.edge_at(e, p_at)
    UNION ALL   -- run: what its steps learned about
    SELECT me.node_id, 'learned', ab.dst, ab.confidence, ab.source_run_id, ab.valid_from, ab.valid_to, false, ab.owner, NULL::uuid FROM me CROSS JOIN steps
      JOIN memory.edges a ON a.src = steps.s AND a.rel = 'asserted'
      JOIN memory.edges ab ON ab.src = a.dst AND ab.rel = 'about' AND memory.edge_at(ab, p_at)
    UNION ALL   -- run: what it or its steps mention
    SELECT me.node_id, 'mentions', e.dst, e.confidence, e.source_run_id, e.valid_from, e.valid_to, e.props->>'method' = 'extraction', e.owner, e.edge_id FROM me
      JOIN memory.edges e ON (e.src = me.node_id OR e.src IN (SELECT s FROM steps)) AND e.rel = 'mentions' AND memory.edge_at(e, p_at)
     WHERE me.kind = 'run'
    UNION ALL   -- conversation: its runs and attachments
    SELECT e.src, e.rel, e.dst, e.confidence, e.source_run_id, e.valid_from, e.valid_to, e.props->>'method' = 'extraction', e.owner, e.edge_id FROM me
      JOIN memory.edges e ON e.dst = me.node_id AND e.rel IN ('in_thread', 'attached_to') AND memory.edge_at(e, p_at) WHERE me.kind = 'thread'
  )
  SELECT r.src, r.rel, r.dst, max(r.confidence), (array_agg(r.source_run_id ORDER BY r.valid_from DESC))[1], min(r.valid_from),
         CASE WHEN bool_or(r.valid_to IS NULL) THEN NULL ELSE max(r.valid_to) END, bool_and(coalesce(r.noticed, false)),
         CASE WHEN bool_or(r.owner IS NULL) THEN NULL ELSE min(r.owner) END,   -- yours only if nothing shared says it
         CASE WHEN count(*) = 1 THEN min(r.eid::text)::uuid END                -- the edge itself, when the line is one edge
  FROM raw r WHERE r.src IS NOT NULL AND r.dst IS NOT NULL AND r.src <> r.dst
  GROUP BY r.src, r.rel, r.dst
$$;

-- The knowledge view around a node, breadth-first to p_depth (3 at most): rows like memory.neighbors', with the
-- nodes' labels for people. Center it with memory.view_center.
CREATE OR REPLACE FUNCTION memory.graph_view(p_node uuid, p_depth int DEFAULT 1, p_at timestamptz DEFAULT NULL, p_limit int DEFAULT 80)
RETURNS TABLE (depth int, edge_id uuid, src uuid, rel text, dst uuid, node_id uuid, kind text, ref text, name text, props jsonb,
               confidence numeric, source_run_id uuid, valid_from timestamptz, valid_to timestamptz, noticed boolean, owner text)
LANGUAGE plpgsql STABLE AS $$
DECLARE seen uuid[]; frontier uuid[]; nxt uuid[]; d int := 0; got int := 0; lim int := least(coalesce(p_limit, 80), 300); f uuid; r record; nx memory.nodes;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM memory.nodes n WHERE n.node_id = p_node AND memory.graph_visible(n)) THEN RETURN; END IF;
  seen := ARRAY[p_node]; frontier := ARRAY[p_node];
  WHILE d < least(greatest(coalesce(p_depth, 1), 1), 3) AND cardinality(frontier) > 0 AND got < lim LOOP
    d := d + 1; nxt := ARRAY[]::uuid[];
    FOREACH f IN ARRAY frontier LOOP
      FOR r IN SELECT v.* FROM memory.view_edges(f, p_at) v ORDER BY v.rel = 'mentions', v.valid_from DESC LOOP
        EXIT WHEN got >= lim;
        SELECT * INTO nx FROM memory.nodes WHERE memory.nodes.node_id = CASE WHEN r.src = f THEN r.dst ELSE r.src END;
        CONTINUE WHEN nx.node_id IS NULL OR nx.node_id = ANY (seen) OR nx.kind NOT IN ('entity', 'file', 'run', 'thread') OR NOT memory.graph_visible(nx);
        depth := d; edge_id := coalesce(r.edge_id, md5(r.src::text || r.rel || r.dst::text)::uuid); src := r.src; rel := r.rel; dst := r.dst;
        node_id := nx.node_id; kind := nx.kind; ref := nx.ref; name := memory.node_label(nx); props := nx.props;
        confidence := r.confidence; source_run_id := r.source_run_id; valid_from := r.valid_from; valid_to := r.valid_to; noticed := r.noticed; owner := r.owner;
        RETURN NEXT;
        got := got + 1; seen := seen || nx.node_id; nxt := nxt || nx.node_id;
      END LOOP;
    END LOOP;
    frontier := nxt;
  END LOOP;
END $$;

-- Where to start: the most connected entities, the latest facts, the latest files (the caller's tenant, what they
-- may see).
CREATE OR REPLACE FUNCTION memory.graph_overview(p_limit int DEFAULT 12) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'entities', coalesce((SELECT jsonb_agg(x ORDER BY x.degree DESC, x.name) FROM (
        SELECT n.node_id, n.kind, n.ref, n.name, count(e.edge_id)::int AS degree FROM memory.nodes n
        JOIN memory.edges e ON (e.src = n.node_id OR e.dst = n.node_id) AND e.valid_to IS NULL AND e.rel NOT IN ('same_as')
         AND memory.sees(e.owner, agentsql.principal())
         AND (NOT e.rel = ANY (memory.structural_rels()) OR e.rel IN ('mentions', 'about'))
        WHERE n.tenant_id = agentsql.tenant() AND n.kind = 'entity' GROUP BY n.node_id ORDER BY count(e.edge_id) DESC, n.name LIMIT p_limit) x), '[]'),
    'facts', coalesce((SELECT jsonb_agg(x ORDER BY x.valid_from DESC) FROM (
        SELECT f.fact_id, f.subject || ' — ' || replace(f.predicate, '_', ' ') || ': ' || (f.object #>> '{}') AS line, f.valid_from, f.owner IS NOT NULL AS personal,
               (SELECT e.dst FROM memory.nodes fn JOIN memory.edges e ON e.src = fn.node_id AND e.rel = 'about'
                 WHERE fn.tenant_id = f.tenant_id AND fn.kind = 'fact' AND fn.ref = f.fact_id::text LIMIT 1) AS node_id
        FROM memory.facts f WHERE f.tenant_id = agentsql.tenant() AND f.valid_to IS NULL AND memory.sees(f.owner, agentsql.principal())
        ORDER BY f.valid_from DESC LIMIT p_limit) x), '[]'),
    'files', coalesce((SELECT jsonb_agg(x ORDER BY x.created_at DESC) FROM (
        SELECT n.node_id, n.kind, n.ref, n.name, n.props, n.created_at FROM memory.nodes n
        WHERE n.tenant_id = agentsql.tenant() AND n.kind = 'file' AND memory.graph_visible(n) ORDER BY n.created_at DESC LIMIT p_limit) x), '[]'))
$$;

-- Decisions named before they said what they acted on ("called edit_file"): named again, once.
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT DISTINCT split_part(n.ref, ':', 1)::uuid AS step_id FROM memory.nodes n
            WHERE n.kind = 'decision' AND n.props->>'what' = 'act' AND NOT n.props ? 'target' LOOP
    BEGIN PERFORM memory.graph_decide(r.step_id); EXCEPTION WHEN OTHERS THEN NULL; END;
  END LOOP;
END $$;


-- Share a link someone has as their own (what extraction noticed in their work): it becomes shared, or, when the
-- same link is already shared, theirs ends. Its owner, an executor for a run they started, or an ADMIN.
DROP FUNCTION IF EXISTS memory.share_edge(uuid, uuid);
-- p_to: a group to share it with (one they're in), or NULL for everyone.
CREATE OR REPLACE FUNCTION memory.share_edge(p_edge uuid, p_run uuid DEFAULT NULL, p_to text DEFAULT NULL) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE e memory.edges; got uuid;
BEGIN
  SELECT * INTO e FROM memory.edges WHERE edge_id = p_edge AND valid_to IS NULL
     AND (tenant_id = agentsql.tenant() OR (p_run IS NOT NULL AND agentsql.trusted()));
  IF e.edge_id IS NULL THEN PERFORM agentsql.raise('MEM203', 'no current link with that id'); END IF;
  IF e.owner IS NULL OR e.owner IS NOT DISTINCT FROM p_to THEN RETURN e.edge_id; END IF;
  PERFORM memory.require_owner(e.owner, p_run);
  IF p_to IS NOT NULL THEN PERFORM memory.require_owner(p_to, p_run); END IF;
  SELECT x.edge_id INTO got FROM memory.edges x
   WHERE x.tenant_id = e.tenant_id AND x.src = e.src AND x.rel = e.rel AND x.dst = e.dst AND x.owner IS NOT DISTINCT FROM p_to AND x.valid_to IS NULL;
  IF got IS NOT NULL THEN
    UPDATE memory.edges SET valid_to = clock_timestamp() WHERE edge_id = e.edge_id;
    RETURN got;
  END IF;
  UPDATE memory.edges SET owner = p_to, props = props || jsonb_build_object('shared_by', e.owner, 'shared_at', clock_timestamp())
   WHERE edge_id = e.edge_id;
  RETURN e.edge_id;
END $$;
