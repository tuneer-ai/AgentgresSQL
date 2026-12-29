//! Statements for the rest of Agentgres, so everything has native SQL: facts and the context graph, memory, evals,
//! versions, budgets, automations, conversations, allowlists, mocks and replays.
//!
//!   REMEMBER 'Billing Service' owner = 'Platform team' IN super_memory [FOR ME | FOR GROUP g | FOR EVERYONE]
//!   SHARE FACT '<id>' [WITH GROUP g | WITH EVERYONE]          FORGET RUN '<id>'
//!   RETIRE PLAN '<id>'    PROMOTE PLAN '<id>'    REWORD PLANS IN scope
//!   ALIAS ENTITY 'Ledger' AS 'Ledger DB' [IN scope]           UNALIAS ENTITY 'Ledger' FROM 'Ledger DB' [IN scope]
//!   SHOW FACTS ABOUT 'subject' [predicate] IN scope [AS OF 'time']
//!   SHOW CONTEXT FOR 'question' [IN scope]
//!   SHOW NEIGHBORS OF ENTITY 'x' [DEPTH n] [VIA (rel, …)] [AS OF 'time']
//!   SHOW LINEAGE OF FILE 'x'                                  SHOW WHY STEP '<id>'
//!   SHOW MEMORY STATS FOR scope [BY BATCH n]                  SHOW PLAN FOR 'goal' IN scope [MODE m]
//!   SHOW PROCEDURES FOR TOOL t LIKE 'context' IN scope
//!   CREATE DATASET d [DESCRIPTION '…']
//!   ADD CASE TO DATASET d INPUT '…' [EXPECT (k = v, …)] [WITH (mocks = JSON '…', …)]
//!   ADD CASES TO DATASET d FROM RUNS WHERE <condition>
//!   CREATE SCORER s KIND exact [WITH (field = 'decision')]
//!   CREATE EVAL e FOR AGENT a ON DATASET d SCORERS (s [WEIGHT w], …) [THRESHOLD t] [WITH (…)]
//!   ACTIVATE AGENT a VERSION n                                RATE RUN '<id>' SUCCESS|FAILURE [SCORE x] [BECAUSE '…']
//!   CREATE BUDGET b FOR AGENT a | FOR TENANT LIMIT 25 PER DAY|WEEK|MONTH [ON EXCEED DENY|WARN]
//!   CREATE AUTOMATION n ON entity INSERT|UPDATE|CHANGE [MATCHING (k = v, …)] [AFTER n SECONDS|MINUTES|HOURS]
//!          DO action [(k = v, …)] [THEN action [(k = v, …)]] [DESCRIPTION '…']
//!   ENABLE | DISABLE AUTOMATION n
//!   START THREAD WITH AGENT a [TITLE '…']                     SEND MESSAGE '…' TO THREAD '<id>'
//!   SHOW MESSAGES IN THREAD '<id>' [AFTER n]                  ANSWER RUN '<id>' WITH '…'
//!   CLOSE THREAD '<id>'                                       ALTER THREAD '<id>' SET MODEL m | SET MODEL NONE
//!   ALLOW PYTHON PACKAGE p                                    ALLOW HOST 'h' [WITH SECRETS (VAR, …)] [NOTE '…']
//!   DISALLOW PYTHON PACKAGE p                                 DISALLOW HOST 'h'
//!   SHOW PYTHON PACKAGES                                      SHOW TOOL DRAFT t
//!   PUBLISH SKILL s VERSION n    RETIRE SKILL s               EXPORT SKILL s [VERSION n]
//!   SHOW SKILL s [VERSION n]     SHOW SKILL s FILE 'path'     SHOW EVAL RUN '<id>'
//!   CREATE MOCK FOR TOOL t [MATCHING (k = v, …)] RETURNS <value> | FAILS WITH <value> [PRIORITY n]
//!   SHOW REPLAY '<replay run id>'                              SHOW CONNECTION TOOLS FOR AGENT a

use super::{jsonb, lit, opt_text, P, R};
use datafusion_sql::sqlparser::tokenizer::Token;
use serde_json::{json, Map, Value};

/// What can follow CREATE among these statements.
pub(super) const CREATES: &[&str] = &["DATASET", "SCORER", "EVAL", "BUDGET", "AUTOMATION", "MOCK"];

/// Is this one of these statements? `w` is the statement's first words, upper-cased.
pub(super) fn is_more(w: &[String]) -> bool {
    let s = |i: usize| w.get(i).map(String::as_str).unwrap_or("");
    match s(0) {
        "REMEMBER" => true,
        "SHARE" => s(1) == "FACT",
        "FORGET" => s(1) == "RUN",
        "RETIRE" => matches!(s(1), "PLAN" | "SKILL"),
        "PROMOTE" => s(1) == "PLAN",
        "PUBLISH" | "EXPORT" => s(1) == "SKILL",
        "CLOSE" | "ALTER" => s(1) == "THREAD",
        "REWORD" => s(1) == "PLANS" && s(2) == "IN",
        "ALIAS" | "UNALIAS" => s(1) == "ENTITY",
        "ADD" => matches!(s(1), "CASE" | "CASES") && s(2) == "TO",
        "ACTIVATE" => s(1) == "AGENT",
        "RATE" => s(1) == "RUN",
        "ENABLE" | "DISABLE" => s(1) == "AUTOMATION",
        "START" => s(1) == "THREAD",
        "SEND" => s(1) == "MESSAGE",
        "ANSWER" => s(1) == "RUN",
        "ALLOW" => s(1) == "HOST" || (s(1) == "PYTHON" && s(2) == "PACKAGE"),
        "DISALLOW" => s(1) == "HOST" || (s(1) == "PYTHON" && s(2) == "PACKAGE"),
        "SHOW" => match s(1) {
            "FACTS" | "CONTEXT" | "NEIGHBORS" | "LINEAGE" | "WHY" | "PROCEDURES" | "MESSAGES" | "REPLAY" => true,
            "MEMORY" => s(2) == "STATS",
            "PLAN" => s(2) == "FOR",
            "CONNECTION" => s(2) == "TOOLS" && s(3) == "FOR",
            "PYTHON" => s(2) == "PACKAGES",
            "TOOL" => s(2) == "DRAFT",
            "SKILL" => true,
            "EVAL" => s(2) == "RUN",
            _ => false,
        },
        _ => false,
    }
}

/// Graph node kinds a statement can name (SHOW NEIGHBORS OF ENTITY 'x').
const NODE_KINDS: &[&str] = &["ENTITY", "STEP", "FILE", "RUN", "TOOL", "AGENT", "FACT", "DECISION", "PERSON", "SKILL"];

impl<'a> P<'a> {
    /// A JSON value: JSON '…', a number, true/false/null, a (list), a bare word or a string. Strings stay strings.
    fn json_value(&mut self) -> R<Value> {
        self.value()
    }
    /// (k = v, …) as a JSON object, or JSON '{…}'.
    fn json_object(&mut self) -> R<Value> {
        if self.eat("JSON") {
            let s = self.literal("a JSON object")?;
            return serde_json::from_str(&s).map_err(|e| format!("Agentgres: invalid JSON: {e}"));
        }
        Ok(Value::Object(self.options()?))
    }
    /// A name kept as written (environment variables, package names): a word or a string.
    pub(super) fn word_as_written(&mut self, what: &str) -> R<String> {
        match self.peek() {
            Token::Word(w) => {
                self.p.next_token();
                Ok(w.value)
            }
            _ => self.literal(what),
        }
    }
    /// A predicate or a group: a word (lower-cased) or a string (as written, may have spaces).
    pub(super) fn name_or_text(&mut self, what: &str) -> R<String> {
        match self.peek() {
            Token::Word(_) => {
                // dotted, as tool facts are named: get_order.status
                let mut name = self.ident(what)?;
                while self.eat_tok(Token::Period) {
                    name = format!("{name}.{}", self.ident(what)?);
                }
                Ok(name)
            }
            _ => self.literal(what),
        }
    }
    fn node(&mut self) -> R<String> {
        let kind = self.peek_word().filter(|k| NODE_KINDS.contains(&k.as_str()));
        let Some(kind) = kind else { return self.err("ENTITY, STEP, FILE, RUN, TOOL, AGENT, FACT or DECISION") };
        self.p.next_token();
        let r = self.text("its name or id")?;
        Ok(format!("memory.graph_node({}, {})", lit(&kind.to_lowercase()), r.sql()))
    }
    /// `VERSION n`, or NULL (the current version) without it.
    fn version(&mut self) -> R<String> {
        Ok(if self.eat("VERSION") { self.number("a version")?.to_string() } else { "NULL".into() })
    }
    fn as_of(&mut self) -> R<String> {
        if self.eat("AS") {
            self.expect("OF")?;
            Ok(format!("{}::timestamptz", self.text("a time")?.sql()))
        } else {
            Ok("NULL".into())
        }
    }

    pub(super) fn more(&mut self) -> R<String> {
        let first = self.peek_word().unwrap_or_default();
        self.p.next_token();
        let sql = match first.as_str() {
            "REMEMBER" => {
                let subject = self.text("a subject, like 'Billing Service'")?;
                let predicate = self.name_or_text("what it is about, like owner")?;
                self.expect_tok(Token::Eq, "=")?;
                let value = self.json_value()?;
                self.expect("IN")?;
                let scope = self.ident("a memory scope")?;
                let owner = if self.eat("FOR") {
                    if self.eat("ME") {
                        Some("agentsql.principal()".to_string())
                    } else if self.eat("GROUP") {
                        Some(lit(&self.name_or_text("a group")?))
                    } else {
                        self.expect("EVERYONE")?;
                        None
                    }
                } else {
                    None
                };
                format!(
                    "SELECT memory.upsert_fact({}, {}, {}, {}{}) AS fact_id",
                    lit(&scope), subject.sql(), lit(&predicate), jsonb(&value),
                    owner.map(|o| format!(", p_owner => {o}")).unwrap_or_default()
                )
            }
            "SHARE" => {
                self.expect("FACT")?;
                let id = self.text("a fact id")?;
                let group = if self.eat("WITH") {
                    if self.eat("GROUP") { Some(self.name_or_text("a group")?) } else { self.expect("EVERYONE")?; None }
                } else {
                    None
                };
                format!("SELECT memory.share_fact({}, NULL, {}) AS fact_id", id.uuid(), group.map(|g| lit(&g)).unwrap_or_else(|| "NULL".into()))
            }
            "FORGET" => {
                self.expect("RUN")?;
                format!("SELECT memory.forget_run({}) AS forgotten", self.text("a run id")?.uuid())
            }
            "REWORD" => {
                self.expect("PLANS")?;
                self.expect("IN")?;
                format!("SELECT memory.queue_extraction({}) AS queued", lit(&self.ident("a memory scope")?))
            }
            "RETIRE" if self.eat("SKILL") => format!("SELECT agentsql.retire_skill({})", lit(&self.skill_name()?)),
            "RETIRE" | "PROMOTE" => {
                self.expect("PLAN")?;
                format!("SELECT memory.{}_plan({})", first.to_lowercase(), self.text("a plan id")?.uuid())
            }
            "PUBLISH" => {
                self.expect("SKILL")?;
                let name = self.skill_name()?;
                self.expect("VERSION")?;
                format!("SELECT agentsql.publish_skill({}, {})", lit(&name), self.number("a version")?)
            }
            "EXPORT" => {
                self.expect("SKILL")?;
                let name = self.skill_name()?;
                format!("SELECT agentsql.export_skill({}, {}) AS skill", lit(&name), self.version()?)
            }
            "CLOSE" => {
                self.expect("THREAD")?;
                format!("SELECT agentsql.close_thread({})", self.text("a thread id")?.uuid())
            }
            "ALTER" => {
                self.expect("THREAD")?;
                let id = self.text("a thread id")?;
                self.expect("SET")?;
                self.expect("MODEL")?;
                let model = if self.eat("NONE") { "NULL".into() } else { lit(&self.ident("a model name")?) };
                format!("SELECT agentsql.set_thread_model({}, {model})", id.uuid())
            }
            "ALIAS" | "UNALIAS" => {
                self.expect("ENTITY")?;
                let a = self.text("a name")?;
                self.expect(if first == "ALIAS" { "AS" } else { "FROM" })?;
                let b = self.text("the other name")?;
                // IN scope: one thing for that scope's rules too, not only in the context graph
                let scope = if self.is("IN") { format!(", {}", self.in_scope()?) } else { String::new() };
                format!("SELECT memory.{}_entity({}, {}{scope}) AS result", first.to_lowercase(), a.sql(), b.sql())
            }
            "ADD" => {
                let many = self.eat("CASES");
                if !many {
                    self.expect("CASE")?;
                }
                self.expect("TO")?;
                self.expect("DATASET")?;
                let ds = self.ident("a dataset name")?;
                if many {
                    self.expect("FROM")?;
                    self.expect("RUNS")?;
                    self.expect("WHERE")?;
                    let cond = self.raw_until_with()?;
                    format!("SELECT agentsql.dataset_from_runs({}, {}) AS added", lit(&ds), lit(&cond))
                } else {
                    self.expect("INPUT")?;
                    let input = if self.eat("JSON") {
                        let s = self.literal("a JSON input")?;
                        serde_json::from_str::<Value>(&s).map_err(|e| format!("Agentgres: invalid JSON: {e}"))?
                    } else {
                        Value::String(self.literal("the input")?)
                    };
                    let expected = if self.eat("EXPECT") { Some(self.json_object()?) } else { None };
                    let o = if self.eat("WITH") { self.options()? } else { Map::new() };
                    format!(
                        "SELECT agentsql.add_case({}, {}, {}, {}) AS case_id",
                        lit(&ds), jsonb(&input), expected.map(|e| jsonb(&e)).unwrap_or_else(|| "NULL".into()), jsonb(&Value::Object(o))
                    )
                }
            }
            "ACTIVATE" => {
                self.expect("AGENT")?;
                let name = self.ident("an agent name")?;
                self.expect("VERSION")?;
                format!("SELECT agentsql.activate_agent_version({}, {})", lit(&name), self.number("a version")?)
            }
            "RATE" => {
                self.expect("RUN")?;
                let id = self.text("a run id")?;
                let ok = if self.eat("SUCCESS") { true } else { self.expect("FAILURE")?; false };
                let score = if self.eat("SCORE") { self.number("a score from 0 to 1")?.to_string() } else { "NULL".into() };
                let because = if self.eat("BECAUSE") { Some(self.text("a reason")?) } else { None };
                format!("SELECT agentsql.record_outcome({}, {ok}, {score}, {})", id.uuid(), opt_text(&because))
            }
            "ENABLE" | "DISABLE" => {
                self.expect("AUTOMATION")?;
                let name = self.ident("an automation name")?;
                format!("SELECT agentsql.set_automation_enabled({}, {})", lit(&name), first == "ENABLE")
            }
            "START" => {
                self.expect("THREAD")?;
                self.expect("WITH")?;
                self.expect("AGENT")?;
                let agent = self.ident("an agent name")?;
                let title = if self.eat("TITLE") { Some(self.text("a title")?) } else { None };
                format!("SELECT agentsql.start_thread({}, {}) AS thread_id", lit(&agent), opt_text(&title))
            }
            "SEND" => {
                self.expect("MESSAGE")?;
                let text = self.text("the message")?;
                self.expect("TO")?;
                self.expect("THREAD")?;
                format!("SELECT agentsql.send_message({}, {}) AS sent", self.text("a thread id")?.uuid(), text.sql())
            }
            "ANSWER" => {
                self.expect("RUN")?;
                let id = self.text("a run id")?;
                self.expect("WITH")?;
                format!("SELECT agentsql.answer_question({}, {}) AS answered", id.uuid(), self.text("the answer")?.sql())
            }
            "ALLOW" => {
                if self.eat("PYTHON") {
                    self.expect("PACKAGE")?;
                    format!("SELECT agentsql.allow_python_package({}) AS package", lit(&self.word_as_written("a package name")?))
                } else {
                    self.expect("HOST")?;
                    let host = self.literal("a host, like 'api.example.com'")?;
                    let mut secrets = Vec::new();
                    if self.eat("WITH") {
                        self.expect("SECRETS")?;
                        self.expect_tok(Token::LParen, "(")?;
                        loop {
                            secrets.push(lit(&self.word_as_written("an environment variable")?));
                            if !self.eat_tok(Token::Comma) {
                                break;
                            }
                        }
                        self.expect_tok(Token::RParen, ")")?;
                    }
                    let note = if self.eat("NOTE") { Some(self.text("a note")?) } else { None };
                    format!("SELECT agentsql.allow_connector_host({}, ARRAY[{}]::text[], {})", lit(&host), secrets.join(", "), opt_text(&note))
                }
            }
            "DISALLOW" => {
                if self.eat("PYTHON") {
                    self.expect("PACKAGE")?;
                    format!("SELECT agentsql.disallow_python_package({}) AS removed", lit(&self.word_as_written("a package name")?))
                } else {
                    self.expect("HOST")?;
                    format!("SELECT agentsql.disallow_connector_host({}) AS removed", lit(&self.literal("a host")?))
                }
            }
            "SHOW" => self.show_more()?,
            "CREATE" => {
                if self.eat("OR") {
                    self.expect("REPLACE")?;
                }
                let what = self.peek_word().unwrap_or_default();
                self.p.next_token();
                match what.as_str() {
                    "DATASET" => {
                        let name = self.ident("a dataset name")?;
                        let d = if self.eat("DESCRIPTION") { Some(self.text("a description")?) } else { None };
                        format!("SELECT agentsql.create_dataset({}, {})", lit(&name), opt_text(&d))
                    }
                    "SCORER" => {
                        let name = self.ident("a scorer name")?;
                        self.expect("KIND")?;
                        let kind = self.ident("a scorer kind: exact, numeric, schema, trajectory, policy, cost or sql")?;
                        let spec = if self.eat("WITH") { self.options()? } else { Map::new() };
                        format!("SELECT agentsql.create_scorer({}, {}, {})", lit(&name), lit(&kind), jsonb(&Value::Object(spec)))
                    }
                    "EVAL" => self.create_eval()?,
                    "BUDGET" => self.create_budget()?,
                    "AUTOMATION" => self.create_automation()?,
                    "MOCK" => self.create_mock()?,
                    _ => return self.err("DATASET, SCORER, EVAL, BUDGET, AUTOMATION or MOCK"),
                }
            }
            _ => return self.err("an Agentgres statement"),
        };
        self.end()?;
        Ok(sql)
    }

    fn show_more(&mut self) -> R<String> {
        let what = self.peek_word().unwrap_or_default();
        self.p.next_token();
        Ok(match what.as_str() {
            "FACTS" => {
                self.expect("ABOUT")?;
                let subject = self.text("a subject")?;
                let predicate = if !self.is("IN") { Some(self.name_or_text("a predicate")?) } else { None };
                self.expect("IN")?;
                let scope = self.ident("a memory scope")?;
                let at = self.as_of()?;
                format!(
                    "SELECT subject, predicate, object, confidence, source, valid_from, valid_to, trust, fact_id FROM memory.query_facts({}, {}, {}, {at})",
                    lit(&scope), subject.sql(), predicate.map(|p| lit(&p)).unwrap_or_else(|| "NULL".into())
                )
            }
            "CONTEXT" => {
                self.expect("FOR")?;
                let q = self.text("a question")?;
                let scope = if self.eat("IN") { lit(&self.ident("a memory scope")?) } else { "NULL".into() };
                format!("SELECT line, entity, hops FROM memory.context({}, p_scope => {scope})", q.sql())
            }
            "NEIGHBORS" => {
                self.expect("OF")?;
                let node = self.node()?;
                let depth = if self.eat("DEPTH") { self.number("a depth")?.to_string() } else { "1".into() };
                let via = if self.eat("VIA") {
                    let rels = self.ident_list("a relation")?;
                    format!("ARRAY[{}]::text[]", rels.iter().map(|r| lit(r)).collect::<Vec<_>>().join(", "))
                } else {
                    "NULL".into()
                };
                let at = self.as_of()?;
                format!("SELECT depth, rel, kind, name, confidence, valid_from FROM memory.neighbors({node}, {depth}, {via}, 'both', {at})")
            }
            "LINEAGE" => {
                self.expect("OF")?;
                format!("SELECT depth, rel, kind, name, valid_from FROM memory.lineage({})", self.node()?)
            }
            "WHY" => format!("SELECT decision, decided_by, informed_by, detail, proof, made_at FROM memory.why({})", self.node()?),
            "MEMORY" => {
                self.expect("STATS")?;
                self.expect("FOR")?;
                let scope = self.ident("a memory scope")?;
                if self.eat("BY") {
                    self.expect("BATCH")?;
                    format!("SELECT * FROM memory.stats_series({}, {})", lit(&scope), self.number("a batch size")?)
                } else {
                    format!("SELECT memory.stats({}) AS stats", lit(&scope))
                }
            }
            "PLAN" => {
                self.expect("FOR")?;
                let goal = self.text("a request")?;
                self.expect("IN")?;
                let scope = self.ident("a memory scope")?;
                let mode = if self.eat("MODE") { self.ident("a mode")? } else { "auto".into() };
                format!(
                    "SELECT match_kind, similarity, score, uses, gherkin FROM memory.match_plan({}, {}, {})",
                    goal.sql(), lit(&scope), lit(&mode)
                )
            }
            "PROCEDURES" => {
                self.expect("FOR")?;
                self.eat("TOOL");
                let tool = self.ident("a tool name")?;
                self.expect("LIKE")?;
                let ctx = self.text("a request")?;
                self.expect("IN")?;
                let scope = self.ident("a memory scope")?;
                format!("SELECT * FROM memory.match_procedure({}, {}, {})", lit(&tool), ctx.sql(), lit(&scope))
            }
            "MESSAGES" => {
                self.expect("IN")?;
                self.expect("THREAD")?;
                let id = self.text("a thread id")?;
                let after = if self.eat("AFTER") { self.number("a message number")?.to_string() } else { "0".into() };
                format!("SELECT seq, role, content, run_id, created_at FROM agentsql.thread_messages({}, {after})", id.uuid())
            }
            "REPLAY" => format!("SELECT agentsql.replay_diff({}) AS diff", self.text("a replay run id")?.uuid()),
            "PYTHON" => {
                self.expect("PACKAGES")?;
                "SELECT unnest(agentsql.python_packages_allowed()) AS package".into()
            }
            "TOOL" => {
                self.expect("DRAFT")?;
                format!("SELECT * FROM agentsql.tool_draft({})", lit(&self.ident("a tool name")?))
            }
            "SKILL" => {
                let name = self.skill_name()?;
                if self.eat("FILE") {
                    format!("SELECT agentsql.skill_file({}, {}) AS content", lit(&name), lit(&self.literal("a file path")?))
                } else {
                    format!("SELECT agentsql.get_skill({}, {}) AS skill", lit(&name), self.version()?)
                }
            }
            "EVAL" => {
                self.expect("RUN")?;
                format!("SELECT agentsql.eval_report({}) AS report", self.text("an eval run id")?.uuid())
            }
            "CONNECTION" => {
                self.expect("TOOLS")?;
                self.expect("FOR")?;
                self.eat("AGENT");
                let agent = self.ident("an agent name")?;
                format!("SELECT unnest(agentsql.connection_tools(agentsql.tenant(), {})) AS tool", lit(&agent))
            }
            _ => return self.err("FACTS, CONTEXT, NEIGHBORS, LINEAGE, WHY, MEMORY STATS, PLAN, PROCEDURES, MESSAGES, REPLAY, PYTHON PACKAGES, TOOL DRAFT, SKILL or EVAL RUN"),
        })
    }

    /// CREATE EVAL e FOR AGENT a ON DATASET d SCORERS (s [WEIGHT w], …) [THRESHOLD t] [WITH (aggregate = …, sandbox = …, …)]
    fn create_eval(&mut self) -> R<String> {
        let name = self.ident("an eval name")?;
        self.expect("FOR")?;
        self.expect("AGENT")?;
        let agent = self.ident("an agent name")?;
        self.expect("ON")?;
        self.expect("DATASET")?;
        let ds = self.ident("a dataset name")?;
        self.expect("SCORERS")?;
        self.expect_tok(Token::LParen, "(")?;
        let mut scorers = Vec::new();
        loop {
            let s = self.ident("a scorer name")?;
            let mut o = json!({ "scorer": s });
            if self.eat("WEIGHT") {
                o["weight"] = self.number("a weight")?;
            }
            scorers.push(o);
            if !self.eat_tok(Token::Comma) {
                break;
            }
        }
        self.expect_tok(Token::RParen, ")")?;
        let threshold = if self.eat("THRESHOLD") { self.number("a threshold")?.to_string() } else { "0.9".into() };
        let mut o = if self.eat("WITH") { self.options()? } else { Map::new() };
        let aggregate = o.remove("aggregate").and_then(|v| v.as_str().map(str::to_string)).unwrap_or_else(|| "weighted_mean".into());
        let mut settings = json!({ "sandbox": "stub", "memory": "off", "repeats": 1 });
        for (k, v) in o {
            settings[k] = v;
        }
        Ok(format!(
            "SELECT agentsql.create_eval({}, {}, {}, {}, {threshold}, {}, {})",
            lit(&name), lit(&agent), lit(&ds), jsonb(&Value::Array(scorers)), lit(&aggregate), jsonb(&settings)
        ))
    }

    /// CREATE BUDGET b FOR AGENT a | FOR TENANT [t] LIMIT n PER DAY|WEEK|MONTH [ON EXCEED DENY|WARN]
    fn create_budget(&mut self) -> R<String> {
        let name = self.ident("a budget name")?;
        self.expect("FOR")?;
        let (kind, value) = if self.eat("AGENT") {
            ("agent", lit(&self.ident("an agent name")?))
        } else {
            self.expect("TENANT")?;
            let t = if self.is("LIMIT") { "agentsql.tenant()".to_string() } else { lit(&self.name_or_text("a tenant")?) };
            ("tenant", t)
        };
        self.expect("LIMIT")?;
        let limit = self.number("an amount in US dollars")?;
        self.expect("PER")?;
        let period = match self.peek_word().as_deref() {
            Some(p @ ("DAY" | "WEEK" | "MONTH")) => p.to_lowercase(),
            _ => return self.err("DAY, WEEK or MONTH"),
        };
        self.p.next_token();
        let on_exceed = if self.eat("ON") {
            self.expect("EXCEED")?;
            if self.eat("WARN") { "warn" } else { self.expect("DENY")?; "deny" }
        } else {
            "deny"
        };
        Ok(format!("SELECT agentsql.create_budget({}, '{kind}', {value}, {limit}, '{period}', '{on_exceed}')", lit(&name)))
    }

    /// An action and its arguments: `assign_ride (id = '$row.id', …)` → {"action": …, "args": {…}}.
    fn call(&mut self) -> R<(String, Value)> {
        let action = self.ident("an action")?;
        let args = if self.peek() == Token::LParen || self.is("JSON") { self.json_object()? } else { json!({}) };
        Ok((action, args))
    }

    /// CREATE AUTOMATION n ON entity INSERT|UPDATE|CHANGE [MATCHING (…)] [AFTER n SECONDS|MINUTES|HOURS]
    ///   DO action [(…)] [THEN action [(…)]] [DESCRIPTION '…']
    fn create_automation(&mut self) -> R<String> {
        let name = self.ident("an automation name")?;
        self.expect("ON")?;
        let entity = self.ident("an entity")?;
        let event = match self.peek_word().as_deref() {
            Some(e @ ("INSERT" | "UPDATE" | "CHANGE")) => e.to_lowercase(),
            _ => return self.err("INSERT, UPDATE or CHANGE"),
        };
        self.p.next_token();
        let matching = if self.eat("MATCHING") { self.json_object()? } else { json!({}) };
        let mut after = 0i64;
        if self.eat("AFTER") {
            let n = self.number("a delay")?.as_i64().ok_or("Agentgres: the delay must be a whole number")?;
            after = match self.peek_word().as_deref() {
                Some("SECOND" | "SECONDS") => n,
                Some("MINUTE" | "MINUTES") => n * 60,
                Some("HOUR" | "HOURS") => n * 3600,
                Some("DAY" | "DAYS") => n * 86400,
                _ => return self.err("SECONDS, MINUTES, HOURS or DAYS"),
            };
            self.p.next_token();
        }
        self.expect("DO")?;
        let (action, args) = self.call()?;
        let then = if self.eat("THEN") {
            let (a, g) = self.call()?;
            jsonb(&json!({ "action": a, "args": g }))
        } else {
            "NULL".into()
        };
        let d = if self.eat("DESCRIPTION") { Some(self.text("a description")?) } else { None };
        Ok(format!(
            "SELECT agentsql.create_automation({}, {}, '{event}', {}, {after}, {}, {}, {}, {then}) AS version",
            lit(&name), lit(&entity), jsonb(&matching), lit(&action), jsonb(&args), opt_text(&d)
        ))
    }

    /// CREATE MOCK FOR TOOL t [MATCHING (…)] RETURNS <value> | FAILS WITH <value> [PRIORITY n]
    fn create_mock(&mut self) -> R<String> {
        self.expect("FOR")?;
        self.eat("TOOL");
        let tool = self.ident("a tool name")?;
        let matching = if self.eat("MATCHING") { self.json_object()? } else { json!({}) };
        let (result, error) = if self.eat("RETURNS") {
            (jsonb(&self.json_value()?), "NULL".to_string())
        } else {
            self.expect("FAILS")?;
            self.expect("WITH")?;
            ("NULL".to_string(), jsonb(&self.json_value()?))
        };
        let priority = if self.eat("PRIORITY") { self.number("a priority")?.to_string() } else { "100".into() };
        Ok(format!("SELECT agentsql.create_mock({}, {}, {result}, {error}, {priority}) AS mock_id", lit(&tool), jsonb(&matching)))
    }
}

