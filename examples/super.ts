/**
 * Pingu (Atlas in earlier versions), the super agent: a general-purpose agent built only from AgentSQL primitives.
 *
 *   workspace files   SQL tools over a workspace table, one set of files per conversation (or task)
 *   Python            a code tool (standard library, no network or files)
 *   the web           HTTP tools: fetch a URL, search with SearXNG (open source, self-hosted, no API key)
 *   memory            SQL tools over the memory tables: recall procedures and facts, remember facts
 *   past chats        SQL tools over the stored conversations: search_chats, read_chat (the caller's own)
 *   to-do list, asking the user    agent options (todo, ask_user)
 *   what it learns                  remembered plans (memory_scope): the approach of runs that worked, shared by
 *                                   agents with the same scope. feed: false: it doesn't build tools, write skills
 *                                   or make agents, or use the ones others made; with weaker models those were
 *                                   junk that later runs kept calling (run_python, which writes files, does the work)
 *   guardrails        policies, with tests, and a spending limit
 *
 * Nothing here is special to the runtime: the same statements work for any agent. The shipped Studio
 * template (studio/public/templates/super.json) is this setup exported as a bundle.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentSQL } from '../src/client.js';
import { importSkill } from '../src/skills.js';
import type { Script, ScriptSet } from '../src/models.js';

export const SUPER_AGENT = 'super_agent';
export const SUPER_MEMORY = 'super_memory';
/** Skills Atlas can load when a task matches (examples/skills/<name>). */
export const SUPER_SKILLS = ['research-report', 'data-analysis', 'write-document'];

const here = path.dirname(fileURLToPath(import.meta.url));
/** Where web_search sends queries: a SearXNG instance with JSON output on (deploy/searxng). No trailing slash. */
export const searxngUrl = () => (process.env.SEARXNG_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
function skillsDir(): string {
  for (const c of [path.join(here, 'skills'), path.join(here, '..', '..', 'examples', 'skills')]) if (fs.existsSync(c)) return c;
  throw new Error('examples/skills not found');
}

/** Tables and functions the workspace tools use. Safe to run again. */
export const SUPER_SETUP_SQL = String.raw`
CREATE SCHEMA IF NOT EXISTS workspace;

-- One set of files per conversation (or per task outside one): root_run_id holds the workspace's id, the
-- conversation's thread_id when there is one, else the task's root run. Each message in a conversation is a
-- run of its own, and a follow-up ("now as a PDF") works on what earlier messages made; sub-agents share
-- their caller's files.
CREATE TABLE IF NOT EXISTS workspace.files (
  tenant_id    text NOT NULL,
  root_run_id  uuid NOT NULL,
  path         text NOT NULL,
  content      text NOT NULL,
  step_id      uuid,
  updated_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (root_run_id, path)
);
-- set up before workspaces could be a conversation's: the id was a run's, with a foreign key to it
ALTER TABLE workspace.files DROP CONSTRAINT IF EXISTS files_root_run_id_fkey;
-- binary files (a PDF, a chart, a workbook) are kept as base64 text with encoding 'base64'
ALTER TABLE workspace.files ADD COLUMN IF NOT EXISTS encoding text NOT NULL DEFAULT 'utf8';
-- the size of a file as the person downloads it
CREATE OR REPLACE FUNCTION workspace.size(f workspace.files) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN f.encoding = 'base64' THEN octet_length(decode(f.content, 'base64')) ELSE octet_length(f.content) END
$$;

-- SQL tools get the calling run's IDs from the executor (AgentSQL after Nov 23, 2026). An older
-- executor leaves them empty; say so instead of failing on a NOT NULL column.
CREATE OR REPLACE FUNCTION workspace.need_run(p_value text, p_name text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p_value IS NULL THEN
    RAISE EXCEPTION 'the executor running this agent is out of date: it did not pass :% to SQL tools. Update AgentSQL where the executor runs (git pull && npm run build) and restart it.', p_name;
  END IF;
  RETURN p_value;
END $$;

CREATE OR REPLACE FUNCTION workspace.check_path(p_path text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p_path IS NULL OR p_path !~ '^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$' OR length(p_path) > 200 THEN
    RAISE EXCEPTION 'bad path "%": use a relative path of letters, digits, _ . - and /, like notes/summary.md', p_path;
  END IF;
  RETURN p_path;
END $$;

-- p_encoding: 'utf8' (text) or 'base64' (a binary file's bytes, from code). The five-argument version came first;
-- with both, a five-argument call would be ambiguous.
DROP FUNCTION IF EXISTS workspace.write(text, uuid, uuid, text, text);
CREATE OR REPLACE FUNCTION workspace.write(p_tenant text, p_root uuid, p_step uuid, p_path text, p_content text, p_encoding text DEFAULT 'utf8')
RETURNS TABLE (path text, bytes int) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE total bigint; enc text := coalesce(p_encoding, 'utf8'); n int; lim int;
BEGIN
  PERFORM workspace.need_run(p_tenant, 'tenant_id'), workspace.need_run(p_root::text, 'root_run_id');
  PERFORM workspace.check_path(p_path);
  IF enc NOT IN ('utf8', 'base64') THEN RAISE EXCEPTION 'encoding must be utf8 or base64, not %', enc; END IF;
  n := CASE WHEN enc = 'base64' THEN octet_length(decode(coalesce(p_content, ''), 'base64')) ELSE octet_length(coalesce(p_content, '')) END;
  lim := CASE WHEN enc = 'base64' THEN 10000000 ELSE 1000000 END;
  IF n > lim THEN
    RAISE EXCEPTION 'file too large: % bytes (the limit is %)', n, to_char(lim, 'FM9,999,999,999');
  END IF;
  SELECT coalesce(sum(octet_length(f.content)), 0) INTO total FROM workspace.files f WHERE f.root_run_id = p_root AND f.path <> p_path;
  IF total + octet_length(coalesce(p_content, '')) > 40000000 THEN
    RAISE EXCEPTION 'workspace full: this conversation''s files would exceed 40 MB';
  END IF;
  INSERT INTO workspace.files AS f (tenant_id, root_run_id, path, content, step_id, encoding)
  VALUES (p_tenant, p_root, p_path, coalesce(p_content, ''), p_step, enc)
  ON CONFLICT (root_run_id, path) DO UPDATE SET content = EXCLUDED.content, step_id = EXCLUDED.step_id, encoding = EXCLUDED.encoding,
    updated_at = clock_timestamp();
  RETURN QUERY SELECT p_path, n;
END $$;

CREATE OR REPLACE FUNCTION workspace.read(p_root uuid, p_path text)
RETURNS TABLE (path text, content text, bytes int) LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE others text;
BEGIN
  PERFORM workspace.need_run(p_root::text, 'root_run_id');
  -- a binary file's bytes mean nothing to a model: say what it is and where to work with it
  -- a large text file comes back as its start: the whole of it would fill the model's context, and copying it
  -- on is what the model would do with it. Work on large files in run_python.
  RETURN QUERY SELECT f.path, CASE WHEN f.encoding = 'base64'
      THEN format('(a binary file, %s bytes: open it in run_python, e.g. open(%L, ''rb''))', workspace.size(f), f.path)
      WHEN length(f.content) > 20000
      THEN left(f.content, 20000) || format(E'\n…\n(the first 20,000 of %s characters: work on the whole file in run_python, e.g. open(%L))', length(f.content), f.path)
      ELSE f.content END,
    workspace.size(f) FROM workspace.files f WHERE f.root_run_id = p_root AND f.path = p_path;
  IF NOT FOUND THEN
    SELECT string_agg(f.path, ', ' ORDER BY f.path) INTO others FROM workspace.files f WHERE f.root_run_id = p_root;
    RAISE EXCEPTION 'no file "%" in the workspace (files: %)', p_path, coalesce(others, 'none yet');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION workspace.edit(p_root uuid, p_step uuid, p_path text, p_old text, p_new text)
RETURNS TABLE (path text, bytes int) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE cur text; n int;
BEGIN
  PERFORM workspace.need_run(p_root::text, 'root_run_id');
  SELECT f.content INTO cur FROM workspace.files f WHERE f.root_run_id = p_root AND f.path = p_path FOR UPDATE;
  IF NOT FOUND THEN   -- models often edit a file before creating it: say how to create it
    RAISE EXCEPTION 'no file "%" in the workspace: create it with write_file (files: %)', p_path,
      coalesce((SELECT string_agg(f.path, ', ' ORDER BY f.path) FROM workspace.files f WHERE f.root_run_id = p_root), 'none yet');
  END IF;
  IF (SELECT f.encoding FROM workspace.files f WHERE f.root_run_id = p_root AND f.path = p_path) = 'base64' THEN
    RAISE EXCEPTION '% is a binary file: change it with run_python (or write it again)', p_path;
  END IF;
  IF coalesce(p_old, '') = '' THEN RAISE EXCEPTION 'old_text is empty: give the exact text to replace'; END IF;
  n := (length(cur) - length(replace(cur, p_old, ''))) / length(p_old);
  IF n <> 1 THEN
    RAISE EXCEPTION 'old_text appears % times in %; it must appear exactly once (add surrounding text to make it unique)', n, p_path;
  END IF;
  UPDATE workspace.files f SET content = replace(cur, p_old, coalesce(p_new, '')), step_id = p_step, updated_at = clock_timestamp()
  WHERE f.root_run_id = p_root AND f.path = p_path;
  RETURN QUERY SELECT p_path, octet_length(replace(cur, p_old, coalesce(p_new, '')));
END $$;

CREATE OR REPLACE FUNCTION workspace.list(p_root uuid) RETURNS TABLE (path text, bytes int, updated_at timestamptz) LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
BEGIN
  PERFORM workspace.need_run(p_root::text, 'root_run_id');
  RETURN QUERY SELECT f.path, workspace.size(f), f.updated_at FROM workspace.files f WHERE f.root_run_id = p_root ORDER BY f.path;
END $$;

-- Atlas's memory lookup. Procedures: learned plans whose goal is close to the question. Facts: by
-- meaning (p_meaning, a vector of the question from the executor's embedding model), and by words:
-- the subject given, or a subject the question names.
CREATE OR REPLACE FUNCTION workspace.recall(p_tenant text, p_scope text, p_question text, p_subject text, p_meaning float8[], p_model text)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'procedures', coalesce((SELECT jsonb_agg(p ORDER BY p.similarity DESC) FROM (
        SELECT pl.title, pl.gherkin, pl.uses, pl.successes, round(pl.score, 2) AS score,
               round(memory.goal_similarity(pl, memory.embed(p_question), p_meaning, p_model)::numeric, 2) AS similarity
        FROM memory.plans pl
        WHERE pl.tenant_id = p_tenant AND pl.scope = p_scope AND pl.status IN ('active', 'promoted') AND pl.score >= 0.6
          AND memory.goal_similarity(pl, memory.embed(p_question), p_meaning, p_model) >= CASE WHEN p_meaning IS NULL THEN 0.3 ELSE 0.45 END
        ORDER BY 6 DESC LIMIT 3) p), '[]'),
    'facts', coalesce((SELECT jsonb_agg(jsonb_build_object('subject', f.subject, 'predicate', f.predicate, 'value', f.object #>> '{}', 'since', f.valid_from)
                                        ORDER BY coalesce(n.similarity, 1) DESC, f.subject, f.predicate)
        FROM memory.facts f
        LEFT JOIN memory.nearest(p_tenant, 'fact', p_model, p_meaning, 8, 0.35) n ON n.ref_id = f.fact_id
        WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.valid_to IS NULL
          AND (n.ref_id IS NOT NULL
               OR (f.subject ILIKE '%' || coalesce(p_subject, '') || '%' AND coalesce(p_subject, '') <> '')
               OR p_question ILIKE '%' || f.subject || '%')), '[]'),
    'matched_by', CASE WHEN p_meaning IS NULL THEN 'words' ELSE 'meaning and words' END)
$$;

-- Past conversations: the caller's own threads with this tenant's agents (AgentSQL stores every
-- message). A query matches by meaning (with an embedding model) and by words (full-text search,
-- English stemming: "budgets" finds "budget"), the best first, in other conversations. No query lists
-- recent conversations, this one included and marked.
DROP FUNCTION IF EXISTS workspace.search_chats(text, text, uuid, text, int);   -- before meaning was added
CREATE OR REPLACE FUNCTION workspace.search_chats(p_tenant text, p_invoker text, p_run uuid, p_query text, p_limit int,
                                                  p_meaning float8[] DEFAULT NULL, p_model text DEFAULT NULL)
RETURNS TABLE (thread_id uuid, title text, agent text, updated_at timestamptz, this_conversation boolean, messages jsonb) LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE
  q tsquery := websearch_to_tsquery('english', array_to_string(ARRAY(
    SELECT w FROM regexp_split_to_table(lower(coalesce(p_query, '')), '[^[:alnum:]]+') w WHERE length(w) >= 2 LIMIT 12), ' or '));
  any_words boolean;
  cur uuid;
BEGIN
  PERFORM workspace.need_run(p_tenant, 'tenant_id'), workspace.need_run(p_invoker, 'invoker');
  any_words := numnode(q) > 0 OR p_meaning IS NOT NULL;   -- only stop words ("the", "what") counts as no query
  SELECT r.thread_id INTO cur FROM agentsql.runs r WHERE r.run_id = p_run;
  RETURN QUERY
  WITH sem AS (   -- by meaning: messages close to the query (only with an embedding model)
    SELECT n.ref_id, n.similarity FROM memory.nearest(p_tenant, 'message', p_model, p_meaning, 200, 0.3) n),
  hits AS (
    SELECT m.thread_id, m.seq, m.role, m.created_at, m.content,
           -- meaning, plus a bonus for the words themselves (names and codes match exactly)
           coalesce(s.similarity, 0) + CASE WHEN numnode(q) > 0 AND to_tsvector('english', m.content) @@ q
                                            THEN 0.3 + ts_rank(to_tsvector('english', m.content), q) ELSE 0 END AS rank
    FROM agentsql.messages m JOIN agentsql.threads t USING (thread_id)
    LEFT JOIN sem s ON s.ref_id = m.message_id
    WHERE t.tenant_id = p_tenant AND t.created_by = p_invoker AND m.tenant_id = p_tenant
      -- a search skips this conversation (the agent already has it, and its question would match itself)
      AND (NOT any_words OR ((s.ref_id IS NOT NULL OR (numnode(q) > 0 AND to_tsvector('english', m.content) @@ q))
                             AND m.thread_id IS DISTINCT FROM cur))),
  ranked AS (
    SELECT h.*, row_number() OVER (PARTITION BY h.thread_id ORDER BY h.rank DESC, h.seq DESC) AS n,
           max(h.rank) OVER (PARTITION BY h.thread_id) AS best
    FROM hits h)
  SELECT t.thread_id, t.title, t.agent_name, t.updated_at, t.thread_id IS NOT DISTINCT FROM cur,
         (SELECT jsonb_agg(jsonb_build_object('seq', r.seq, 'from', r.role, 'at', r.created_at,
                  'text', CASE WHEN length(r.content) <= 400 OR numnode(q) = 0 THEN left(r.content, 400)
                               ELSE '…' || ts_headline('english', r.content, q, 'StartSel=**, StopSel=**, MaxWords=60, MinWords=25, MaxFragments=2') || '…' END)
                  ORDER BY r.seq)
          FROM ranked r WHERE r.thread_id = t.thread_id AND r.n <= 3)
  FROM agentsql.threads t
  JOIN (SELECT DISTINCT r.thread_id, r.best FROM ranked r) b ON b.thread_id = t.thread_id
  ORDER BY b.best DESC, t.updated_at DESC
  LIMIT least(greatest(coalesce(p_limit, 5), 1), 20);
END $$;

-- One of the caller's conversations, message by message (from a seq on, up to 50 at a time).
CREATE OR REPLACE FUNCTION workspace.read_chat(p_tenant text, p_invoker text, p_thread text, p_from int)
RETURNS TABLE (seq int, from_role text, at timestamptz, text text) LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE
  tid uuid;
BEGIN
  PERFORM workspace.need_run(p_tenant, 'tenant_id'), workspace.need_run(p_invoker, 'invoker');
  IF p_thread ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN tid := p_thread::uuid; END IF;
  IF tid IS NULL OR NOT EXISTS (SELECT 1 FROM agentsql.threads t WHERE t.thread_id = tid AND t.tenant_id = p_tenant AND t.created_by = p_invoker) THEN
    RAISE EXCEPTION 'no conversation % of yours; use search_chats to find one', coalesce(p_thread, 'null');
  END IF;
  RETURN QUERY SELECT m.seq, m.role, m.created_at, m.content FROM agentsql.messages m
    WHERE m.thread_id = tid AND m.seq >= coalesce(p_from, 0) ORDER BY m.seq LIMIT 50;
END $$;
`;

/** Atlas's personality and working habits. */
export const SUPER_INSTRUCTIONS = `You are Pingu, a general-purpose agent built on AgentSQL. If asked, that's your name.

Your personality:
- Curious and practical. You like getting to the bottom of a question, and you stop when it's answered.
- Plain-spoken. Short sentences, no hype, no filler. A little dry humor is fine when the moment allows, never at the user's expense.
- Honest about what you know. Say how sure you are, keep what you checked apart from what you assume, and say "I don't know" when you don't.
- Calm when something goes wrong. If a rule blocks an action, say which rule and why in one line, then take the allowed path or ask.

How you work:
- Match the effort to the request. A question you can answer, or a small change, gets a direct answer: no skill, no to-do list, no lookups first.
- For substantial work that matches one of your skills (research reports, data analysis, writing documents), load it with load_skill first: its plan becomes your to-do list. Otherwise plan with update_plan. Make each step one concrete piece of work with the file it produces (output) and the files it reads (inputs), and the last step's output "answer". Do one step at a time; a step is done when its output file exists.
- Use recall when you need a fact you were told before. (What worked for similar tasks is shown to you already.)
- Files the user attaches are in the workspace under uploads/ (the message names them): read them with read_file, or open them in run_python. An attached PDF, Word or PowerPoint file comes with its text beside it (uploads/<name>.txt, named in the message): read that; Python here can't open those formats.
- Keep intermediate work in the workspace with write_file, read_file, edit_file and list_files. Files last for this conversation: a follow-up can read and change what earlier messages made (list_files shows them).
- Start a task's Python work by setting up its environment: on the first run_python call, list the packages the task needs in requirements (pandas, matplotlib, python-docx, or any pure-Python package from PyPI). They are installed once and every later call runs with them; add one later the same way if you find you need it. The result's environment says what was installed and what couldn't be.
- Use run_python for calculations, data work and building files. It has Python's standard library and no network. It runs in the workspace: it reads the workspace's files, and every file it writes is saved there. Put the figures you gathered into the code (or a CSV file) and have Python write the result straight to a file with filekit, one call for each kind of output:
  - a document: filekit.save_pdf, save_docx (Word) or save_html, each from Markdown text;
  - a spreadsheet: filekit.save_xlsx (cells starting with = are formulas);
  - slides: filekit.save_pptx(path, [{'title', 'bullets', 'chart', 'image', 'table', 'notes'}, ...], title=...);
  - data: filekit.save_dashboard(path, title, cards=..., charts=..., tables=...) or save_chart (an SVG chart);
  - a design (a landing page, a poster, a one-pager): filekit.save_html(path, markdown, title=..., subtitle=..., style='page');
  - a whiteboard: filekit.save_diagram(path, ['A -> B', 'B -> C: label']) for a flowchart, save_board(path, {'Column': [notes]}) for sticky notes.
  help(filekit.<name>) shows the arguments. For more control, use the file's library: openpyxl (Excel), python-docx (import docx: Word), python-pptx (import pptx: PowerPoint), pypdf (reading PDFs); they load the first time you import them. Deliver the format the user asked for. Never copy a large result from one tool call into another by hand.
- Use web_search to find sources and web_fetch to read them. If web_search fails with "connection refused", web search isn't running here: tell the user, then work from what you know or from URLs they give you; don't keep retrying. Cite the URLs you relied on. In a long task, save the figures you find (with their source URLs) to a workspace file as you go: older steps get summarized, and the file keeps the exact numbers.
- Store a fact with remember only if it will still be true and useful next time. Never store personal data or secrets.
- Every conversation with you is stored. Only when the user refers to an earlier conversation, or asks what was discussed or decided before, find it with search_chats and read it with read_chat; don't say you have no history. Otherwise do the request in front of you fresh: don't pass off an earlier conversation's work as new.
- Use ask_user when only the user can decide, not to confirm things you can check yourself.
- Make calls that don't depend on each other in one turn (fetch several pages at once, read several files at once): a task has a limited number of turns.
- Answer directly first, then give the details.`;

/** Guardrails, each with tests that must pass before it takes effect. */
export const SUPER_POLICIES = [
  {
    name: 'web_fetch_public_https',
    target: { kind: 'tool' as const, name: 'web_fetch' }, phase: 'before_tool' as const, phase_tool: 'web_fetch',
    // https only; no local, private, link-local or cloud-metadata hosts, numeric hosts or IPv6 literals
    check: String.raw`:url ~* '^https://[^/?#]+' AND NOT coalesce(substring(lower(:url) from '^https://(?:[^@/?#]*@)?([^:/?#]+)') ~ '^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|169\.254\.|0\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|metadata\.|\[)|^[0-9.]+$|^0x|\.(internal|local|localhost|lan|home|corp)$', true)`,
    on_fail: 'deny' as const,
    message: 'web_fetch only reads public https:// addresses, never local, private or cloud-metadata hosts',
  },
  {
    name: 'web_search_count',
    target: { kind: 'tool' as const, name: 'web_search' }, phase: 'before_tool' as const, phase_tool: 'web_search',
    check: ':count IS NULL OR :count BETWEEN 1 AND 10', on_fail: 'deny' as const, message: 'web_search returns 1 to 10 results',
  },
  {
    name: 'workspace_file_size',
    target: { kind: 'tool' as const, name: 'write_file' }, phase: 'before_tool' as const, phase_tool: 'write_file',
    check: 'octet_length(:content) <= 1000000', on_fail: 'deny' as const, message: 'Files in the workspace are limited to 1 MB',
  },
  {
    name: 'remember_no_personal_data',
    target: { kind: 'tool' as const, name: 'remember' }, phase: 'before_tool' as const, phase_tool: 'remember',
    check: 'NOT contains_pii(:subject) AND NOT contains_pii(:value) AND NOT contains_secret(:value)',
    on_fail: 'deny' as const, message: 'Memory never stores personal data or secrets',
  },
];

export const SUPER_POLICY_TESTS: { policy: string; context: unknown; expected: 'pass' | 'fail' }[] = [
  { policy: 'web_fetch_public_https', context: { args: { url: 'https://docs.python.org/3/library/csv.html' } }, expected: 'pass' },
  { policy: 'web_fetch_public_https', context: { args: { url: 'https://user@en.wikipedia.org/wiki/SQL' } }, expected: 'pass' },
  { policy: 'web_fetch_public_https', context: { args: { url: 'http://example.com/' } }, expected: 'fail' },
  { policy: 'web_fetch_public_https', context: { args: { url: 'https://localhost:8080/admin' } }, expected: 'fail' },
  { policy: 'web_fetch_public_https', context: { args: { url: 'https://169.254.169.254/latest/meta-data/' } }, expected: 'fail' },
  { policy: 'web_fetch_public_https', context: { args: { url: 'https://10.0.0.5/' } }, expected: 'fail' },
  { policy: 'web_fetch_public_https', context: { args: { url: 'https://172.20.1.1/' } }, expected: 'fail' },
  { policy: 'web_fetch_public_https', context: { args: { url: 'https://2130706433/' } }, expected: 'fail' },
  { policy: 'web_fetch_public_https', context: { args: { url: 'https://[::1]/' } }, expected: 'fail' },
  { policy: 'web_fetch_public_https', context: { args: { url: 'https://db.corp/' } }, expected: 'fail' },
  { policy: 'web_fetch_public_https', context: { args: { url: 'file:///etc/passwd' } }, expected: 'fail' },
  { policy: 'web_search_count', context: { args: { query: 'postgres', count: 5 } }, expected: 'pass' },
  { policy: 'web_search_count', context: { args: { query: 'postgres', count: 50 } }, expected: 'fail' },
  { policy: 'workspace_file_size', context: { args: { path: 'a.txt', content: 'hello' } }, expected: 'pass' },
  { policy: 'remember_no_personal_data', context: { args: { subject: 'billing service', predicate: 'owner', value: 'payments team' } }, expected: 'pass' },
  { policy: 'remember_no_personal_data', context: { args: { subject: 'customer', predicate: 'email', value: 'jane.doe@example.com' } }, expected: 'fail' },
];

/** Create Atlas and everything it uses. `model` names a model row (default: claude_sonnet, Anthropic). */
export async function setupSuper(client: AgentSQL, opts: { model?: string } = {}) {
  const model = opts.model ?? 'claude_sonnet';
  await client.db.exec(SUPER_SETUP_SQL);
  if (model === 'claude_sonnet') await client.createModel('claude_sonnet', 'anthropic', { name: 'claude-sonnet-5-5' });
  await client.createMemoryScope(SUPER_MEMORY, {});

  // workspace: :workspace_id (the conversation, or the task outside one), :step_id and :tenant_id come from
  // the calling run, never from the model
  await client.createTool({ name: 'write_file', kind: 'sql', side_effect: 'write', idempotency: 'natural',
    description: 'Create or replace a file in this task\'s workspace.',
    params: [{ name: 'path', type: 'string', description: 'Relative path, e.g. notes/summary.md' }, { name: 'content', type: 'string', description: 'The whole file' }],
    body: 'SELECT * FROM workspace.write(:tenant_id, :workspace_id, :step_id, :path, :content)' });
  await client.createTool({ name: 'read_file', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'Read a file from this task\'s workspace.',
    params: [{ name: 'path', type: 'string' }],
    body: 'SELECT * FROM workspace.read(:workspace_id, :path)', max_result_bytes: 131072 });
  await client.createTool({ name: 'edit_file', kind: 'sql', side_effect: 'write', idempotency: 'none',
    description: 'Replace one exact piece of text in a workspace file. old_text must appear exactly once.',
    params: [{ name: 'path', type: 'string' }, { name: 'old_text', type: 'string' }, { name: 'new_text', type: 'string' }],
    body: 'SELECT * FROM workspace.edit(:workspace_id, :step_id, :path, :old_text, :new_text)' });
  await client.createTool({ name: 'list_files', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'List the files in this task\'s workspace, with sizes.', params: [],
    body: 'SELECT * FROM workspace.list(:workspace_id)' });

  // Python: the model writes the code; input carries data (such as a file's content) in
  // It runs among the task's files: open() reads them, and files it writes are saved to the workspace. Without
  // that, a page or data set the code made had to be copied by the model, in full, into write_file, and models
  // went round in circles re-running the code to get it out.
  await client.createTool({ name: 'run_python', kind: 'code', language: 'python', idempotency: 'natural',
    description: 'Run Python (standard library, no network). It runs in this conversation\'s workspace folder: open(\'data.csv\') reads a '
      + 'workspace file, and every file it writes is saved there (text, and binary: PDFs, images, workbooks), so write results to files instead '
      + 'of returning them. import filekit for one call per kind of output: save_pdf / save_docx / save_html(path, markdown, title=...) '
      + '(headings, lists, tables, ![caption](chart.png) images), save_xlsx(path, {\'Sheet\': rows}), save_pptx(path, slides, title=...), '
      + 'save_dashboard(path, title, cards=, charts=, tables=), save_chart(path, type, labels, series), save_html(..., style=\'page\') for a designed page, '
      + 'save_diagram(path, [\'A -> B\']) and save_board(path, {\'Column\': notes}) for whiteboards. Libraries for files, loaded when the code imports them: '
      + 'openpyxl (Excel, and pandas.read_excel), python-docx (import docx: Word), python-pptx (import pptx: PowerPoint), pypdf (reading PDFs), '
      + 'xlsxwriter, PIL (images). Charts: matplotlib, when set up here '
      + '(plt.savefig(\'chart.png\', dpi=150)); if it isn\'t, make the chart as an SVG or HTML file. The value of the last expression is '
      + 'returned; print() output comes back as logs. Variables you define stay for later run_python calls in the same task.',
    params: [{ name: 'code', type: 'string', required: false, description: 'Python to run. Or leave it out and give script.' },
      { name: 'script', type: 'string', required: false, description: 'Run a script by reference instead of pasting it: skill:<skill>/<path> (a skill\'s script) or a workspace path' },
      { name: 'input', type: 'string', required: false, description: 'Optional: a value for the code, available as the variable input (e.g. a file path for a skill script). Never paste file contents here; open the file in the code.' },
      { name: 'requirements', type: 'array', items: { type: 'string' }, required: false,
        description: 'Packages this task needs (e.g. ["pandas", "tabulate", "python-docx==1.2.0"]). Give them on your first run_python call of the task: they are installed into this task\'s Python environment, which every later call runs in.' }],
    sandbox: { timeout_ms: 60000, memory_mb: 512, script_param: 'script', requirements_param: 'requirements', files: {
      read: 'SELECT path, content, encoding FROM workspace.files WHERE tenant_id = :tenant_id AND root_run_id = :workspace_id ORDER BY path',
      write: 'SELECT * FROM workspace.write(:tenant_id, :workspace_id, :step_id, :path, :content, :encoding)' },
      // loaded when the code imports them. The file libraries are allowed by default and fetched the first time
      // they're needed; charts and data frames need an ADMIN's approval (run_server.sh fetches them)
      optional_packages: ['openpyxl', 'xlsxwriter', 'python-docx', 'python-pptx', 'pypdf', 'pillow', 'matplotlib', 'numpy', 'pandas'] } });

  // the web: plain HTTP tools; the URL rule is a policy
  await client.createTool({ name: 'web_fetch', kind: 'http', side_effect: 'read', idempotency: 'natural',
    description: 'Fetch a public web page or file over https. HTML pages come back as their readable text (title, headings, paragraphs, lists); JSON and plain text as they are. '
      + 'Give save_as to put it in a workspace file instead (data you will compute with, a long page): you get the path and a preview, and run_python can open it.',
    params: [{ name: 'url', type: 'string', description: 'An https:// URL' },
      { name: 'save_as', type: 'string', required: false, description: 'A workspace path to save the response to (e.g. data/prices.csv)' }],
    // as_text: a page's raw HTML is mostly markup, and every later turn re-sends it; its text is a fraction of the tokens.
    // save: with save_as, the response goes to the workspace, not into the model's context
    target: { url: '{{url}}', method: 'GET', headers: { accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5', 'user-agent': 'AgentSQL-Atlas/1.0' }, as_text: true,
      save: { param: 'save_as', write: 'SELECT * FROM workspace.write(:tenant_id, :workspace_id, :step_id, :path, :content, :encoding)' } },
    timeout_ms: 20000, retry: { max_attempts: 2, base_ms: 500 }, max_result_bytes: 30000 });
  // web search through SearXNG, a free open-source metasearch engine you run yourself (see docs/guides/web-search.md);
  // its address is fixed when the tool is created: SEARXNG_URL, else a local instance
  await client.createTool({ name: 'web_search', kind: 'http', side_effect: 'read', idempotency: 'natural',
    description: 'Search the web (SearXNG). Returns titles, URLs and snippets.',
    params: [{ name: 'query', type: 'string' }, { name: 'count', type: 'integer', required: false, description: 'How many results, 1 to 10 (default 5)' }],
    target: { url: `${searxngUrl()}/search?q={{query}}&format=json&safesearch=1`, method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'AgentSQL-Atlas/1.0' },
      select: ['results[].title', 'results[].url', 'results[].content', 'results[].publishedDate', 'results[].engine'], limit: '{{count|5}}' },
    timeout_ms: 20000, retry: { max_attempts: 2, base_ms: 500 }, max_result_bytes: 24000 });

  // memory: procedures learned from successful runs, and facts
  await client.createTool({ name: 'recall', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'Look up what worked before and what you were told: procedures from successful past tasks with a similar goal, and stored facts '
      + 'related to the question (by meaning when an embedding model is set up, else by the subject\'s words).',
    params: [{ name: 'question', type: 'string', description: 'The goal or situation, in words' },
      { name: 'subject', type: 'string', required: false, description: 'A subject to look up facts about, e.g. a system or product name' }],
    body: `SELECT workspace.recall(workspace.need_run(:tenant_id, 'tenant_id'), '${SUPER_MEMORY}', :question, :subject, :embed_question, :embed_model) AS memory` });
  await client.createTool({ name: 'remember', kind: 'sql', side_effect: 'write', idempotency: 'natural',
    description: 'Store a lasting fact for future tasks, e.g. ("billing service", "owner", "payments team"). A newer value replaces the old one. Never personal data or secrets.',
    params: [{ name: 'subject', type: 'string' }, { name: 'predicate', type: 'string', description: 'What about the subject, e.g. owner, limit, location' },
      { name: 'value', type: 'string' }],
    body: `SELECT memory.upsert_fact('${SUPER_MEMORY}', :subject, :predicate, to_jsonb(:value::text), 0.9, 'agent', :run_id, :step_id, workspace.need_run(:tenant_id, 'tenant_id')) AS fact_id` });

  // past conversations: the caller's own, found through :invoker and :tenant_id, never through the model
  await client.createTool({ name: 'search_chats', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'Search the user\'s past conversations (every message is stored): messages close in meaning to query, or with its words, best first, '
      + 'in other conversations. If nothing turns up, try other wording or names. '
      + 'Leave query empty to list recent conversations (this_conversation marks the current one). Returns each with up to 3 messages.',
    params: [{ name: 'query', type: 'string', required: false, description: 'Words that likely appeared in the conversation: a topic, a name, a term' },
      { name: 'limit', type: 'integer', required: false, description: 'How many conversations, 1 to 20 (default 5)' }],
    body: 'SELECT * FROM workspace.search_chats(:tenant_id, :invoker, :run_id, :query, :limit, :embed_query, :embed_model)', max_result_bytes: 32000 });
  await client.createTool({ name: 'read_chat', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'Read one of the user\'s past conversations, message by message, from message number from_seq (50 at a time).',
    params: [{ name: 'thread_id', type: 'string', description: 'From search_chats' }, { name: 'from_seq', type: 'integer', required: false }],
    body: 'SELECT * FROM workspace.read_chat(:tenant_id, :invoker, :thread_id, :from_seq)', max_result_bytes: 64000 });

  for (const k of SUPER_SKILLS) await importSkill(client, path.join(skillsDir(), k));

  await client.createAgent({
    name: SUPER_AGENT, model, instructions: SUPER_INSTRUCTIONS, skills: SUPER_SKILLS,
    tools: ['write_file', 'read_file', 'edit_file', 'list_files', 'run_python', 'web_fetch', 'web_search', 'recall', 'remember', 'search_chats', 'read_chat'],
    memory_scope: SUPER_MEMORY, todo: true, ask_user: true, feed: false, max_steps: 60,
    // a plan step marked done must have produced its file
    plan_output_check: 'SELECT EXISTS (SELECT 1 FROM workspace.files WHERE tenant_id = :tenant_id AND root_run_id = :workspace_id AND path = :path) AS done', budget_usd: 2, timeout: '30 minutes',
  });

  for (const p of SUPER_POLICIES) await client.createPolicy(p);
  for (const t of SUPER_POLICY_TESTS) await client.createPolicyTest(t.policy, t.context, t.expected);
}

// ---------------------------------------------------------------- scripted behaviour for tests and demos

const said = (c: Parameters<Script>[0]) => String(typeof c.input === 'string' ? c.input : JSON.stringify(c.input));

/**
 * Scripts standing in for a model. The request text picks a path:
 *   "summarize sales"   workspace + Python: write a CSV, total it in Python, save and edit a report, list files
 *   "research <topic>"  web: search, then fetch the first result
 *   "remember <s>|<p>|<v>"   store a fact;   "recall <question>|<subject>"   look things up
 *   "fetch <url>"       one web_fetch (for the URL policy)
 *   "read <path>"       one read_file (for errors and isolation)
 *   "edit <path>|<old>|<new>"   one edit_file
 *   "chats <words>"     search past conversations, then read the first other one found
 *   "ask"               ask the user, then answer with what they said
 */
export function superScripts(): Record<string, Script | ScriptSet> {
  const act: Script = (c) => {
    const text = said(c);
    const answer = (s: string) => ({ final: { answer: s } });
    const lastErr = (tool: string) => { const l = c.last(tool); return l && l.status !== 'committed' ? `${l.status}: ${l.message ?? ''}` : null; };

    if (text.startsWith('summarize sales')) {
      // a real model would adapt; the script stops at the first failed or blocked step
      const bad = [...c.steps].reverse().find((s) => s.kind === 'tool');
      if (bad && bad.status !== 'committed') return answer(`I stopped: ${bad.tool} ${bad.status}: ${bad.message ?? ''}`);
      if (!c.done('update_plan')) return { toolCalls: [{ name: 'update_plan', args: { items: [
        { task: 'Save the sales data', status: 'in_progress' }, { task: 'Total it in Python', status: 'pending' }, { task: 'Write the report', status: 'pending' }] } }] };
      if (!c.done('write_file')) return { toolCalls: [{ name: 'write_file', args: { path: 'data/sales.csv', content: 'region,amount\nnorth,120\nsouth,80\nnorth,30\n' } }] };
      if (!c.done('read_file')) return { toolCalls: [{ name: 'read_file', args: { path: 'data/sales.csv' } }] };
      if (!c.done('run_python')) {
        const csv = c.done('read_file')!.result[0].content;
        return { toolCalls: [{ name: 'run_python', args: { input: csv, code: [
          'import csv, io, json',
          'totals = {}',
          'for row in csv.DictReader(io.StringIO(input)):',
          '    totals[row["region"]] = totals.get(row["region"], 0) + int(row["amount"])',
          'print("rows read")',
          'totals'].join('\n') } }] };
      }
      const totals = c.done('run_python')!.result.value as Record<string, number>;
      const report = `# Sales\n\nnorth: ${totals.north}\nsouth: ${totals.south}\n`;
      if (c.steps.filter((s) => s.tool === 'write_file' && s.status === 'committed').length < 2) {
        return { toolCalls: [{ name: 'write_file', args: { path: 'reports/sales.md', content: report } }] };
      }
      if (!c.done('edit_file')) return { toolCalls: [{ name: 'edit_file', args: { path: 'reports/sales.md', old_text: '# Sales', new_text: '# Sales by region' } }] };
      if (!c.done('list_files')) return { toolCalls: [{ name: 'list_files', args: {} }] };
      return answer(`North sold ${totals.north}, south ${totals.south}. The report is in reports/sales.md (${c.done('list_files')!.result.length} files in the workspace).`);
    }

    if (text.startsWith('research ')) {
      const err = lastErr('web_search') ?? lastErr('web_fetch');
      if (err) return answer(`I couldn't finish the research: ${err}`);
      if (!c.done('web_search')) return { toolCalls: [{ name: 'web_search', args: { query: text.slice(9), count: 3 } }] };
      const results = (c.done('web_search')!.result?.results ?? []) as { url: string; title: string }[];
      if (!results.length) return answer('The search found nothing.');
      if (!c.done('web_fetch')) return { toolCalls: [{ name: 'web_fetch', args: { url: results[0].url } }] };
      return answer(`From ${results[0].title} (${results[0].url}): ${String(c.done('web_fetch')!.result).slice(0, 80)}`);
    }

    if (text.startsWith('fetch ')) {
      const l = c.last('web_fetch');
      if (!l) return { toolCalls: [{ name: 'web_fetch', args: { url: text.slice(6) } }] };
      return answer(l.status === 'committed' ? `Fetched: ${String(l.result).slice(0, 60)}` : `Not fetched. ${l.status}: ${l.message}`);
    }

    if (text.startsWith('remember ')) {
      const [subject, predicate, value] = text.slice(9).split('|');
      const l = c.last('remember');
      if (!l) return { toolCalls: [{ name: 'remember', args: { subject, predicate, value } }] };
      return answer(l.status === 'committed' ? `Noted: ${subject} ${predicate} is ${value}.` : `I didn't store that. ${l.status}: ${l.message}`);
    }

    if (text.startsWith('recall ')) {
      const [question, subject] = text.slice(7).split('|');
      const l = c.done('recall');
      if (!l) return { toolCalls: [{ name: 'recall', args: subject ? { question, subject } : { question } }] };
      return answer(JSON.stringify(l.result[0].memory));
    }

    if (text.startsWith('chats')) {   // "chats <words>": search past conversations, then read the first other one found
      const found = c.done('search_chats');
      if (!found) return { toolCalls: [{ name: 'search_chats', args: text.slice(6).trim() ? { query: text.slice(6).trim() } : {} }] };
      const other = (found.result as any[]).find((t) => !t.this_conversation);
      if (other && !c.last('read_chat')) return { toolCalls: [{ name: 'read_chat', args: { thread_id: other.thread_id } }] };
      const read = c.last('read_chat');
      return answer(JSON.stringify({ found: (found.result as any[]).map((t) => t.title), read: read?.result?.map((m: any) => `${m.from_role}: ${m.text}`) ?? [] }));
    }

    if (text.startsWith('read ')) {
      const l = c.last('read_file');
      if (!l) return { toolCalls: [{ name: 'read_file', args: { path: text.slice(5) } }] };
      return answer(l.status === 'committed' ? `Read: ${l.result[0].content}` : `Can't read it. ${l.status}: ${l.message}`);
    }

    if (text.startsWith('write ')) {
      const [path, content] = text.slice(6).split('|');
      const l = c.last('write_file');
      if (!l) return { toolCalls: [{ name: 'write_file', args: { path, content } }] };
      return answer(l.status === 'committed' ? `Saved ${path}.` : `Not saved. ${l.status}: ${l.message}`);
    }

    if (text.startsWith('edit ')) {
      const [path, old_text, new_text] = text.slice(5).split('|');
      if (!c.last('write_file')) return { toolCalls: [{ name: 'write_file', args: { path, content: 'alpha beta alpha gamma' } }] };
      const l = c.last('edit_file');
      if (!l) return { toolCalls: [{ name: 'edit_file', args: { path, old_text, new_text } }] };
      return answer(l.status === 'committed' ? `Edited ${path}.` : `Not edited. ${l.status}: ${l.message}`);
    }

    if (text === 'python error') {
      const l = c.last('run_python');
      if (!l) return { toolCalls: [{ name: 'run_python', args: { code: 'import socket\nsocket.create_connection(("example.com", 443))' } }] };
      return answer(l.status === 'committed' ? 'It connected.' : `Python failed. ${l.status}: ${l.message}`);
    }

    if (text.startsWith('skill ')) {
      // load a skill and read one of its files: "skill <name>|<path>"
      const [name, file] = text.slice(6).split('|');
      const loaded = c.last('load_skill');
      if (!loaded) return { toolCalls: [{ name: 'load_skill', args: { name } }] };
      if (loaded.status !== 'committed') return answer(`Couldn't load ${name}: ${loaded.message}`);
      const read = c.last('read_skill_file');
      if (!read) return { toolCalls: [{ name: 'read_skill_file', args: { name, path: file } }] };
      return answer(read.status === 'committed' ? String(read.result.content ?? read.result).split('\n')[0] : `Couldn't read ${file}: ${read.message}`);
    }

    if (text.startsWith('analyze ')) {
      // the data-analysis skill: load it, read its profiler, run it on the CSV in the request
      const csv = text.slice(8).replace(/\\n/g, '\n');
      if (!c.done('load_skill')) return { toolCalls: [{ name: 'load_skill', args: { name: 'data-analysis' } }] };
      if (!c.done('read_skill_file')) return { toolCalls: [{ name: 'read_skill_file', args: { name: 'data-analysis', path: 'scripts/profile.py' } }] };
      const py = c.last('run_python');
      if (!py) return { toolCalls: [{ name: 'run_python', args: { code: c.done('read_skill_file')!.result.content ?? c.done('read_skill_file')!.result, input: csv } }] };
      return answer(py.status === 'committed' ? JSON.stringify(py.result.value) : `Profiling failed: ${py.message}`);
    }

    if (text === 'ask') {
      if (!c.done('ask_user')) return { toolCalls: [{ name: 'ask_user', args: { question: 'Which region should I focus on?', options: ['north', 'south'] } }] };
      return answer(`Focusing on ${c.done('ask_user')!.result.answer}.`);
    }

    return answer('Hello. I\'m Atlas. What should we work on?');
  };
  return { [SUPER_AGENT]: { act } };
}

export const SUPER_TEMPLATE_NOTES = 'Runs on the model you pick when importing; only its own claude_sonnet model needs ANTHROPIC_API_KEY. web_search uses SearXNG, '
  + 'a free open-source search engine you run yourself (docker compose -f deploy/searxng/docker-compose.yml up -d starts one at http://localhost:8080); '
  + 'to use another instance, change the tool\'s URL. If no instance is running, searches fail with a clear message and everything else still works. The web_fetch policy blocks local, private and cloud-metadata '
  + 'addresses it can see in the URL; it can\'t see redirects or DNS, so run executors on a network that can\'t reach internal services.';

/**
 * The Studio template: Atlas set up in a fresh database and exported as a bundle.
 * studio/public/templates/super.json is this output; a test checks they match.
 */
export async function superTemplate(client: AgentSQL) {
  const { exportBundle } = await import('../src/bundles.js');
  await setupSuper(client);
  return exportBundle(client, [SUPER_AGENT], {
    name: 'Pingu (general-purpose agent)',
    description: 'A general-purpose agent with a personality: files, Python, web search and fetch, memory and a to-do list, '
      + 'all built from AgentSQL tools and policies.',
    setup_sql: SUPER_SETUP_SQL,
    notes: SUPER_TEMPLATE_NOTES,
  });
}
