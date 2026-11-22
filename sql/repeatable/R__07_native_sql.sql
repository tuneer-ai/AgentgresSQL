-- Helpers used by the native SQL proxy (agentsql-proxy), which rewrites statements such as
-- CREATE AGENT and RUN AGENT into calls to the functions in this schema.

-- RUN AGENT … INPUT <expr>: plain text becomes a JSON string, jsonb is used as is.
-- (An untyped literal or bind parameter resolves to the text version.)
CREATE OR REPLACE FUNCTION agentsql.to_input(v text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$ SELECT to_jsonb(v) $$;
CREATE OR REPLACE FUNCTION agentsql.to_input(v jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$ SELECT v $$;

-- An AgentSQL statement the proxy recognised but could not parse is replaced by a call to this,
-- so the client receives an ordinary syntax error (SQLSTATE 42601) from Postgres.
CREATE OR REPLACE FUNCTION agentsql.native_sql_error(msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%', msg USING ERRCODE = 'syntax_error', HINT = 'See docs/native-sql.md for the AgentSQL statement grammar';
END $$;
