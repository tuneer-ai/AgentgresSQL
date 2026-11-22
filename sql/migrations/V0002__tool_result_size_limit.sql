-- Tool results: a size limit on what is stored and shown to the model (0 = no limit).
-- A large API response (GitHub releases, say) otherwise goes to the model whole and can cost 10x a normal turn.
ALTER TABLE agentsql.tools ADD COLUMN max_result_bytes int NOT NULL DEFAULT 32768 CHECK (max_result_bytes >= 0);
