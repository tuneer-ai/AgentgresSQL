-- Conversations: threads of messages with an agent, questions to the user (ask_user), and live
-- events over LISTEN/NOTIFY.
--
-- A user message on a thread is delivered in one of three ways:
--   answer  — a run on the thread is waiting on ask_user: the message is the answer and the run resumes;
--   queued  — a run is in progress: the agent sees the message at the start of its next turn;
--   new_run — nothing is running: a new run starts with the message as input and the thread so far as history.
-- When a top-level run on a thread finishes, its answer is posted to the thread as an agent message.
--
-- Events (pg_notify, JSON, at commit): channel agentsql.events_channel(tenant) gets every event of a tenant; channel
-- agentsql_thread_<thread id without dashes> gets the events of one thread. Event types:
--   message {thread_id, message_id, seq, role, content, meta}
--   step    {run_id, thread_id, step_id, seq, kind, tool, status, args, error}
--   run     {run_id, thread_id, status, reason}
--   delta   {run_id, thread_id, kind: reply|text, text}   (sent by the executor while the model writes; not stored)

CREATE OR REPLACE FUNCTION agentsql.thread_channel(p_thread uuid) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT 'agentsql_thread_' || replace(p_thread::text, '-', '')
$$;

-- Every event of a tenant goes to that tenant's own channel (not one shared by all tenants).
CREATE OR REPLACE FUNCTION agentsql.events_channel(p_tenant text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT 'agentsql_events_' || substr(md5(p_tenant), 1, 24)
$$;

-- Send one event; payloads stay under NOTIFY's 8000-byte limit.
CREATE OR REPLACE FUNCTION agentsql.emit_event(p_thread uuid, payload jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := payload::text; tn text;
BEGIN
  -- events are AgentSQL's own (published by its triggers): a caller can't put words in an agent's mouth
  -- on someone's live stream
  PERFORM agentsql.require_trusted('emit_event');
  tn := coalesce((SELECT x.tenant_id FROM agentsql.threads x WHERE x.thread_id = p_thread),
                 (SELECT x.tenant_id FROM agentsql.runs x WHERE x.run_id = (payload->>'run_id')::uuid));
  IF octet_length(t) > 7900 THEN
    t := (payload - 'content' - 'args' - 'error' || jsonb_build_object('truncated', true))::text;
  END IF;
  IF tn IS NOT NULL THEN PERFORM pg_notify(agentsql.events_channel(tn), t); END IF;
  IF p_thread IS NOT NULL THEN PERFORM pg_notify(agentsql.thread_channel(p_thread), t); END IF;
END $$;

-- The text of an agent's answer: its reply/answer/message/reason field, or the JSON.
CREATE OR REPLACE FUNCTION agentsql.reply_text(output jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(output) = 'string' THEN output #>> '{}'
              ELSE coalesce(output->>'reply', output->>'answer', output->>'message', output->>'reason', output::text) END
$$;

CREATE OR REPLACE FUNCTION agentsql.post_message(p_thread uuid, p_role text, p_content text, p_run uuid DEFAULT NULL,
                                                 p_meta jsonb DEFAULT '{}', p_author text DEFAULT NULL) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE t agentsql.threads; n int; mid uuid;
BEGIN
  -- AgentSQL's own: people write with send_message (which checks who is writing, and where it goes),
  -- the agent's and the system's messages come from the runtime
  PERFORM agentsql.require_trusted(format('posting a %s message', p_role));
  SELECT * INTO t FROM agentsql.threads WHERE thread_id = p_thread FOR UPDATE;   -- serializes seq per thread
  IF NOT FOUND THEN PERFORM agentsql.raise('AS101', format('thread %s not found', p_thread)); END IF;
  SELECT coalesce(max(seq), 0) + 1 INTO n FROM agentsql.messages WHERE thread_id = p_thread;
  INSERT INTO agentsql.messages (tenant_id, thread_id, seq, role, content, author, run_id, meta)
  VALUES (t.tenant_id, p_thread, n, p_role, p_content, p_author, p_run, coalesce(p_meta, '{}'))
  RETURNING message_id INTO mid;
  UPDATE agentsql.threads SET updated_at = clock_timestamp() WHERE thread_id = p_thread;
  RETURN mid;
END $$;

CREATE OR REPLACE FUNCTION agentsql.start_thread(agent text, title text DEFAULT NULL, options jsonb DEFAULT '{}') RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE tid uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agentsql.agents a WHERE a.tenant_id = agentsql.tenant() AND a.name = agent AND a.is_current) THEN
    PERFORM agentsql.raise('AS101', format('agent "%s" not found', agent));
  END IF;
  -- the thread's options apply to every run on it: check them now, as for run_agent
  -- (and no mocks: they'd apply to the runs of whoever writes in the thread later, not just its starter)
  IF options ? 'parent_run_id' OR options ? 'parent_step_id' OR options ? 'thread_id' OR options ? 'replay_of' OR options ? 'mocks' THEN
    PERFORM agentsql.raise('AS100', 'a thread''s options can''t set parent_run_id, parent_step_id, thread_id, replay_of or mocks');
  END IF;
  IF options ? 'model' THEN PERFORM agentsql.check_model_choice(options->>'model', 'to use it in this conversation'); END IF;
  PERFORM agentsql.check_run_options(agentsql.tenant(), agent, coalesce(options, '{}'));
  INSERT INTO agentsql.threads (agent_name, title, options) VALUES (agent, title, coalesce(options, '{}')) RETURNING thread_id INTO tid;
  RETURN tid;
END $$;

-- A model chosen instead of an agent's own must exist, and with security on the person choosing it
-- needs USE on it. (Runs check this again when they start.)
CREATE OR REPLACE FUNCTION agentsql.check_model_choice(p_model text, p_why text, p_principal text DEFAULT NULL, p_tenant text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := coalesce(p_tenant, agentsql.tenant());
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agentsql.models m WHERE m.tenant_id = t AND m.name = p_model) THEN
    PERFORM agentsql.raise('AS101', format('model "%s" not found', p_model));
  END IF;
  PERFORM agentsql.require('model', p_model, 'USE', p_principal, t, false, p_why);
END $$;

-- The model a conversation's next runs use. NULL goes back to the agent's own model. Changing it is
-- steering the conversation: OPERATE, as for closing it (its starter holds that).
CREATE OR REPLACE FUNCTION agentsql.set_thread_model(p_thread uuid, p_model text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM agentsql.threads WHERE thread_id = p_thread AND tenant_id = agentsql.tenant() FOR UPDATE;
  IF NOT FOUND THEN PERFORM agentsql.raise('AS101', format('thread %s not found', p_thread)); END IF;
  PERFORM agentsql.require_thread_access(p_thread, 'OPERATE');
  -- the next runs act for (and are paid by) the conversation's starter: they choose its model, or
  -- someone who may manage the agent
  IF agentsql.enforced() AND agentsql.principal() IS DISTINCT FROM (SELECT th.created_by FROM agentsql.threads th WHERE th.thread_id = p_thread) THEN
    PERFORM agentsql.require('agent', (SELECT th.agent_name FROM agentsql.threads th WHERE th.thread_id = p_thread), 'MANAGE', NULL, NULL, false,
                             'to change the model of someone else''s conversation');
  END IF;
  IF p_model IS NOT NULL THEN PERFORM agentsql.check_model_choice(p_model, 'to use it in this conversation'); END IF;
  UPDATE agentsql.threads
  SET options = CASE WHEN p_model IS NULL THEN options - 'model' ELSE options || jsonb_build_object('model', p_model) END,
      updated_at = clock_timestamp()
  WHERE thread_id = p_thread;
END $$;

CREATE OR REPLACE FUNCTION agentsql.close_thread(p_thread uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_thread_access(p_thread, 'OPERATE');
  UPDATE agentsql.threads SET status = 'closed', updated_at = clock_timestamp() WHERE thread_id = p_thread AND tenant_id = agentsql.tenant();
END $$;

-- Answer an ask_user question on a run: completes the question step and resumes the run when
-- nothing else holds it. Returns false when the run has no open question.
CREATE OR REPLACE FUNCTION agentsql.answer_question(p_run uuid, content text, p_message uuid DEFAULT NULL) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  -- only the person who started the run (or an ADMIN): the answer steers a run that acts with their rights
  PERFORM agentsql.require_run_starter(p_run, 'answer its questions');
  RETURN agentsql.deliver_answer(p_run, content, p_message);
END $$;

-- The answer itself, for callers already allowed to give it (send_message: the thread's own messages).
CREATE OR REPLACE FUNCTION agentsql.deliver_answer(p_run uuid, content text, p_message uuid DEFAULT NULL) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE w agentsql.waits;
BEGIN
  IF NOT agentsql.trusted() THEN PERFORM agentsql.require_run_starter(p_run, 'answer its questions'); END IF;
  -- lock the run first: the executor parks it (exec_yield_user) under the same lock, so an answer
  -- that races the parking either sees the run waiting or is seen by it
  PERFORM 1 FROM agentsql.runs WHERE run_id = p_run FOR UPDATE;
  SELECT * INTO w FROM agentsql.waits WHERE run_id = p_run AND kind = 'user_reply' AND NOT resolved ORDER BY created_at LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE agentsql.waits SET resolved = true, resolved_at = clock_timestamp(),
         resolution = jsonb_build_object('answer', content, 'message_id', p_message, 'by', agentsql.principal())
  WHERE wait_id = w.wait_id;
  UPDATE agentsql.steps SET status = 'committed', result = jsonb_build_object('answer', content), ended_at = clock_timestamp()
  WHERE step_id = w.step_id AND status = 'running';
  PERFORM agentsql.credit_person_wait(p_run, w.created_at);   -- waiting for the answer isn't the run's time
  IF NOT EXISTS (SELECT 1 FROM agentsql.waits WHERE run_id = p_run AND NOT resolved AND kind <> 'timer')
     AND NOT EXISTS (SELECT 1 FROM agentsql.steps WHERE run_id = p_run AND status = 'awaiting_approval') THEN
    UPDATE agentsql.runs SET status = 'runnable' WHERE run_id = p_run AND status = 'waiting';
    PERFORM pg_notify('agentsql_runnable', p_run::text);
  END IF;
  RETURN true;
END $$;

-- Send a user message to a thread. Returns {message_id, delivered: answer|queued|new_run, run_id}.
CREATE OR REPLACE FUNCTION agentsql.send_message(p_thread uuid, content text, p_opts jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE t agentsql.threads; mid uuid; q record; act agentsql.runs; rid uuid; prev text;
BEGIN
  SELECT * INTO t FROM agentsql.threads WHERE thread_id = p_thread AND tenant_id = agentsql.tenant();
  IF NOT FOUND THEN PERFORM agentsql.raise('AS101', format('thread %s not found', p_thread)); END IF;
  IF t.status <> 'open' THEN PERFORM agentsql.raise('AS100', 'thread is closed'); END IF;
  IF coalesce(btrim(content), '') = '' THEN PERFORM agentsql.raise('AS100', 'message is empty'); END IF;
  -- posted as AgentSQL's own work, by the caller, as themselves (the message trigger checks they may write here)
  prev := coalesce(current_setting('agentsql.internal', true), '');
  PERFORM set_config('agentsql.internal', '1', true);
  mid := agentsql.post_message(p_thread, 'user', content, NULL, '{}', agentsql.principal());
  PERFORM set_config('agentsql.internal', prev, true);

  -- 1. an open question on any run of this thread (a subagent may be the one asking)
  SELECT w.run_id INTO q FROM agentsql.waits w JOIN agentsql.runs r ON r.run_id = w.run_id
   WHERE r.thread_id = p_thread AND w.kind = 'user_reply' AND NOT w.resolved AND NOT agentsql.is_terminal(r.status)
   ORDER BY w.created_at LIMIT 1;
  IF q.run_id IS NOT NULL THEN
    PERFORM agentsql.require_run_starter(q.run_id, 'answer its questions');
    PERFORM agentsql.deliver_answer(q.run_id, content, mid);   -- the message trigger checked who may write here
    UPDATE agentsql.messages SET consumed_at = clock_timestamp(), run_id = q.run_id, meta = meta || '{"answers":true}' WHERE message_id = mid;
    RETURN jsonb_build_object('message_id', mid, 'delivered', 'answer', 'run_id', q.run_id);
  END IF;

  -- 2. a run in progress takes it at its next turn
  SELECT * INTO act FROM agentsql.runs WHERE run_id = t.active_run_id;
  IF act.run_id IS NOT NULL AND NOT agentsql.is_terminal(act.status) THEN
    PERFORM agentsql.require_run_starter(act.run_id, 'add to it while it runs');
    -- with plan sign-off, a new message is a new request: it waits for a run of its own (and its own
    -- sign-off) instead of joining a run whose plan was approved without it
    IF (SELECT a.options->>'plan_approval' FROM agentsql.agents a WHERE a.tenant_id = act.tenant_id AND a.name = act.agent_name
        AND a.version = act.agent_version) IN ('true', 'new_only') THEN
      UPDATE agentsql.messages SET meta = meta || '{"next_run": true}' WHERE message_id = mid;
      RETURN jsonb_build_object('message_id', mid, 'delivered', 'next_run', 'run_id', NULL);
    END IF;
    RETURN jsonb_build_object('message_id', mid, 'delivered', 'queued', 'run_id', act.run_id);
  END IF;

  -- 3. start a run; the thread so far is its history
  IF p_opts ? 'parent_run_id' OR p_opts ? 'parent_step_id' THEN
    PERFORM agentsql.raise('AS100', 'parent_run_id and parent_step_id are set by the executor for subagent runs');
  END IF;
  -- the thread's options and this message's, as they'll apply to a run acting for the sender, now
  PERFORM agentsql.check_run_options(t.tenant_id, t.agent_name, coalesce(t.options, '{}') || coalesce(p_opts, '{}'));
  -- taken before the run starts: a run that ends at once (a budget, a policy) must not find it waiting
  -- and start another for it, and so on
  UPDATE agentsql.messages SET consumed_at = clock_timestamp() WHERE message_id = mid;
  PERFORM set_config('agentsql.internal', '1', true);   -- start_run is internal; checked above
  rid := agentsql.start_run(t.agent_name, to_jsonb(content), coalesce(t.options, '{}') || coalesce(p_opts, '{}') || jsonb_build_object('thread_id', p_thread),
                            agentsql.principal());
  PERFORM set_config('agentsql.internal', prev, true);
  UPDATE agentsql.messages SET run_id = rid WHERE message_id = mid;
  -- (a run that already ended doesn't replace a live one a nested trigger made active meanwhile)
  UPDATE agentsql.threads th SET active_run_id = rid WHERE th.thread_id = p_thread
    AND NOT EXISTS (SELECT 1 FROM agentsql.runs x WHERE x.run_id = th.active_run_id AND x.run_id <> rid AND NOT agentsql.is_terminal(x.status));
  RETURN jsonb_build_object('message_id', mid, 'delivered', 'new_run', 'run_id', rid);
END $$;

DROP FUNCTION IF EXISTS agentsql.thread_messages(uuid, int);
CREATE OR REPLACE FUNCTION agentsql.thread_messages(p_thread uuid, after_seq int DEFAULT 0)
RETURNS TABLE (seq int, role text, content text, run_id uuid, meta jsonb, created_at timestamptz, message_id uuid)
LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM agentsql.require_thread_access(p_thread, 'VIEW TRACE');
  RETURN QUERY
  SELECT m.seq, m.role, m.content, m.run_id, m.meta, m.created_at, m.message_id FROM agentsql.messages m
  JOIN agentsql.threads t ON t.thread_id = m.thread_id
  WHERE m.thread_id = p_thread AND t.tenant_id = agentsql.tenant() AND m.seq > after_seq ORDER BY m.seq;
END $$;

-- ---------------------------------------------------------------- executor side

-- Turn messages that arrived during the run into 'message' steps the model sees on its next turn.
CREATE OR REPLACE FUNCTION agentsql.exec_take_messages(p_run uuid, executor text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; m record; n int := 0; nseq int;
BEGIN
  PERFORM agentsql.require_unasserted('exec_take_messages');   -- executor-only
  r := agentsql.fence(p_run, executor);
  IF r.thread_id IS NULL OR r.parent_run_id IS NOT NULL THEN RETURN 0; END IF;
  -- only the messages of the person the run acts for: someone else's waiting message (one whose own run
  -- couldn't start, say) must not run with this run's rights
  FOR m IN SELECT * FROM agentsql.messages WHERE thread_id = r.thread_id AND role = 'user' AND consumed_at IS NULL
             AND author IS NOT DISTINCT FROM r.invoker
             AND NOT coalesce((meta->>'next_run')::boolean, false) ORDER BY seq FOR UPDATE LOOP
    UPDATE agentsql.runs SET step_count = step_count + 1 WHERE run_id = p_run RETURNING step_count INTO nseq;
    INSERT INTO agentsql.steps (tenant_id, run_id, seq, group_seq, kind, thought, args)
    VALUES (r.tenant_id, p_run, nseq, 0, 'message', m.content, jsonb_build_object('message_id', m.message_id, 'role', 'user'));
    UPDATE agentsql.messages SET consumed_at = clock_timestamp(), run_id = p_run WHERE message_id = m.message_id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- ask_user: post the question to the thread and open a wait. The run parks with exec_yield_user
-- once every step of the turn has settled.
CREATE OR REPLACE FUNCTION agentsql.exec_ask_user(p_step uuid, executor text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s agentsql.steps; r agentsql.runs;
BEGIN
  PERFORM agentsql.require_unasserted('exec_ask_user');   -- executor-only
  SELECT * INTO s FROM agentsql.steps WHERE step_id = p_step;
  r := agentsql.fence(s.run_id, executor);
  IF EXISTS (SELECT 1 FROM agentsql.waits WHERE step_id = p_step AND kind = 'user_reply') THEN RETURN; END IF;
  INSERT INTO agentsql.waits (tenant_id, run_id, step_id, kind, spec)
  VALUES (r.tenant_id, r.run_id, p_step, 'user_reply', jsonb_build_object('question', s.args->>'question', 'options', s.args->'options'));
  IF r.thread_id IS NOT NULL THEN
    PERFORM agentsql.post_message(r.thread_id, 'agent', s.args->>'question', r.run_id,
      jsonb_build_object('kind', 'question', 'step_id', p_step) || CASE WHEN s.args ? 'options' THEN jsonb_build_object('options', s.args->'options') ELSE '{}' END);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_yield_user(p_run uuid, executor text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_unasserted('exec_yield_user');   -- executor-only
  PERFORM 1 FROM agentsql.runs WHERE run_id = p_run FOR UPDATE;   -- see answer_question
  PERFORM agentsql.fence(p_run, executor);
  IF EXISTS (SELECT 1 FROM agentsql.waits WHERE run_id = p_run AND kind = 'user_reply' AND NOT resolved) THEN
    UPDATE agentsql.runs SET status = 'waiting', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = p_run;
    RETURN 'waiting';
  END IF;
  UPDATE agentsql.runs SET status = 'runnable', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = p_run;   -- answered already
  RETURN 'runnable';
END $$;

-- Long conversations: the oldest messages are folded into a rolling summary, kept as a system message
-- (meta.kind 'summary', meta.upto_seq: the last message it covers). A run's model sees that summary and
-- the messages after it, so nothing falls out of the conversation unsummarized.

-- Where the conversation stands for a run: the thread, and the seq of the run's first message (the
-- run sees what came before it).
CREATE OR REPLACE FUNCTION agentsql.thread_start(p_run uuid, OUT thread_id uuid, OUT first_seq int) LANGUAGE sql STABLE AS $$
  SELECT r.thread_id, coalesce((SELECT min(m.seq) FROM agentsql.messages m WHERE m.thread_id = r.thread_id AND m.run_id = r.run_id), 2147483647)
  FROM agentsql.runs r WHERE r.run_id = p_run AND r.thread_id IS NOT NULL AND r.parent_run_id IS NULL
$$;

-- The latest summary of the conversation before a run: {summary, upto_seq}, or NULL.
CREATE OR REPLACE FUNCTION agentsql.thread_summary(p_run uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE st record; out jsonb;
BEGIN
  IF NOT agentsql.trusted() THEN PERFORM agentsql.require_run_access(p_run, 'trace'); END IF;
  SELECT * INTO st FROM agentsql.thread_start(p_run);
  IF st.thread_id IS NULL THEN RETURN NULL; END IF;
  SELECT jsonb_build_object('summary', m.content, 'upto_seq', (m.meta->>'upto_seq')::int) INTO out
  -- the summaries of messages before the run (one may have been written by this run, at its start)
  FROM agentsql.messages m WHERE m.thread_id = st.thread_id AND m.role = 'system' AND m.meta->>'kind' = 'summary'
    AND (m.meta->>'upto_seq')::int < st.first_seq
  ORDER BY (m.meta->>'upto_seq')::int DESC, m.seq DESC LIMIT 1;
  RETURN out;
END $$;

-- Thread history for a run: the messages before the run's first message that the latest summary doesn't
-- cover, most recent last (at most max_messages).
-- The executor's: the conversation so far, for a run's model. Anyone else needs sight of the run's trace.
CREATE OR REPLACE FUNCTION agentsql.thread_history(p_run uuid, max_messages int DEFAULT 30) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE out jsonb; st record; upto int;
BEGIN
  IF NOT agentsql.trusted() THEN PERFORM agentsql.require_run_access(p_run, 'trace'); END IF;
  SELECT * INTO st FROM agentsql.thread_start(p_run);
  IF st.thread_id IS NULL THEN RETURN '[]'; END IF;
  upto := coalesce((agentsql.thread_summary(p_run)->>'upto_seq')::int, 0);
  SELECT coalesce(jsonb_agg(jsonb_build_object('role', x.role, 'content', left(x.content, 2000)) ORDER BY x.seq), '[]') INTO out FROM (
    SELECT m.seq, m.role, m.content FROM agentsql.messages m
    WHERE m.thread_id = st.thread_id AND m.seq < st.first_seq AND m.seq > upto AND m.role IN ('user','agent')
    ORDER BY m.seq DESC LIMIT max_messages) x;
  RETURN out;
END $$;

-- The executor's: the messages to fold into the summary, once more than p_window of them aren't covered
-- by it. All but the newest p_keep go, so a summary is written every (p_window - p_keep) messages or so.
-- {upto_seq, summary (the one to extend, or null), messages}, or NULL when nothing is due.
CREATE OR REPLACE FUNCTION agentsql.thread_backlog(p_run uuid, p_window int DEFAULT 30, p_keep int DEFAULT 15) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE st record; prev jsonb; upto int; n int; msgs jsonb; last int;
BEGIN
  PERFORM agentsql.require_unasserted('thread_backlog');   -- executor-only
  SELECT * INTO st FROM agentsql.thread_start(p_run);
  IF st.thread_id IS NULL THEN RETURN NULL; END IF;
  prev := agentsql.thread_summary(p_run);
  upto := coalesce((prev->>'upto_seq')::int, 0);
  SELECT count(*) INTO n FROM agentsql.messages m
  WHERE m.thread_id = st.thread_id AND m.seq < st.first_seq AND m.seq > upto AND m.role IN ('user','agent');
  IF n <= greatest(p_window, 1) THEN RETURN NULL; END IF;
  SELECT jsonb_agg(jsonb_build_object('seq', x.seq, 'role', x.role, 'content', left(x.content, 4000)) ORDER BY x.seq), max(x.seq) INTO msgs, last FROM (
    SELECT m.seq, m.role, m.content FROM agentsql.messages m
    WHERE m.thread_id = st.thread_id AND m.seq < st.first_seq AND m.seq > upto AND m.role IN ('user','agent')
    ORDER BY m.seq LIMIT n - least(greatest(p_keep, 0), n - 1)) x;
  RETURN jsonb_build_object('upto_seq', last, 'summary', prev->>'summary', 'messages', msgs);
END $$;

-- The executor's: record a new summary of the conversation, covering messages up to p_upto_seq.
CREATE OR REPLACE FUNCTION agentsql.exec_thread_summary(p_run uuid, executor text, p_summary text, p_upto_seq int) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE st record; r agentsql.runs; prev int;
BEGIN
  PERFORM agentsql.require_unasserted('exec_thread_summary');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO st FROM agentsql.thread_start(p_run);
  IF st.thread_id IS NULL OR p_upto_seq >= st.first_seq THEN PERFORM agentsql.raise('AS100', 'a summary covers messages before the run'); END IF;
  prev := coalesce((agentsql.thread_summary(p_run)->>'upto_seq')::int, 0);
  IF p_upto_seq <= prev THEN RETURN NULL; END IF;   -- another run summarized as far already
  RETURN agentsql.post_message(st.thread_id, 'system', p_summary, p_run, jsonb_build_object('kind', 'summary', 'upto_seq', p_upto_seq));
END $$;

-- ---------------------------------------------------------------- triggers: replies and events

CREATE OR REPLACE FUNCTION agentsql.runs_thread() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev text;
BEGIN
  IF NEW.thread_id IS NULL OR NEW.status = OLD.status THEN RETURN NULL; END IF;
  -- what follows is AgentSQL's own work (the agent's reply, the next run for waiting messages), done
  -- whoever changed the run's status: marked internal for its duration
  prev := coalesce(current_setting('agentsql.internal', true), '');
  PERFORM set_config('agentsql.internal', '1', true);
  PERFORM agentsql.emit_event(NEW.thread_id, jsonb_build_object('type', 'run', 'run_id', NEW.run_id, 'thread_id', NEW.thread_id,
            'status', NEW.status, 'reason', NEW.status_reason, 'agent', NEW.agent_name, 'depth', NEW.depth, 'parent_step_id', NEW.parent_step_id));
  IF NEW.parent_run_id IS NULL AND agentsql.is_terminal(NEW.status) AND NOT agentsql.is_terminal(OLD.status) THEN
    IF NEW.status = 'succeeded' THEN
      PERFORM agentsql.post_message(NEW.thread_id, 'agent', agentsql.reply_text(NEW.output), NEW.run_id, jsonb_build_object('kind', 'answer', 'output', NEW.output));
    ELSE
      PERFORM agentsql.post_message(NEW.thread_id, 'system', format('The agent stopped (%s)%s', NEW.status, coalesce(': ' || NEW.status_reason, '')),
                                    NEW.run_id, jsonb_build_object('kind', 'stopped', 'status', NEW.status));
    END IF;
    UPDATE agentsql.threads SET active_run_id = NULL WHERE thread_id = NEW.thread_id AND active_run_id = NEW.run_id;
    -- messages that arrived too late for this run start the next one
    IF EXISTS (SELECT 1 FROM agentsql.messages WHERE thread_id = NEW.thread_id AND role = 'user' AND consumed_at IS NULL) THEN
      -- a next run that can't start (its writer lost access, the thread's options went stale) must not
      -- undo this run's status change, or the reaper's for every tenant: the messages stay waiting and
      -- the thread says why
      BEGIN
        PERFORM agentsql.continue_thread(NEW.thread_id);
      EXCEPTION WHEN OTHERS THEN
        PERFORM agentsql.post_message(NEW.thread_id, 'system', format('Could not start the next run: %s', SQLERRM), NULL,
                                      jsonb_build_object('kind', 'error'));
      END;
    END IF;
  END IF;
  PERFORM set_config('agentsql.internal', prev, true);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS runs_thread ON agentsql.runs;
CREATE TRIGGER runs_thread AFTER UPDATE OF status ON agentsql.runs FOR EACH ROW EXECUTE FUNCTION agentsql.runs_thread();

-- Start a run for user messages nobody has taken yet (joined into one input).
CREATE OR REPLACE FUNCTION agentsql.continue_thread(p_thread uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE t agentsql.threads; txt text; ids uuid[]; rid uuid; who text;
BEGIN
  PERFORM agentsql.require_trusted('continue_thread');   -- the run trigger and the executor start the next run
  SELECT * INTO t FROM agentsql.threads WHERE thread_id = p_thread FOR UPDATE;
  -- the waiting messages of whoever wrote first: a run acts for one person, so messages from someone
  -- else wait for the next run, which acts for them
  SELECT m.author INTO who FROM agentsql.messages m
  WHERE m.thread_id = p_thread AND m.role = 'user' AND m.consumed_at IS NULL ORDER BY m.seq LIMIT 1;
  SELECT string_agg(content, E'\n\n' ORDER BY seq), array_agg(message_id) INTO txt, ids
    FROM agentsql.messages WHERE thread_id = p_thread AND role = 'user' AND consumed_at IS NULL AND author IS NOT DISTINCT FROM who;
  IF txt IS NULL OR t.status <> 'open' THEN RETURN NULL; END IF;
  PERFORM set_config('agentsql.tenant_id', t.tenant_id, true);
  -- the run acts as whoever wrote the waiting messages, not whoever finished the run before it; the
  -- thread's options are checked for them, now
  PERFORM agentsql.check_run_options(t.tenant_id, t.agent_name, coalesce(t.options, '{}'), coalesce(who, t.created_by));
  -- taken before the run starts, so a run that ends at once doesn't find them waiting and loop
  UPDATE agentsql.messages SET consumed_at = clock_timestamp() WHERE message_id = ANY (ids);
  rid := agentsql.start_run(t.agent_name, to_jsonb(txt), coalesce(t.options, '{}') || jsonb_build_object('thread_id', p_thread),
                            coalesce(who, t.created_by));
  UPDATE agentsql.messages SET run_id = rid WHERE message_id = ANY (ids);
  -- (a run that already ended doesn't replace a live one a nested trigger made active meanwhile)
  UPDATE agentsql.threads th SET active_run_id = rid WHERE th.thread_id = p_thread
    AND NOT EXISTS (SELECT 1 FROM agentsql.runs x WHERE x.run_id = th.active_run_id AND x.run_id <> rid AND NOT agentsql.is_terminal(x.status));
  RETURN rid;
END $$;

CREATE OR REPLACE FUNCTION agentsql.steps_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE th uuid; dep int; pstep uuid; prev text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status = OLD.status THEN RETURN NULL; END IF;
  SELECT thread_id, depth, parent_step_id INTO th, dep, pstep FROM agentsql.runs WHERE run_id = NEW.run_id;
  IF th IS NULL THEN RETURN NULL; END IF;   -- only conversation runs publish step events
  prev := coalesce(current_setting('agentsql.internal', true), '');
  PERFORM set_config('agentsql.internal', '1', true);
  PERFORM agentsql.emit_event(th, jsonb_build_object('type', 'step', 'run_id', NEW.run_id, 'thread_id', th, 'step_id', NEW.step_id,
            'seq', NEW.seq, 'depth', dep, 'parent_step_id', pstep, 'kind', NEW.kind, 'tool', NEW.tool_name, 'status', NEW.status,
            'args', CASE WHEN octet_length(coalesce(NEW.args::text, '')) <= 2000 THEN NEW.args END,
            'message', (SELECT string_agg(p->>'message', '; ') FROM jsonb_array_elements(NEW.policy_result) p WHERE p->>'outcome' NOT IN ('pass','warn')),
            'error', CASE WHEN NEW.error IS NOT NULL THEN left(coalesce(NEW.error->>'message', NEW.error::text), 500) END));
  PERFORM set_config('agentsql.internal', prev, true);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS steps_event ON agentsql.steps;
CREATE TRIGGER steps_event AFTER INSERT OR UPDATE OF status ON agentsql.steps FOR EACH ROW EXECUTE FUNCTION agentsql.steps_event();

CREATE OR REPLACE FUNCTION agentsql.messages_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev text := coalesce(current_setting('agentsql.internal', true), '');
BEGIN
  PERFORM set_config('agentsql.internal', '1', true);
  PERFORM agentsql.emit_event(NEW.thread_id, jsonb_build_object('type', 'message', 'thread_id', NEW.thread_id, 'message_id', NEW.message_id,
            'seq', NEW.seq, 'role', NEW.role, 'content', left(NEW.content, 4000), 'run_id', NEW.run_id, 'meta', NEW.meta - 'output'));
  PERFORM set_config('agentsql.internal', prev, true);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS messages_event ON agentsql.messages;
CREATE TRIGGER messages_event AFTER INSERT ON agentsql.messages FOR EACH ROW EXECUTE FUNCTION agentsql.messages_event();

-- An approval request on a conversation run is announced in the thread.
CREATE OR REPLACE FUNCTION agentsql.approvals_thread() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE th uuid; prev text := coalesce(current_setting('agentsql.internal', true), '');
BEGIN
  SELECT thread_id INTO th FROM agentsql.runs WHERE run_id = NEW.run_id;
  IF th IS NULL THEN RETURN NULL; END IF;
  PERFORM set_config('agentsql.internal', '1', true);   -- AgentSQL's own message, whoever caused the approval
  PERFORM agentsql.post_message(th, 'system',
    CASE WHEN NEW.policy_name = 'tool_draft' THEN format('Tool %s needs packages not approved for the sandbox; it was sent to an ADMIN to approve and deploy. The agent carries on without it.', NEW.request->>'tool') ELSE
    format('Waiting for approval%s: %s', coalesce(' (' || NEW.approver_role || ')', ''),
           coalesce((SELECT po.message FROM agentsql.policies po WHERE po.tenant_id = NEW.tenant_id AND po.name = NEW.policy_name AND po.is_current),
                    CASE WHEN NEW.policy_name = 'plan_approval' THEN 'the plan needs sign-off before the agent acts' END, NEW.policy_name)) END,
    NEW.run_id, jsonb_build_object('kind', 'approval', 'approval_id', NEW.approval_id, 'policy', NEW.policy_name));
  PERFORM set_config('agentsql.internal', prev, true);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS approvals_thread ON agentsql.approvals;
CREATE TRIGGER approvals_thread AFTER INSERT ON agentsql.approvals FOR EACH ROW EXECUTE FUNCTION agentsql.approvals_thread();
