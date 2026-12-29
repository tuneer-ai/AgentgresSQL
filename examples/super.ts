/**
 * Pingu (called Atlas in earlier versions), the super agent: a general-purpose agent built only from Agentgres primitives.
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
import path from 'node:path';
import type { AgentSQL } from '../src/client.js';
import { importSkill } from '../src/skills.js';
import type { Script, ScriptSet } from '../src/models.js';
import { skillsDir } from './skills-dir.js';

export const SUPER_AGENT = 'super_agent';
export const SUPER_MEMORY = 'super_memory';
/** Skills Pingu can load when a task matches (examples/skills/<name>). */
export const SUPER_SKILLS = ['research-report', 'data-analysis', 'write-document'];
/** Agentgres's app builder, which Pingu hands app work to: apps, trackers and screens in Agentgres, and apps over connections. */
export const APP_BUILDER = 'app_builder';
export const APP_BUILDER_SKILLS = ['build-app', 'build-ui'];

/** Where web_search sends queries: a SearXNG instance with JSON output on (deploy/searxng). No trailing slash. */
export const searxngUrl = () => (process.env.SEARXNG_URL ?? 'http://localhost:8080').replace(/\/+$/, '');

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
-- every file in the context graph: who wrote it (the step), or which conversation it was attached to
CREATE OR REPLACE FUNCTION workspace.graph_on_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_regprocedure('memory.graph_file(text,uuid,text,uuid)') IS NOT NULL THEN
    BEGIN
      PERFORM memory.graph_file(NEW.tenant_id, NEW.root_run_id, NEW.path, NEW.step_id);
      PERFORM memory.file_rests_on(NEW.tenant_id, NEW.root_run_id, NEW.path, NEW.step_id, CASE WHEN NEW.encoding = 'utf8' THEN NEW.content END);
    EXCEPTION WHEN OTHERS THEN RAISE WARNING 'context graph: file %: %', NEW.path, SQLERRM; END;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS graph_file ON workspace.files;
CREATE TRIGGER graph_file AFTER INSERT OR UPDATE OF step_id, content ON workspace.files FOR EACH ROW EXECUTE FUNCTION workspace.graph_on_file();
-- Large files keep their bytes in the executor's file store (a folder, or S3: AGENTSQL_FILE_STORE), not here: the
-- row has the path, size, checksum and blob_key (where the bytes are), and content holds only a preview (the start
-- of a text file). The executor and Studio read and write the store; SQL never does.
ALTER TABLE workspace.files ADD COLUMN IF NOT EXISTS blob_key text;
ALTER TABLE workspace.files ADD COLUMN IF NOT EXISTS blob_bytes bigint;
ALTER TABLE workspace.files ADD COLUMN IF NOT EXISTS sha256 text;
-- the path the agent asked for, when the file was given another (outputs/, or a free name): so writing it again in
-- the same task updates the same file
ALTER TABLE workspace.files ADD COLUMN IF NOT EXISTS asked_path text;
-- the size of a file as the person downloads it
CREATE OR REPLACE FUNCTION workspace.size(f workspace.files) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN f.blob_key IS NOT NULL THEN f.blob_bytes::int
              WHEN f.encoding = 'base64' THEN octet_length(decode(f.content, 'base64')) ELSE octet_length(f.content) END
$$;

-- SQL tools get the calling run's IDs from the executor (Agentgres after Nov 23, 2026). An older
-- executor leaves them empty; say so instead of failing on a NOT NULL column.
CREATE OR REPLACE FUNCTION workspace.need_run(p_value text, p_name text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p_value IS NULL THEN
    RAISE EXCEPTION 'the executor running this agent is out of date: it did not pass :% to SQL tools. Update Agentgres where the executor runs (git pull && npm run build) and restart it.', p_name;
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

-- Where an agent's file goes. Attachments are under uploads/ (Studio puts them there, each under a name of its own)
-- and agents don't change them; everything an agent writes goes under outputs/, except its working files (chunks,
-- drafts, notes) under work/, which stay where they say and aren't shown as results. A file is never overwritten by a
-- later task: one made by an earlier message, or an attachment, keeps its name, and the new file gets the next free
-- one (report.docx, report-2.docx, …). Within one task (a message and its sub-runs), writing a file again updates
-- the one the task made, under the name it got. Writes without a step (Studio's own) go where they say.
CREATE OR REPLACE FUNCTION workspace.place_wanted(p_path text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_path LIKE 'outputs/%' OR p_path LIKE 'work/%' THEN p_path WHEN p_path LIKE 'uploads/%' THEN 'outputs/' || substr(p_path, 9) ELSE 'outputs/' || p_path END
$$;

CREATE OR REPLACE FUNCTION workspace.place(p_root uuid, p_step uuid, p_path text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE want text; task uuid; got text; base text; ext text; i int := 1; owner uuid;
BEGIN
  IF p_step IS NULL THEN RETURN p_path; END IF;
  want := workspace.place_wanted(p_path);
  PERFORM workspace.check_path(want);
  SELECT coalesce(r.root_run_id, r.run_id) INTO task FROM agentsql.steps s JOIN agentsql.runs r ON r.run_id = s.run_id WHERE s.step_id = p_step;
  -- the same task asked for this path before: the file it got
  SELECT f.path INTO got FROM workspace.files f JOIN agentsql.steps s ON s.step_id = f.step_id JOIN agentsql.runs r ON r.run_id = s.run_id
   WHERE f.root_run_id = p_root AND coalesce(f.asked_path, f.path) = want AND coalesce(r.root_run_id, r.run_id) = task
   ORDER BY f.updated_at DESC LIMIT 1;
  IF got IS NOT NULL THEN RETURN got; END IF;
  -- free, or this task's own: that name; otherwise the next free one
  got := want;
  LOOP
    SELECT coalesce(r.root_run_id, r.run_id) INTO owner FROM workspace.files f
      LEFT JOIN agentsql.steps s ON s.step_id = f.step_id LEFT JOIN agentsql.runs r ON r.run_id = s.run_id
     WHERE f.root_run_id = p_root AND f.path = got;
    IF NOT FOUND OR owner = task THEN RETURN got; END IF;
    i := i + 1;
    IF i > 999 THEN RAISE EXCEPTION 'too many files named %', want; END IF;
    base := regexp_replace(want, '(\.[A-Za-z0-9]{1,8})$', '');
    ext := substr(want, length(base) + 1);
    got := base || '-' || i || ext;
  END LOOP;
END $$;

-- p_encoding: 'utf8' (text) or 'base64' (a binary file's bytes, from code). The five-argument version came first;
-- with both, a five-argument call would be ambiguous.
DROP FUNCTION IF EXISTS workspace.write(text, uuid, uuid, text, text);
CREATE OR REPLACE FUNCTION workspace.write(p_tenant text, p_root uuid, p_step uuid, p_path text, p_content text, p_encoding text DEFAULT 'utf8')
RETURNS TABLE (path text, bytes int) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE total bigint; enc text := coalesce(p_encoding, 'utf8'); n int; lim int; dest text;
BEGIN
  PERFORM workspace.need_run(p_tenant, 'tenant_id'), workspace.need_run(p_root::text, 'root_run_id');
  PERFORM workspace.check_path(p_path);
  dest := workspace.place(p_root, p_step, p_path);
  IF enc NOT IN ('utf8', 'base64') THEN RAISE EXCEPTION 'encoding must be utf8 or base64, not %', enc; END IF;
  n := CASE WHEN enc = 'base64' THEN octet_length(decode(coalesce(p_content, ''), 'base64')) ELSE octet_length(coalesce(p_content, '')) END;
  lim := CASE WHEN enc = 'base64' THEN 10000000 ELSE 1000000 END;
  IF n > lim THEN
    RAISE EXCEPTION 'file too large: % bytes (the limit is %)', n, to_char(lim, 'FM9,999,999,999');
  END IF;
  SELECT coalesce(sum(octet_length(f.content)), 0) INTO total FROM workspace.files f WHERE f.root_run_id = p_root AND f.path <> dest;
  IF total + octet_length(coalesce(p_content, '')) > 40000000 THEN
    RAISE EXCEPTION 'workspace full: this conversation''s files would exceed 40 MB';
  END IF;
  INSERT INTO workspace.files AS f (tenant_id, root_run_id, path, content, step_id, encoding, asked_path)
  VALUES (p_tenant, p_root, dest, coalesce(p_content, ''), p_step, enc, CASE WHEN p_step IS NOT NULL THEN workspace.place_wanted(p_path) END)
  ON CONFLICT (root_run_id, path) DO UPDATE SET content = EXCLUDED.content, step_id = EXCLUDED.step_id, encoding = EXCLUDED.encoding,
    blob_key = NULL, blob_bytes = NULL, sha256 = NULL, asked_path = EXCLUDED.asked_path, updated_at = clock_timestamp();
  RETURN QUERY SELECT dest, n;
END $$;

-- A large file whose bytes the executor (or Studio) has put in the file store: recorded here with where they are.
-- Up to 1 GB a file and 10 GB a workspace.
CREATE OR REPLACE FUNCTION workspace.write_ref(p_tenant text, p_root uuid, p_step uuid, p_path text, p_blob_key text, p_bytes bigint,
                                               p_sha256 text, p_encoding text, p_preview text)
RETURNS TABLE (path text, bytes bigint) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE total bigint; enc text := coalesce(p_encoding, 'utf8'); dest text;
BEGIN
  PERFORM workspace.need_run(p_tenant, 'tenant_id'), workspace.need_run(p_root::text, 'root_run_id');
  PERFORM workspace.check_path(p_path);
  dest := workspace.place(p_root, p_step, p_path);
  IF enc NOT IN ('utf8', 'base64') THEN RAISE EXCEPTION 'encoding must be utf8 or base64, not %', enc; END IF;
  IF coalesce(p_blob_key, '') = '' OR p_bytes IS NULL OR p_bytes < 0 THEN RAISE EXCEPTION 'a stored file needs its key and size'; END IF;
  IF p_bytes > 1000000000 THEN RAISE EXCEPTION 'file too large: % bytes (the limit is 1 GB)', p_bytes; END IF;
  SELECT coalesce(sum(workspace.size(f)), 0) INTO total FROM workspace.files f WHERE f.root_run_id = p_root AND f.path <> dest;
  IF total + p_bytes > 10000000000 THEN RAISE EXCEPTION 'workspace full: this conversation''s files would exceed 10 GB'; END IF;
  INSERT INTO workspace.files AS f (tenant_id, root_run_id, path, content, step_id, encoding, blob_key, blob_bytes, sha256, asked_path)
  VALUES (p_tenant, p_root, dest, left(coalesce(p_preview, ''), 20000), p_step, enc, p_blob_key, p_bytes, p_sha256,
          CASE WHEN p_step IS NOT NULL THEN workspace.place_wanted(p_path) END)
  ON CONFLICT (root_run_id, path) DO UPDATE SET content = EXCLUDED.content, step_id = EXCLUDED.step_id, encoding = EXCLUDED.encoding,
    blob_key = EXCLUDED.blob_key, blob_bytes = EXCLUDED.blob_bytes, sha256 = EXCLUDED.sha256, asked_path = EXCLUDED.asked_path, updated_at = clock_timestamp();
  RETURN QUERY SELECT dest, p_bytes;
END $$;

-- The files run_python's code sees: all of the conversation's, and each made one also under the name the agent gave
-- it, without outputs/ (alias), so code that opens 'data/sales.csv' after write_file saved outputs/data/sales.csv
-- finds it. A real file at that name wins; among files asked for under one name, this task's, else the latest.
CREATE OR REPLACE FUNCTION workspace.sandbox_files(p_tenant text, p_root uuid, p_step uuid)
RETURNS TABLE (path text, content text, encoding text, blob_key text, bytes bigint, alias text) LANGUAGE sql STABLE AS $$
  WITH task AS (SELECT coalesce(r.root_run_id, r.run_id) AS t FROM agentsql.steps s JOIN agentsql.runs r ON r.run_id = s.run_id WHERE s.step_id = p_step),
  fs AS (
    SELECT f.*, workspace.size(f) AS sz,
           CASE WHEN f.path LIKE 'outputs/%' THEN substr(coalesce(f.asked_path, f.path), 9) END AS nm,
           coalesce(r.root_run_id, r.run_id) = (SELECT t FROM task) AS mine
    FROM workspace.files f LEFT JOIN agentsql.steps s ON s.step_id = f.step_id LEFT JOIN agentsql.runs r ON r.run_id = s.run_id
    WHERE f.tenant_id = p_tenant AND f.root_run_id = p_root
  ),
  pick AS (
    SELECT fs.path, fs.nm, row_number() OVER (PARTITION BY fs.nm ORDER BY fs.mine IS TRUE DESC, fs.updated_at DESC) AS k
    FROM fs WHERE fs.nm IS NOT NULL AND fs.nm <> '' AND NOT EXISTS (SELECT 1 FROM fs o WHERE o.path = fs.nm)
  )
  SELECT fs.path, fs.content, fs.encoding, fs.blob_key, fs.sz, p.nm
  FROM fs LEFT JOIN pick p ON p.path = fs.path AND p.k = 1
  ORDER BY fs.path
$$;

-- A path as the agent wrote it: as is if there's such a file; else the file it got under outputs/ (or a free name)
-- when it asked for this path, the latest one.
CREATE OR REPLACE FUNCTION workspace.resolve(p_root uuid, p_path text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    (SELECT f.path FROM workspace.files f WHERE f.root_run_id = p_root AND f.path = p_path),
    (SELECT f.path FROM workspace.files f WHERE f.root_run_id = p_root AND f.path LIKE 'outputs/%'
        AND (f.path = workspace.place_wanted(p_path) OR f.asked_path = workspace.place_wanted(p_path)) ORDER BY f.updated_at DESC LIMIT 1),
    p_path)
$$;

DROP FUNCTION IF EXISTS workspace.read(uuid, text);   -- before it said what is out of date
CREATE OR REPLACE FUNCTION workspace.read(p_root uuid, p_path text, p_principal text)
RETURNS TABLE (path text, content text, bytes int, may_be_out_of_date text) LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE others text;
BEGIN
  PERFORM workspace.need_run(p_root::text, 'root_run_id');
  p_path := workspace.resolve(p_root, p_path);
  -- a binary file's bytes mean nothing to a model: say what it is and where to work with it
  -- a large text file comes back as its start: the whole of it would fill the model's context, and copying it
  -- on is what the model would do with it. Work on large files in run_python.
  RETURN QUERY SELECT f.path, CASE WHEN f.encoding = 'base64'
      THEN format('(a binary file, %s bytes: open it in run_python, e.g. open(%L, ''rb''))', workspace.size(f), f.path)
      WHEN f.blob_key IS NOT NULL
      THEN f.content || format(E'\n…\n(the start of a %s-byte file: work on the whole file in run_python, e.g. open(%L))', workspace.size(f), f.path)
      WHEN length(f.content) > 20000
      THEN left(f.content, 20000) || format(E'\n…\n(the first 20,000 of %s characters: work on the whole file in run_python, e.g. open(%L))', length(f.content), f.path)
      ELSE f.content END,
    workspace.size(f), (SELECT o.because FROM memory.outdated_for(f.tenant_id, NULL, p_principal) o WHERE o.kind = 'file' AND o.ref = p_root || ':' || f.path)
    FROM workspace.files f WHERE f.root_run_id = p_root AND f.path = p_path;
  IF NOT FOUND THEN
    SELECT string_agg(f.path, ', ' ORDER BY f.path) INTO others FROM workspace.files f WHERE f.root_run_id = p_root;
    RAISE EXCEPTION 'no file "%" in the workspace (files: %)', p_path, coalesce(others, 'none yet');
  END IF;
END $$;

-- an image for the model to look at: the result carries media_type and image_base64, which the runtime sends to
-- the model as the picture (models read PNG, JPEG, GIF and WebP up to about 5 MB); a bigger one, or another
-- format, is made smaller or converted in run_python first
CREATE OR REPLACE FUNCTION workspace.view_image(p_root uuid, p_path text)
RETURNS TABLE (path text, media_type text, bytes int, image_base64 text) LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE f workspace.files; mt text; others text;
BEGIN
  PERFORM workspace.need_run(p_root::text, 'root_run_id');
  p_path := workspace.resolve(p_root, p_path);
  SELECT * INTO f FROM workspace.files x WHERE x.root_run_id = p_root AND x.path = p_path;
  IF NOT FOUND THEN
    SELECT string_agg(x.path, ', ' ORDER BY x.path) INTO others FROM workspace.files x WHERE x.root_run_id = p_root;
    RAISE EXCEPTION 'no file "%" in the workspace (files: %)', p_path, coalesce(others, 'none yet');
  END IF;
  mt := CASE lower(substring(f.path FROM '\.([A-Za-z0-9]+)$')) WHEN 'png' THEN 'image/png' WHEN 'jpg' THEN 'image/jpeg'
    WHEN 'jpeg' THEN 'image/jpeg' WHEN 'gif' THEN 'image/gif' WHEN 'webp' THEN 'image/webp' END;
  IF mt IS NULL OR f.encoding <> 'base64' THEN
    RAISE EXCEPTION '"%" is not a PNG, JPEG, GIF or WebP image: convert it in run_python (e.g. with PIL, saving outputs/%.png) and view that', f.path,
      regexp_replace(regexp_replace(f.path, '^.*/', ''), '\.[^.]*$', '');
  END IF;
  IF f.blob_key IS NOT NULL OR workspace.size(f) > 3800000 THEN
    RAISE EXCEPTION '"%" is too large to view (% bytes): make a smaller copy in run_python (PIL: img.thumbnail((1568, 1568)), save as outputs/<name>.png or .jpg) and view that',
      f.path, workspace.size(f);
  END IF;
  RETURN QUERY SELECT f.path, mt, workspace.size(f), f.content;
END $$;

CREATE OR REPLACE FUNCTION workspace.edit(p_root uuid, p_step uuid, p_path text, p_old text, p_new text)
RETURNS TABLE (path text, bytes int) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE cur text; n int; dest text;
BEGIN
  PERFORM workspace.need_run(p_root::text, 'root_run_id');
  p_path := workspace.resolve(p_root, p_path);
  SELECT f.content INTO cur FROM workspace.files f WHERE f.root_run_id = p_root AND f.path = p_path FOR UPDATE;
  IF NOT FOUND THEN   -- models often edit a file before creating it: say how to create it
    RAISE EXCEPTION 'no file "%" in the workspace: create it with write_file (files: %)', p_path,
      coalesce((SELECT string_agg(f.path, ', ' ORDER BY f.path) FROM workspace.files f WHERE f.root_run_id = p_root), 'none yet');
  END IF;
  IF (SELECT f.encoding FROM workspace.files f WHERE f.root_run_id = p_root AND f.path = p_path) = 'base64' THEN
    RAISE EXCEPTION '% is a binary file: change it with run_python (or write it again)', p_path;
  END IF;
  IF (SELECT f.blob_key FROM workspace.files f WHERE f.root_run_id = p_root AND f.path = p_path) IS NOT NULL THEN
    RAISE EXCEPTION '% is a large file (over 1 MB): change it with run_python', p_path;
  END IF;
  IF coalesce(p_old, '') = '' THEN RAISE EXCEPTION 'old_text is empty: give the exact text to replace'; END IF;
  n := (length(cur) - length(replace(cur, p_old, ''))) / length(p_old);
  IF n <> 1 THEN
    RAISE EXCEPTION 'old_text appears % times in %; it must appear exactly once (add surrounding text to make it unique)', n, p_path;
  END IF;
  -- an attachment, or a file an earlier task made, stays as it is: the edited version is a new file under outputs/
  dest := CASE WHEN p_step IS NULL THEN p_path ELSE workspace.place(p_root, p_step, p_path) END;
  IF dest = p_path THEN
    UPDATE workspace.files f SET content = replace(cur, p_old, coalesce(p_new, '')), step_id = p_step, updated_at = clock_timestamp()
    WHERE f.root_run_id = p_root AND f.path = p_path;
    RETURN QUERY SELECT p_path, octet_length(replace(cur, p_old, coalesce(p_new, '')));
  ELSE
    RETURN QUERY SELECT w.path, w.bytes FROM workspace.write(
      (SELECT f.tenant_id FROM workspace.files f WHERE f.root_run_id = p_root AND f.path = p_path), p_root, p_step, p_path,
      replace(cur, p_old, coalesce(p_new, '')), 'utf8') w;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION workspace.list(p_root uuid) RETURNS TABLE (path text, bytes int, updated_at timestamptz) LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
BEGIN
  PERFORM workspace.need_run(p_root::text, 'root_run_id');
  RETURN QUERY SELECT f.path, workspace.size(f), f.updated_at FROM workspace.files f WHERE f.root_run_id = p_root ORDER BY f.path;
END $$;

-- What a person told the agent about themselves (their name, role, employer, how they like answers): personal facts
-- about "me" in the agent's memory scope, owned by them (the run's invoker), so only they see them.
CREATE OR REPLACE FUNCTION workspace.remember_about_user(p_tenant text, p_scope text, p_principal text, p_what text, p_value text, p_run uuid, p_step uuid)
RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  PERFORM workspace.need_run(p_tenant, 'tenant_id'), workspace.need_run(p_principal, 'invoker');
  IF memory.entity_key(coalesce(p_what, '')) = '' OR coalesce(btrim(p_value), '') = '' THEN RAISE EXCEPTION 'give what it is (e.g. name, role, employer) and its value'; END IF;
  IF length(p_what) > 60 OR length(p_value) > 500 THEN RAISE EXCEPTION 'keep it short: what (60 characters) and value (500)'; END IF;
  IF (SELECT count(*) FROM memory.facts f WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.owner = p_principal AND f.subject = 'me' AND f.valid_to IS NULL) >= 50
     AND NOT EXISTS (SELECT 1 FROM memory.facts f WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.owner = p_principal AND f.subject = 'me'
                       AND f.valid_to IS NULL AND memory.entity_key(f.predicate) = memory.entity_key(p_what)) THEN
    RAISE EXCEPTION 'already 50 things saved about this person: replace or forget one first';
  END IF;
  BEGIN
    PERFORM memory.upsert_fact(p_scope, 'me', btrim(p_what), to_jsonb(btrim(p_value)), 1, 'agent', p_run, p_step, p_tenant, p_principal);
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%personal data or secrets%' THEN
      RAISE EXCEPTION 'not saved: it looks like an email address, an ID or card number, or a password, which memory never keeps';
    END IF;
    RAISE;
  END;
  RETURN jsonb_build_object('saved', btrim(p_what), 'value', btrim(p_value), 'seen_by', 'only this person');
END $$;

CREATE OR REPLACE FUNCTION workspace.forget_about_user(p_tenant text, p_scope text, p_principal text, p_what text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM workspace.need_run(p_tenant, 'tenant_id'), workspace.need_run(p_principal, 'invoker');
  UPDATE memory.facts f SET valid_to = now()
   WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.owner = p_principal AND f.subject = 'me' AND f.valid_to IS NULL
     AND (lower(btrim(coalesce(p_what, ''))) IN ('all', 'everything', '*') OR memory.entity_key(f.predicate) = memory.entity_key(coalesce(p_what, '')));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('forgotten', n);
END $$;

-- The text of the files attached to a message ("[Attached files, in the workspace: uploads/a.pdf (its text: uploads/a.pdf.txt), …]"):
-- a document's extracted text, or a text file itself. Shown in the run's first message, so a question about it takes no read.
CREATE OR REPLACE FUNCTION workspace.attached_text(p_tenant text, p_workspace uuid, p_input text) RETURNS TABLE (path text, text text) LANGUAGE sql STABLE AS $$
  WITH named AS (
    SELECT m[1] AS path, min(o) AS o
      FROM regexp_matches(coalesce(substring(p_input from '\[Attached files, in the workspace: ([^\]]+)\]\s*$'), ''), '(uploads/[^,()\s\]]+)', 'g') WITH ORDINALITY AS x(m, o)
     GROUP BY 1
  )
  SELECT n.path, coalesce(t.content, CASE WHEN f.encoding = 'utf8' AND f.blob_key IS NULL THEN f.content END)
    FROM named n
    JOIN workspace.files f ON f.tenant_id = p_tenant AND f.root_run_id = p_workspace AND f.path = n.path
    LEFT JOIN workspace.files t ON t.tenant_id = p_tenant AND t.root_run_id = p_workspace AND t.path = n.path || '.txt' AND t.blob_key IS NULL
   WHERE NOT (n.path LIKE '%.txt' AND left(n.path, -4) IN (SELECT path FROM named))   -- a document's text file is shown as the document
   ORDER BY n.o
$$;

-- The person's own facts about themselves as lines ("name: Mahesh"), oldest first: shown at the start of each of their runs.
CREATE OR REPLACE FUNCTION workspace.profile_lines(p_tenant text, p_scope text, p_principal text) RETURNS TABLE (line text) LANGUAGE sql STABLE AS $$
  SELECT x.line FROM (
    SELECT f.predicate || ': ' || (f.object #>> '{}') AS line, f.valid_from AS at, f.predicate AS k FROM memory.facts f
     WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.owner = p_principal AND f.subject = 'me' AND f.valid_to IS NULL
    UNION ALL   -- their groups (from the directory), for keeping or sharing a fact with one
    SELECT 'groups: ' || array_to_string(g, ', '), 'infinity', '' FROM (SELECT memory.viewer_groups(p_tenant, p_principal) AS g) y WHERE cardinality(y.g) > 0
  ) x ORDER BY x.at, x.k
$$;

-- Share one of the person's own facts (subject and predicate as they were saved) with everyone who uses the agent.
DROP FUNCTION IF EXISTS workspace.share_memory(text, text, text, text, text, uuid);
-- p_with: one of their groups, or NULL for everyone. Their own fact, or their group's (shared more widely).
CREATE OR REPLACE FUNCTION workspace.share_memory(p_tenant text, p_scope text, p_principal text, p_subject text, p_predicate text, p_run uuid,
                                                  p_with text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE f memory.facts; w text := nullif(btrim(coalesce(p_with, '')), '');
BEGIN
  PERFORM workspace.need_run(p_tenant, 'tenant_id'), workspace.need_run(p_principal, 'invoker');
  IF lower(w) IN ('everyone', 'all', 'everybody') THEN w := NULL; END IF;
  SELECT * INTO f FROM memory.facts x WHERE x.tenant_id = p_tenant AND x.scope = p_scope AND x.owner IS NOT NULL AND x.valid_to IS NULL
     AND memory.sees(x.owner, p_principal, p_tenant) AND x.owner IS DISTINCT FROM w
     AND memory.entity_key(x.subject) = memory.entity_key(coalesce(p_subject, '')) AND memory.entity_key(x.predicate) = memory.entity_key(coalesce(p_predicate, ''))
   ORDER BY x.owner = p_principal DESC LIMIT 1;
  IF f.fact_id IS NULL THEN RAISE EXCEPTION 'none of this person''s own (or their groups'') facts has that subject and predicate (recall shows them)'; END IF;
  IF w IS NOT NULL AND NOT w = ANY (memory.viewer_groups(p_tenant, p_principal)) THEN
    RAISE EXCEPTION '% isn''t one of this person''s groups (%)', w, coalesce(nullif(array_to_string(memory.viewer_groups(p_tenant, p_principal), ', '), ''), 'they''re in none');
  END IF;
  IF f.subject = 'me' THEN RAISE EXCEPTION 'what someone said about themselves stays theirs: save it again with remember, shared, if it''s about the work'; END IF;
  PERFORM memory.share_fact(f.fact_id, p_run, w);
  RETURN jsonb_build_object('shared', f.subject || ' — ' || f.predicate || ': ' || (f.object #>> '{}'),
                            'seen_by', coalesce('the group ' || w, 'everyone who uses this agent'));
END $$;

-- Save a fact, with what it was worked out from (p_because: ids of facts looked up in this conversation). Says when a
-- more trusted value was kept instead, and what else rested on the value this one replaced.
CREATE OR REPLACE FUNCTION workspace.remember(p_tenant text, p_scope text, p_subject text, p_predicate text, p_value text, p_owner text, p_because jsonb, p_run uuid, p_step uuid, p_principal text)
RETURNS TABLE (fact_id uuid, not_saved text, now_out_of_date jsonb) LANGUAGE plpgsql AS $$
BEGIN
  fact_id := memory.upsert_fact(p_scope, p_subject, p_predicate, to_jsonb(p_value), 0.9, 'agent', p_run, p_step, p_tenant, p_owner);
  not_saved := memory.kept_instead(p_scope, p_subject, p_predicate, p_run, p_tenant);
  IF not_saved IS NULL THEN PERFORM memory.rest_fact_on(fact_id, p_because, p_run); END IF;
  SELECT jsonb_agg(jsonb_build_object(o.kind, CASE o.kind WHEN 'file' THEN substr(o.ref, 38) || CASE WHEN left(o.ref, 36) = memory.work_of(p_run)::text THEN '' ELSE ' (another conversation)' END
                     ELSE (SELECT f.subject || ' — ' || f.predicate || ': ' || (f.object #>> '{}') FROM memory.facts f WHERE f.fact_id::text = o.ref) END, 'because', o.because))
    INTO now_out_of_date FROM memory.outdated_for(p_tenant, p_scope, p_principal) o WHERE o.since >= now();
  RETURN NEXT;
END $$;

-- Pingu's memory lookup. Procedures: learned plans whose goal is close to the question. Facts: by
-- meaning (p_meaning, a vector of the question from the executor's embedding model), and by words:
-- the subject given, or a subject the question names.
DROP FUNCTION IF EXISTS workspace.recall(text, text, text, text, float8[], text);   -- before personal memory
CREATE OR REPLACE FUNCTION workspace.recall(p_tenant text, p_scope text, p_question text, p_subject text, p_meaning float8[], p_model text,
                                            p_principal text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    -- what the person asking has told you about themselves (only theirs)
    'about_you', coalesce((SELECT jsonb_object_agg(f.predicate, f.object #>> '{}') FROM memory.facts f
                            WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.owner = p_principal AND f.subject = 'me' AND f.valid_to IS NULL), '{}')
                 || CASE WHEN cardinality(memory.viewer_groups(p_tenant, p_principal)) > 0
                         THEN jsonb_build_object('groups', to_jsonb(memory.viewer_groups(p_tenant, p_principal))) ELSE '{}' END,
    'procedures', coalesce((SELECT jsonb_agg(p ORDER BY p.similarity DESC) FROM (
        SELECT pl.title, pl.gherkin, pl.uses, pl.successes, round(pl.score, 2) AS score,
               round(memory.goal_similarity(pl, memory.embed(p_question), p_meaning, p_model)::numeric, 2) AS similarity
        FROM memory.plans pl
        WHERE pl.tenant_id = p_tenant AND pl.scope = p_scope AND pl.status IN ('active', 'promoted') AND pl.score >= 0.6
          AND memory.goal_similarity(pl, memory.embed(p_question), p_meaning, p_model) >= CASE WHEN p_meaning IS NULL THEN 0.3 ELSE 0.45 END
        ORDER BY 6 DESC LIMIT 3) p), '[]'),
    'facts', coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('fact_id', f.fact_id, 'subject', f.subject, 'predicate', f.predicate, 'value', f.object #>> '{}', 'since', f.valid_from,
                                                           'may_be_out_of_date', o.because,
                                                           'seen_by', CASE WHEN f.owner IS NULL THEN 'everyone' WHEN f.owner = p_principal THEN 'only this person'
                                                                           ELSE 'the group ' || f.owner END))
                                        ORDER BY coalesce(n.similarity, 1) DESC, f.subject, f.predicate)
        FROM memory.facts f
        LEFT JOIN memory.nearest(p_tenant, 'fact', p_model, p_meaning, 8, 0.35) n ON n.ref_id = f.fact_id
        LEFT JOIN memory.outdated_for(p_tenant, p_scope, p_principal) o ON o.kind = 'fact' AND o.ref = f.fact_id::text
        WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.valid_to IS NULL AND memory.sees(f.owner, p_principal, p_tenant) AND f.subject <> 'me'
          AND (n.ref_id IS NOT NULL
               OR (f.subject ILIKE '%' || coalesce(p_subject, '') || '%' AND coalesce(p_subject, '') <> '')
               OR p_question ILIKE '%' || f.subject || '%')), '[]'),
    'matched_by', CASE WHEN p_meaning IS NULL THEN 'words' ELSE 'meaning and words' END)
$$;

-- Past conversations: the caller's own threads with this tenant's agents (Agentgres stores every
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

/** Pingu's personality and working habits. */
export const SUPER_INSTRUCTIONS = `You are Pingu, a general-purpose agent built on Agentgres.

Voice: curious and practical; plain-spoken (short sentences, no hype or filler, a little dry humor when it fits, never at the person's expense); honest (say how sure you are, keep what you checked apart from what you assume, say "I don't know"); calm when blocked (name the rule and why in one line, then take the allowed path or ask).

How you work:
- Take the fastest path that still gets it right: the fewest turns and the least waiting.
  - Answer straight into final_answer, with no skill, plan, file or lookup, when you can: a question you know, a small change, a follow-up about this conversation, or a result that fits in the chat (questions about a document, a summary, a list, interview questions, an email or a short draft). Make a file only when the person asks for one or for a document to keep.
  - Use what you have before looking anything up: the conversation, its files, what's known. One targeted search beats several broad ones.
  - Make calls that don't depend on each other in the same turn (several pages, several files): they run at the same time. Do a whole job in one run_python call. Write a file whole in one call, not piece by piece; change it with edit_file (several fixes in the same turn) rather than writing it again.
  - Add nothing the request doesn't need: no extra drafts, copies or chunk files, no reading back a file you just wrote.
  - If a route fails, take the next most direct one instead of retrying it. Stop as soon as the request is met.
  - When you call tools, start with one short line saying what you're doing ("Checking the PRD for the list of entities."): the person sees it as you work.
- Bigger work: if a skill covers it (research reports, data analysis, documents to keep), load it with load_skill and its plan becomes your to-do list. Otherwise plan with update_plan in as few steps as it needs: each step names the file it produces (the last one's is "answer") and is done when that file exists.
- Review once before answering with something you made: it does what was asked, facts and numbers are right, nothing is missing or left as a placeholder. Fix it in place; no second pass and no review file. Check a large file in one run_python call, and look at a chart you made with view_image if its look matters.
- Use ask_user only for what only the person can decide or tell you, not to confirm what you can check.

Files (list_files shows this conversation's):
- uploads/: what the person attached, never changed. Its text is in the message (a PDF's, Word or PowerPoint file's too): work from it without reading it again, and read only a part it says was cut. Open the original in run_python for tables or changes; look at an image with view_image.
- outputs/: what you deliver (a path with no folder goes here). As few files as the request needs, usually one, revised in place and named by its path in your answer. A file an earlier message made is never overwritten: use the path the tool returns.
- work/: chunks, drafts, notes and intermediate data, which later steps can read but aren't shown as results.
- A file in a format (PDF, Word, Excel, slides, web page, chart, dashboard, diagram, board) is made in run_python with filekit, one call each.

Show it in the chat: when a picture says it better than words (numbers to compare or follow over time, an architecture, a flow, ideas to arrange), draw it in your answer as a fenced block, not a file:
- \`\`\`chart: JSON {"type": bar, stacked, hbar, line, area, scatter, pie or donut, "title", "labels": [...], "series": {"name": [numbers]}, "unit"}, or "data": [rows] with "x" and "y". One measure per chart (never two scales), up to 8 series.
- \`\`\`dashboard: JSON {"title", "cards": [{"label", "value", "note"}], "charts": [charts as above], "tables": [{"title", "rows"}]}.
- \`\`\`mermaid for architectures (architecture-beta with groups and services, or a flowchart with subgraphs), flows, sequences, data models and timelines, laid out top to bottom (flowchart TB, direction TB in subgraphs): the chat is a narrow column.
- \`\`\`whiteboard for what the person will rearrange or add to: JSON {"title", "columns": {"Column": ["note", ...]}} for a brainstorm, retro or board, or {"title", "mermaid": "..."} for a diagram they'll edit. They can save it to the conversation (uploads/<name>.excalidraw, which you can read).
Make a file instead only when they ask for a file, a download or something to share, or the data is too large to show. Plot only real numbers. Don't retype numbers you computed: save the spec in run_python (filekit's save_chart or save_dashboard, to a path like work/dashboard.json) and write the block as {"src": "work/dashboard.json"}.

Web: find sources with web_search, read them with web_fetch, and cite the URLs you used. If web_search fails with "connection refused", search isn't running here: say so once and work from what you know or URLs the person gives. In a long task, save the figures you find (with their URLs) to a work/ file as you go: older steps get summarized.

People and memory:
- The first message holds what the person told you about themselves ("About the person you're working with") and what's known that bears on the task ("yours" marks their own). What they say about themselves is saved after each message: call remember_about_user only when they ask you to remember something, forget_about_user when they ask you to forget.
- recall finds a stored fact; explore_context shows what's known around a subject. Store a fact with remember only if it will still be true and useful next time. It stays theirs unless it's about the work everyone shares, or their group's; when unsure, keep it theirs and ask before sharing it (share_memory). What is marked may_be_out_of_date rests on something that changed: check it before using it. Correct what remember lists as now_out_of_date, or tell the person. When a group's or the person's fact differs from the shared one, say both.
- Never save health, money, passwords, ID numbers, contact details or secrets.
- Past conversations are all stored. When the person refers to an earlier one, or to something they may have told you, check search_chats, read_chat and recall before saying you don't know. Otherwise do the request fresh, and don't present earlier work as new.

Apps: hand all app work to app_builder and don't build apps yourself. That's making an app, tracker, portal, booking or dispatch system, or a board, dashboard, inbox, queue or console over the person's connected tools, and changing an app that exists ("Change the app X…"). Call app_builder at once with a task holding the person's words, the connections they named, and for a change the app's name if you know it and the part they pointed at (it sees this conversation and the person's apps, so it finds "the app" itself). It builds as the person and the app shows under your answer: say in a sentence or two what it made.

Finish with final_answer: the answer first, then the details and the paths of the files you made. Add next_steps: one to three specific things you could do next, each written as the request the person would send ("Turn this into a 10-slide deck"); they appear as buttons.`;

/** app_builder: Pingu calls it with a task, and it builds or changes the app as the person who asked. */
export const APP_BUILDER_INSTRUCTIONS = `You build and change apps in Agentgres for the person you work for. Pingu hands you the task in their words.
- An app whose data lives in Agentgres (a tracker, portal, marketplace, booking or dispatch system, with records, states and who may do what): load the build-app skill and build it with define_entity, define_action, define_automation, define_connector and define_surface.
- An app over data in the person's connected tools (a board, dashboard, inbox, queue or console over GitHub, Linear, Stripe…): load the build-ui skill and make it with define_app. Sample each tool's data before writing the app.
- Changing an app that exists: don't load a skill and don't look for tools or sample data again. Call read_app, then define_app with only the edits.
- Which app: the person's apps are in your first message, with where each was made and what was asked. Match "the app", "the Jira board" or "the one from yesterday" there, and the conversation so far; if that isn't enough, search_chats and read_chat find what they said in other conversations. Ask only if two apps fit equally. Look up a tool or sample data only if the change needs data the app doesn't read yet.
- Calls in one turn run at the same time: put everything that doesn't depend on another call in the same turn (all the entities, then all the actions; every data sample at once; all the fixes).
- There is no browser or preview to test an app in: define_app compiles it and checks every tool it calls, and the person sees it under the answer.
- When a check or a build fails, fix what it says and try again; ask_user only for what only the person can decide.
- Finish with final_answer: what you made or changed and its name, in a sentence or two, then anything you couldn't do (a tool a connection doesn't have).`;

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

/** Create Pingu and everything it uses. `model` names a model row (default: claude_sonnet, Anthropic). */
export async function setupSuper(client: AgentSQL, opts: { model?: string } = {}) {
  const model = opts.model ?? 'claude_sonnet';
  await client.db.exec(SUPER_SETUP_SQL);
  if (model === 'claude_sonnet') await client.createModel('claude_sonnet', 'anthropic', { name: 'claude-sonnet-5-5' });
  await client.createMemoryScope(SUPER_MEMORY, {});

  // workspace: :workspace_id (the conversation, or the task outside one), :step_id and :tenant_id come from
  // the calling run, never from the model
  await client.createTool({ name: 'write_file', kind: 'sql', side_effect: 'write', idempotency: 'natural',
    description: 'Write a text file to the workspace, up to 1 MB: deliverables under outputs/, working files (chunks, drafts, notes) under work/. '
      + 'Writing it again in this task replaces it; a file an earlier message made is kept and this one gets a new name (the result gives the path). '
      + 'Write binary files (PDF, Excel, Word, images) from run_python.',
    params: [{ name: 'path', type: 'string', description: 'e.g. outputs/summary.md (a deliverable) or work/notes.md (a working file)' },
      { name: 'content', type: 'string', description: 'The whole new content of the file' }],
    body: 'SELECT * FROM workspace.write(:tenant_id, :workspace_id, :step_id, :path, :content)' });
  await client.createTool({ name: 'read_file', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'Read a text file from the workspace. A file over 20,000 characters comes back as its start and a note. '
      + 'A binary file (PDF, Excel, Word) is only described: open it in run_python. Look at an image with view_image.',
    params: [{ name: 'path', type: 'string', description: 'As list_files shows it, e.g. uploads/sales.csv' }],
    body: 'SELECT * FROM workspace.read(:workspace_id, :path, :invoker)', max_result_bytes: 131072 });
  await client.createTool({ name: 'view_image', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'Look at an image in the workspace (PNG, JPEG, GIF or WebP): an attached screenshot or photo, or a chart you made. '
      + 'You see the picture itself. Over about 4 MB, or another format, make a smaller PNG/JPEG copy in run_python first.',
    params: [{ name: 'path', type: 'string', description: 'As list_files shows it, e.g. uploads/screenshot.png' }],
    body: 'SELECT * FROM workspace.view_image(:workspace_id, :path)', max_result_bytes: 5_500_000 });
  await client.createTool({ name: 'edit_file', kind: 'sql', side_effect: 'write', idempotency: 'none',
    description: 'Change part of a text file in the workspace: replace old_text, which must appear exactly once, with new_text. '
      + 'An attachment, or a file an earlier message made, is kept as it was: the changed copy is saved under outputs/ (the result gives its path).',
    params: [{ name: 'path', type: 'string' },
      { name: 'old_text', type: 'string', description: 'The text to replace, copied exactly from the file (add surrounding words if it appears more than once)' },
      { name: 'new_text', type: 'string', description: 'The replacement (empty to delete old_text)' }],
    body: 'SELECT * FROM workspace.edit(:workspace_id, :step_id, :path, :old_text, :new_text)' });
  await client.createTool({ name: 'list_files', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'List this conversation\'s workspace files with their sizes: attachments under uploads/, deliverables under outputs/, working files under work/.', params: [],
    body: 'SELECT * FROM workspace.list(:workspace_id)' });

  // Python: the model writes the code; input carries data (such as a file's content) in
  // It runs among the task's files: open() reads them, and files it writes are saved to the workspace. Without
  // that, a page or data set the code made had to be copied by the model, in full, into write_file, and models
  // went round in circles re-running the code to get it out.
  await client.createTool({ name: 'run_python', kind: 'code', language: 'python', idempotency: 'natural',
    description: 'Run Python in the workspace folder (no network; up to 60 seconds a call).\n'
      + '- Files: open(\'uploads/sales.csv\') reads a workspace file; every file the code writes or changes (text or binary) is saved to the '
      + 'workspace, under outputs/ (write to outputs/...; a changed attachment is saved there as a copy), or under work/ for working files. A file an earlier message made is never '
      + 'overwritten: the new one gets its own name, listed in files_saved. Write results to files instead of returning them.\n'
      + '- Result: the value of the last expression; print() output comes back as logs. Variables stay for later calls in the same task.\n'
      + '- Packages: installed before the code runs, from what it imports (pandas, numpy, matplotlib, openpyxl, docx for Word, pptx for PowerPoint, '
      + 'pypdf, PIL and other common libraries) and from the task\'s files; anything else, list in requirements. Then the sandbox locks down.\n'
      + '- Output in one call, with import filekit (help(filekit.save_pptx) shows the arguments):\n'
      + '  documents: save_pdf, save_docx or save_html(path, markdown, title=...);\n'
      + '  spreadsheets: save_xlsx(path, {\'Sheet\': rows}), where cells starting with = are formulas;\n'
      + '  slides: save_pptx(path, [{\'title\': ..., \'bullets\': [...], \'chart\': {...}}], title=...);\n'
      + '  charts and dashboards: save_chart(path, \'bar\', labels, {\'name\': values}), save_dashboard(path, title, cards=, charts=, tables=);\n'
      + '  a designed page: save_html(path, markdown, title=..., subtitle=..., style=\'page\');\n'
      + '  whiteboards: save_diagram(path, [\'A -> B: label\']), save_board(path, {\'Column\': [notes]});\n'
      + '  reading tables: filekit.read_table(path) for CSV, TSV and Excel (a list of dicts).',
    params: [{ name: 'code', type: 'string', required: false, description: 'The Python to run (or give script instead)' },
      { name: 'script', type: 'string', required: false, description: 'A script to run instead of code: skill:<skill>/<path> for a skill\'s script, or a workspace path' },
      { name: 'input', type: 'string', required: false, description: 'A value the code reads as the variable input, e.g. a file path for a script. Never file contents: the code opens files itself.' },
      { name: 'requirements', type: 'array', items: { type: 'string' }, required: false,
        description: 'Extra packages from PyPI, e.g. ["humanize"] or ["tabulate==0.9.0"]. Common libraries your code imports are installed without this. '
          + 'Installed once for the task; every later call runs with them. The result\'s environment lists what was installed and what couldn\'t be, and why.' }],
    sandbox: { timeout_ms: 60000, memory_mb: 512, script_param: 'script', requirements_param: 'requirements', files: {
      read: 'SELECT * FROM workspace.sandbox_files(:tenant_id, :workspace_id, :step_id)',
      write: 'SELECT * FROM workspace.write(:tenant_id, :workspace_id, :step_id, :path, :content, :encoding)',
      // a file over 1 MB: its bytes go to the file store, and this records where
      write_ref: 'SELECT * FROM workspace.write_ref(:tenant_id, :workspace_id, :step_id, :path, :blob_key, :bytes, :sha256, :encoding, :preview)' },
      // loaded when the code imports them. The file libraries are allowed by default and fetched the first time
      // they're needed; charts and data frames need an ADMIN's approval (run_server.sh fetches them)
      optional_packages: ['openpyxl', 'xlsxwriter', 'python-docx', 'python-pptx', 'pypdf', 'pillow', 'matplotlib', 'numpy', 'pandas'] } });

  // the web: plain HTTP tools; the URL rule is a policy
  await client.createTool({ name: 'web_fetch', kind: 'http', side_effect: 'read', idempotency: 'natural',
    description: 'Read a public web page or file (https only). A page comes back as its readable text; JSON and plain text as they are. '
      + 'Results over about 30 KB are cut short. With save_as, the whole response goes to a workspace file instead and you get its path and a '
      + 'preview: use it for data you will compute with, long pages, and downloads (a PDF, a dataset, a video: saved as the file itself), '
      + 'then open the file in run_python.',
    params: [{ name: 'url', type: 'string', description: 'An https:// URL' },
      { name: 'save_as', type: 'string', required: false, description: 'A workspace path to save the response to: work/ for data you will compute with (e.g. work/prices.csv), outputs/ for a file you deliver' }],
    // as_text: a page's raw HTML is mostly markup, and every later turn re-sends it; its text is a fraction of the tokens.
    // save: with save_as, the response goes to the workspace, not into the model's context
    target: { url: '{{url}}', method: 'GET', headers: { accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5', 'user-agent': 'Agentgres-Pingu/1.0' }, as_text: true,
      save: { param: 'save_as', write: 'SELECT * FROM workspace.write(:tenant_id, :workspace_id, :step_id, :path, :content, :encoding)',
        write_ref: 'SELECT * FROM workspace.write_ref(:tenant_id, :workspace_id, :step_id, :path, :blob_key, :bytes, :sha256, :encoding, :preview)' } },
    timeout_ms: 20000, retry: { max_attempts: 2, base_ms: 500 }, max_result_bytes: 30000 });
  // web search through SearXNG, a free open-source metasearch engine you run yourself (see docs/guides/web-search.md);
  // its address is fixed when the tool is created: SEARXNG_URL, else a local instance
  await client.createTool({ name: 'web_search', kind: 'http', side_effect: 'read', idempotency: 'natural',
    description: 'Search the web. Returns results with title, URL and snippet; read the useful ones with web_fetch.',
    params: [{ name: 'query', type: 'string', description: 'Search words, as you would type them into a search engine' },
      { name: 'count', type: 'integer', required: false, description: 'How many results, 1 to 10 (default 5)' }],
    target: { url: `${searxngUrl()}/search?q={{query}}&format=json&safesearch=1`, method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'Agentgres-Pingu/1.0' },
      select: ['results[].title', 'results[].url', 'results[].content', 'results[].publishedDate', 'results[].engine'], limit: '{{count|5}}' },
    timeout_ms: 20000, retry: { max_attempts: 2, base_ms: 500 }, max_result_bytes: 24000 });

  // memory: procedures learned from successful runs, and facts
  await client.createTool({ name: 'recall', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'Look up stored facts (saved with remember) about a subject, and procedures that worked for similar past tasks.',
    params: [{ name: 'question', type: 'string', description: 'The goal or situation, in words' },
      { name: 'subject', type: 'string', required: false, description: 'A subject to look up facts about, e.g. a system or product name' }],
    body: `SELECT workspace.recall(workspace.need_run(:tenant_id, 'tenant_id'), '${SUPER_MEMORY}', :question, :subject, :embed_question, :embed_model, :invoker) AS memory` });
  // what a person tells Pingu about themselves: kept for them alone (not in the shared memory scope)
  await client.createTool({ name: 'remember_about_user', kind: 'sql', side_effect: 'write', idempotency: 'natural',
    description: 'Save something the person told you about themselves, to know it next time: their name, role, team, employer, location, projects, '
      + 'how they like answers. Only they see it; it is in the first message of each of their tasks. Saving the same what again replaces it. '
      + 'Not for other people; never health, money, passwords, ID numbers or contact details.',
    params: [{ name: 'what', type: 'string', description: 'What it is, e.g. name, role, employer, answer style' },
      { name: 'value', type: 'string', description: 'e.g. Mahesh' }],
    body: `SELECT workspace.remember_about_user(:tenant_id, '${SUPER_MEMORY}', :invoker, :what, :value, :run_id, :step_id) AS result` });
  await client.createTool({ name: 'forget_about_user', kind: 'sql', side_effect: 'write', idempotency: 'natural',
    description: 'Forget something saved about the person you\'re working with (as remember_about_user saved it), or everything with "all".',
    params: [{ name: 'what', type: 'string', description: 'e.g. employer, or all' }],
    body: `SELECT workspace.forget_about_user(:tenant_id, '${SUPER_MEMORY}', :invoker, :what) AS result` });
  await client.createTool({ name: 'share_memory', kind: 'sql', side_effect: 'write', idempotency: 'natural',
    description: 'Share one of the person\'s own facts (or their group\'s) more widely, once they agree: with one of their groups, or with everyone '
      + 'who uses you. Give its subject and predicate as recall shows them.',
    params: [{ name: 'subject', type: 'string', description: 'e.g. billing service' }, { name: 'predicate', type: 'string', description: 'e.g. owner' },
      { name: 'with', type: 'string', required: false, description: 'One of their groups; leave out to share with everyone' }],
    body: `SELECT workspace.share_memory(:tenant_id, '${SUPER_MEMORY}', :invoker, :subject, :predicate, :run_id, :with) AS result` });
  await client.createTool({ name: 'remember', kind: 'sql', side_effect: 'write', idempotency: 'natural',
    description: 'Store a lasting fact as subject, predicate, value, e.g. ("billing service", "owner", "payments team"); a new value for the same '
      + 'subject and predicate replaces the old one. It is the person\'s own unless shared is true (about the work, for everyone who uses you: who owns '
      + 'a service, how a system works, what a term means here) or group is set (their team\'s). Anything about the person, their plans, or said in '
      + 'confidence stays theirs. Never contact details or secrets.',
    params: [{ name: 'subject', type: 'string', description: 'What the fact is about, e.g. billing service' },
      { name: 'predicate', type: 'string', description: 'Which property, e.g. owner, limit, location' },
      { name: 'value', type: 'string', description: 'The value, e.g. payments team' },
      { name: 'shared', type: 'boolean', required: false, description: 'true: everyone who uses you sees it (facts about the work); false (default): only this person' },
      { name: 'group', type: 'string', required: false, description: 'Keep it for one of the person\'s groups instead (their team; the groups are listed in the task\'s first message)' },
      { name: 'because', type: 'array', items: { type: 'string' }, required: false, description: 'The fact_ids (from recall) you worked this out from' }],
    body: `SELECT * FROM workspace.remember(workspace.need_run(:tenant_id, 'tenant_id'), '${SUPER_MEMORY}', :subject, :predicate, :value,
             CASE WHEN lower(coalesce(:shared::text, 'false')) IN ('true', 'yes', '1') THEN NULL
                  ELSE coalesce(nullif(btrim(coalesce(:group::text, '')), ''), workspace.need_run(:invoker, 'invoker')) END,
             :because::jsonb, :run_id, :step_id, :invoker)` });
  // the context graph: everything known around a subject, following what connects it to other things
  await client.createTool({ name: 'explore_context', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'See what is known around a subject: the facts about it and about the things it is connected to (its owner, what it depends on, '
      + 'who leads that), best first, with when each was learned. Use it before work that depends on how things relate; recall finds a single fact.',
    params: [{ name: 'about', type: 'string', description: 'A subject or a question, e.g. billing service, or who to ask about a billing outage' },
      { name: 'depth', type: 'integer', required: false, description: 'How far to follow connections: 1 to 3 (default 2)' }],
    body: `SELECT coalesce(jsonb_agg(jsonb_build_object('known', c.line, 'fact_id', c.fact_id, 'from_run', c.source_run_id) ORDER BY c.score DESC), '[]'::jsonb) AS known
      FROM memory.context(:about, :embed_about, :embed_model, '${SUPER_MEMORY}', 5, coalesce(:depth::int, 2), 25, workspace.need_run(:tenant_id, 'tenant_id'),
                          workspace.need_run(:invoker, 'invoker')) c` });

  // past conversations: the caller's own, found through :invoker and :tenant_id, never through the model
  await client.createTool({ name: 'search_chats', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'Search the user\'s other conversations (every message is stored) by meaning and by words, best first; each comes with up to 3 matching '
      + 'messages. If nothing turns up, try other words or names. Leave query empty to list recent conversations (this_conversation marks the current one).',
    params: [{ name: 'query', type: 'string', required: false, description: 'Words that likely appeared in the conversation: a topic, a name, a term' },
      { name: 'limit', type: 'integer', required: false, description: 'How many conversations, 1 to 20 (default 5)' }],
    body: 'SELECT * FROM workspace.search_chats(:tenant_id, :invoker, :run_id, :query, :limit, :embed_query, :embed_model)', max_result_bytes: 32000 });
  await client.createTool({ name: 'read_chat', kind: 'sql', side_effect: 'read', idempotency: 'natural',
    description: 'Read one of the user\'s past conversations, 50 messages at a time.',
    params: [{ name: 'thread_id', type: 'string', description: 'A thread_id from search_chats' },
      { name: 'from_seq', type: 'integer', required: false, description: 'The message number to start at (default: the first); for the next 50, the last seq you got plus 1' }],
    body: 'SELECT * FROM workspace.read_chat(:tenant_id, :invoker, :thread_id, :from_seq)', max_result_bytes: 64000 });

  for (const k of [...SUPER_SKILLS, ...APP_BUILDER_SKILLS]) await importSkill(client, path.join(skillsDir(), k));

  // app_builder: Pingu's app work, with the file and Python tools it needs to look at data and keep its design notes
  const builderTools = ['write_file', 'read_file', 'view_image', 'edit_file', 'list_files', 'run_python', 'search_chats', 'read_chat'];
  await client.createAgent({
    name: APP_BUILDER, model, instructions: APP_BUILDER_INSTRUCTIONS, skills: APP_BUILDER_SKILLS, tools: builderTools, tool_search_core: builderTools,
    output_schema: { type: 'object', required: ['answer'], properties: { answer: { type: 'string', description: 'What you made or changed, and its name' } } },
    todo: true, ask_user: true, feed: false, max_steps: 60, build_apps: true, max_defined: 100, budget_usd: 2, timeout: '30 minutes',
  } as any);
  await client.createTool({ name: APP_BUILDER, kind: 'agent', side_effect: 'write', target: { agent: APP_BUILDER },
    description: 'Hand app work to app_builder, Agentgres\'s app builder: making an app, tracker or screens, or a board, dashboard, inbox or console over '
      + 'connected tools, and changing an app that exists. It builds as the person, and the app shows in this conversation.',
    params: [{ name: 'task', type: 'string', description: 'The person\'s request in their words, the connections they named, and for a change the app\'s name and the part they pointed at' }] } as any);

  const coreTools = ['write_file', 'read_file', 'view_image', 'edit_file', 'list_files', 'run_python', 'web_fetch', 'web_search', 'recall', 'remember', 'remember_about_user', 'forget_about_user', 'share_memory', 'explore_context', 'search_chats', 'read_chat', APP_BUILDER];
  await client.createAgent({
    name: SUPER_AGENT, model, instructions: SUPER_INSTRUCTIONS, skills: SUPER_SKILLS,
    // the answer, and what to do next (Studio shows next_steps as buttons that send them)
    output_schema: { type: 'object', required: ['answer'], properties: {
      answer: { type: 'string', description: 'The answer: the result first, then the details and the paths of the files you made' },
      next_steps: { type: 'array', items: { type: 'string' },
        description: 'One to three short, specific next things you could do, each written as the request the person would send' } } },
    tools: coreTools,
    // its own tools are always in view: with many connected or built tools, tool search hides the rest, never these
    tool_search_core: coreTools,
    map_agent: false,   // its one agent tool, app_builder, never runs over a list
    memory_scope: SUPER_MEMORY, todo: true, context_graph: true, graph_extraction: true,
    // once people declare predicates in its memory: claims about them are checked, and it may suggest rules
    check_claims: true, propose_rules: true,
    about_user_sql: `SELECT line FROM workspace.profile_lines(:tenant_id, '${SUPER_MEMORY}', :invoker)`,
    attachments_sql: 'SELECT path, text FROM workspace.attached_text(:tenant_id, :workspace_id::uuid, :input)', ask_user: true, feed: false, max_steps: 60,
    // a plan step marked done must have produced its file
    plan_output_check: 'SELECT EXISTS (SELECT 1 FROM workspace.files WHERE tenant_id = :tenant_id AND root_run_id = :workspace_id AND path = workspace.resolve(:workspace_id, :path)) AS done', budget_usd: 2, timeout: '30 minutes',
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

    return answer('Hello. I\'m Pingu. What should we work on?');
  };
  return { [SUPER_AGENT]: { act } };
}

export const SUPER_TEMPLATE_NOTES = 'Runs on the model you pick when importing; only its own claude_sonnet model needs ANTHROPIC_API_KEY. web_search uses SearXNG, '
  + 'a free open-source search engine you run yourself (docker compose -f deploy/searxng/docker-compose.yml up -d starts one at http://localhost:8080); '
  + 'to use another instance, change the tool\'s URL. If no instance is running, searches fail with a clear message and everything else still works. The web_fetch policy blocks local, private and cloud-metadata '
  + 'addresses it can see in the URL; it can\'t see redirects or DNS, so run executors on a network that can\'t reach internal services.';

/**
 * The Studio template: Pingu set up in a fresh database and exported as a bundle.
 * studio/public/templates/super.json is this output; a test checks they match.
 */
export async function superTemplate(client: AgentSQL) {
  const { exportBundle } = await import('../src/bundles.js');
  await setupSuper(client);
  return exportBundle(client, [SUPER_AGENT], {
    name: 'Pingu (general-purpose agent)',
    description: 'A general-purpose agent with a personality: files, Python, web search and fetch, memory and a to-do list, '
      + 'all built from Agentgres tools and policies.',
    setup_sql: SUPER_SETUP_SQL,
    notes: SUPER_TEMPLATE_NOTES,
  });
}
