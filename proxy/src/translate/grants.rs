//! Access statements: principals, GRANT / REVOKE on AgentSQL objects, owners, run-as and the security
//! mode. See docs/design/16-grants.md.
//!
//! Postgres has its own GRANT and REVOKE. They're told apart by the object keyword: `GRANT … ON AGENT x`
//! is ours, `GRANT … ON TABLE x` (or no object kind at all) is Postgres's and is passed through unchanged.

use super::{lit, P, R};
use datafusion_sql::sqlparser::tokenizer::Token;

/// AgentSQL object keywords after ON, with the kind each maps to. `MEMORY SCOPE` is two words.
const KINDS: &[(&str, &str)] = &[
    ("AGENT", "agent"), ("TOOL", "tool"), ("SKILL", "skill"), ("POLICY", "policy"), ("MODEL", "model"),
    ("EVAL", "eval"), ("DATASET", "dataset"), ("SCORER", "scorer"), ("ENTITY", "entity"), ("SURFACE", "surface"), ("APP", "app"), ("TENANT", "tenant"),
];
const PLURALS: &[(&str, &str)] = &[
    ("AGENTS", "agent"), ("TOOLS", "tool"), ("SKILLS", "skill"), ("POLICIES", "policy"), ("MODELS", "model"),
    ("EVALS", "eval"), ("DATASETS", "dataset"), ("SCORERS", "scorer"), ("ENTITIES", "entity"), ("SURFACES", "surface"), ("APPS", "app"),
];
/// What can follow `CREATE` in a tenant-level privilege (`GRANT CREATE AGENT TO …`).
const CREATABLE: &[&str] = &["AGENT", "TOOL", "SKILL", "POLICY", "MODEL", "MEMORY", "EVAL", "ENTITY", "SURFACE", "APP"];

/// Is this GRANT / REVOKE / ALTER / CREATE / SET / SHOW one of ours? `w` is the statement's first words, upper-cased.
pub(super) fn is_access(w: &[String]) -> bool {
    let s = |i: usize| w.get(i).map(String::as_str).unwrap_or("");
    let object_word = |i: usize| KINDS.iter().any(|(k, _)| *k == s(i)) || (s(i) == "MEMORY" && s(i + 1) == "SCOPE")
        || (s(i) == "ALL" && PLURALS.iter().any(|(k, _)| *k == s(i + 1)) && s(i + 2) != "IN");
    match s(0) {
        "GRANT" | "REVOKE" => {
            // tenant-level privileges have no ON: GRANT CREATE AGENT TO … (Postgres has no such form)
            if s(1) == "CREATE" && CREATABLE.contains(&s(2)) {
                return true;
            }
            // otherwise ours exactly when the object after ON is one of our kinds
            // otherwise ours exactly when ON names one of our kinds followed by a name. Postgres allows
            // `GRANT SELECT ON tool TO x` for a table called tool, and `ON agent.accounts` for a schema.
            let Some(i) = w.iter().position(|x| x == "ON") else { return false };
            let named = |j: usize| !matches!(s(j), "" | "TO" | "FROM" | "," | "." | ";");
            if s(i + 1) == "TENANT" {
                return matches!(s(1), "ADMIN" | "CREATE");
            }
            if s(i + 1) == "MEMORY" && s(i + 2) == "SCOPE" {
                return named(i + 3);
            }
            if s(i + 1) == "ALL" {
                return object_word(i + 1);
            }
            object_word(i + 1) && named(i + 2)
        }
        "CREATE" => s(1) == "PRINCIPAL",
        "ALTER" => match s(1) {
            "AGENT" => matches!(s(3), "OWNER" | "RUN") || (s(3) == "SET" && s(4) == "BUDGET"),
            "TOOL" | "SKILL" | "MODEL" | "EVAL" | "DATASET" | "SCORER" => s(3) == "OWNER",
            // Postgres: ALTER POLICY p ON table …; ours: ALTER POLICY p OWNER TO …
            "POLICY" => s(3) == "OWNER",
            "MEMORY" => s(2) == "SCOPE" && s(4) == "OWNER",
            _ => false,
        },
        "SET" => s(1) == "SECURITY" && s(2) == "MODE",
        "SHOW" => s(1) == "GRANTS" || (s(1) == "SECURITY" && s(2) == "MODE") || (s(1) == "CURRENT" && s(2) == "PRINCIPAL"),
        _ => false,
    }
}

impl<'a> P<'a> {
    /// A principal's name: an identifier (quoted keeps case: "alice@acme.com") or a string literal.
    fn principal(&mut self, what: &str) -> R<String> {
        match self.peek() {
            Token::SingleQuotedString(_) | Token::DollarQuotedString(_) => self.literal(what),
            _ => self.ident(what),
        }
    }

    /// A grantee, with an optional kind word: USER x, SERVICE x, PRINCIPAL x, AGENT x, PUBLIC.
    fn grantee(&mut self) -> R<String> {
        if self.eat("PUBLIC") {
            return Ok("PUBLIC".into());
        }
        if self.eat("AGENT") {
            return Ok(format!("agent:{}", self.ident("an agent name")?));
        }
        for k in ["USER", "SERVICE", "PRINCIPAL", "ROLE"] {
            if self.is(k) && !matches!(self.p.peek_nth_token(1).token, Token::EOF | Token::Comma) {
                self.p.next_token();
                break;
            }
        }
        self.principal("a principal")
    }

    fn grantees(&mut self) -> R<Vec<String>> {
        let mut v = vec![self.grantee()?];
        while self.eat_tok(Token::Comma) {
            v.push(self.grantee()?);
        }
        Ok(v)
    }

    /// One privilege, upper-cased, multi-word ones joined with spaces. `CREATE TOOL OF KIND a, b`
    /// expands to several.
    fn privilege(&mut self) -> R<Vec<String>> {
        let Some(first) = self.peek_word() else { return self.err("a privilege") };
        self.p.next_token();
        let one = match first.as_str() {
            "CREATE" => {
                let what = self.peek_word().unwrap_or_default();
                if !CREATABLE.contains(&what.as_str()) {
                    return self.err("AGENT, TOOL, SKILL, POLICY, MODEL, MEMORY SCOPE, EVAL, ENTITY or SURFACE after CREATE");
                }
                self.p.next_token();
                if what == "MEMORY" {
                    self.expect("SCOPE")?;
                    "CREATE MEMORY SCOPE".to_string()
                } else if what == "TOOL" && self.eat("OF") {
                    self.expect("KIND")?;
                    let mut kinds = vec![self.ident("a tool kind")?];
                    // a comma continues the kind list only when a tool kind follows it
                    while self.peek() == Token::Comma && self.next_is_tool_kind() {
                        self.p.next_token();
                        kinds.push(self.ident("a tool kind")?);
                    }
                    return Ok(kinds.into_iter().map(|k| format!("CREATE TOOL:{k}")).collect());
                } else {
                    format!("CREATE {what}")
                }
            }
            "VIEW" if self.eat("SUMMARY") => "VIEW SUMMARY".into(),
            "VIEW" if self.eat("TRACE") => "VIEW TRACE".into(),
            "APPROVE" if self.eat("PLAN") => "APPROVE PLAN".into(),
            "RUN" if self.eat("AS") => {
                self.expect("OWNER")?;
                "RUN AS OWNER".into()
            }
            "ALL" => {
                self.eat("PRIVILEGES");
                "ALL".into()
            }
            "ADMIN" | "INVOKE" | "OPERATE" | "ALTER" | "DROP" | "MANAGE" | "EXECUTE" | "USE" | "READ" | "WRITE"
            | "VIEW" | "APPROVE" | "RUN" => first,
            _ => return Err(format!("Agentgres: unknown privilege {first}")),
        };
        Ok(vec![one])
    }

    fn next_is_tool_kind(&self) -> bool {
        matches!(&self.p.peek_nth_token(1).token, Token::Word(w) if matches!(w.value.to_ascii_lowercase().as_str(), "sql" | "code" | "function" | "http" | "mcp" | "agent"))
    }

    fn privileges(&mut self) -> R<Vec<String>> {
        let mut v = self.privilege()?;
        while self.eat_tok(Token::Comma) {
            v.extend(self.privilege()?);
        }
        Ok(v)
    }

    /// ON kind name | ON ALL <kinds> | (nothing: the tenant).
    fn object(&mut self) -> R<(String, String)> {
        if !self.eat("ON") {
            return Ok(("tenant".into(), "*".into()));
        }
        if self.eat("ALL") {
            let w = self.peek_word().unwrap_or_default();
            if let Some((_, k)) = PLURALS.iter().find(|(p, _)| *p == w) {
                self.p.next_token();
                return Ok((k.to_string(), "*".into()));
            }
            if self.eat("MEMORY") {
                self.expect("SCOPES")?;
                return Ok(("memory_scope".into(), "*".into()));
            }
            return self.err("AGENTS, TOOLS, SKILLS, POLICIES, MODELS, MEMORY SCOPES or EVALS");
        }
        if self.eat("MEMORY") {
            self.expect("SCOPE")?;
            return Ok(("memory_scope".into(), self.ident("a memory scope")?));
        }
        let w = self.peek_word().unwrap_or_default();
        match KINDS.iter().find(|(k, _)| *k == w) {
            Some((_, kind)) => {
                self.p.next_token();
                if *kind == "tenant" {
                    // ON TENANT (this one) or ON TENANT name, which must be the session's
                    if !self.at_end() && !self.is("TO") && !self.is("FROM") {
                        self.ident("a tenant")?;
                    }
                    return Ok(("tenant".into(), "*".into()));
                }
                let name = self.ident(&format!("a {kind} name"))?;
                Ok((kind.to_string(), name))
            }
            None => self.err("AGENT, TOOL, SKILL, POLICY, MODEL, MEMORY SCOPE, EVAL, ENTITY, SURFACE or TENANT"),
        }
    }

    /// GRANT privileges [ON object] TO grantees [WITH GRANT OPTION] [WITH TOOLS]
    /// REVOKE privileges [ON object] FROM grantees [CASCADE | RESTRICT] [WITH TOOLS]
    pub(super) fn grant_or_revoke(&mut self) -> R<String> {
        let grant = self.is("GRANT");
        self.p.next_token();
        let privs = self.privileges()?;
        let (kind, name) = self.object()?;
        self.expect(if grant { "TO" } else { "FROM" })?;
        let who = self.grantees()?;
        let (mut option, mut tools, mut cascade) = (false, false, false);
        loop {
            if self.eat("WITH") {
                if self.eat("GRANT") {
                    self.expect("OPTION")?;
                    option = true;
                } else if self.eat("TOOLS") {
                    tools = true;
                } else {
                    return self.err("GRANT OPTION or TOOLS after WITH");
                }
            } else if !grant && self.eat("CASCADE") {
                cascade = true;
            } else if !grant && self.eat("RESTRICT") {
                cascade = false;
            } else {
                break;
            }
        }
        if tools && kind != "agent" {
            return Err("Agentgres: WITH TOOLS applies to an agent".into());
        }
        let arr = format!("ARRAY[{}]::text[]", privs.iter().map(|p| lit(p)).collect::<Vec<_>>().join(", "));
        let calls: Vec<String> = who
            .iter()
            .map(|g| {
                if grant {
                    format!("agentsql.grant_privilege({arr}, {}, {}, {}, {option}, {tools})", lit(&kind), lit(&name), lit(g))
                } else {
                    format!("agentsql.revoke_privilege({arr}, {}, {}, {}, {cascade}, {tools})", lit(&kind), lit(&name), lit(g))
                }
            })
            .collect();
        Ok(format!("SELECT {} AS {}", calls.join(" + "), if grant { "granted" } else { "revoked" }))
    }

    /// CREATE PRINCIPAL name [KIND user|service] [FOR ROLE r]
    pub(super) fn create_principal(&mut self) -> R<String> {
        self.expect("PRINCIPAL")?;
        let name = self.principal("a principal name")?;
        let (mut kind, mut role) = ("user".to_string(), None);
        while !self.at_end() {
            if self.eat("KIND") {
                kind = self.ident("user or service")?;
                if !matches!(kind.as_str(), "user" | "service") {
                    return Err(format!("Agentgres: a principal is a user or a service, not {kind}"));
                }
            } else if self.eat("FOR") {
                self.expect("ROLE")?;
                role = Some(self.ident("a database role")?);
            } else {
                return self.err("KIND or FOR ROLE");
            }
        }
        Ok(format!(
            "SELECT agentsql.create_principal({}, {}, {})",
            lit(&name),
            lit(&kind),
            role.as_deref().map(lit).unwrap_or_else(|| "NULL".into())
        ))
    }

    /// ALTER <kind> name OWNER TO who · ALTER AGENT name RUN AS OWNER|CALLER · ALTER AGENT name SET BUDGET n|NONE
    pub(super) fn alter_access(&mut self) -> R<String> {
        self.expect("ALTER")?;
        let kind = if self.eat("MEMORY") {
            self.expect("SCOPE")?;
            "memory_scope".to_string()
        } else {
            let w = self.peek_word().unwrap_or_default();
            match KINDS.iter().find(|(k, _)| *k == w && *k != "TENANT") {
                Some((_, k)) => {
                    self.p.next_token();
                    k.to_string()
                }
                None => return self.err("an object kind"),
            }
        };
        let name = self.ident("a name")?;
        if kind == "agent" && self.eat("RUN") {
            self.expect("AS")?;
            let mode = if self.eat("OWNER") { "owner" } else { self.expect("CALLER").map(|_| "caller")? };
            return Ok(format!("SELECT agentsql.set_run_as({}, {})", lit(&name), lit(mode)));
        }
        if kind == "agent" && self.eat("SET") {
            self.expect("BUDGET")?;
            let usd = if self.eat("NONE") { "NULL".to_string() } else { self.number("an amount in US dollars, or NONE")?.to_string() };
            return Ok(format!("SELECT agentsql.set_agent_budget({}, {}) AS version", lit(&name), usd));
        }
        self.expect("OWNER")?;
        self.expect("TO")?;
        let who = self.grantee()?;
        Ok(format!("SELECT agentsql.alter_owner({}, {}, {})", lit(&kind), lit(&name), lit(&who)))
    }

    /// SET SECURITY MODE open|enforced
    pub(super) fn set_security_mode(&mut self) -> R<String> {
        self.expect("SET")?;
        self.expect("SECURITY")?;
        self.expect("MODE")?;
        self.eat("TO");
        self.eat_tok(Token::Eq);
        let mode = match self.peek() {
            Token::SingleQuotedString(_) => self.literal("open or enforced")?,
            _ => self.ident("open or enforced")?,
        };
        if !matches!(mode.as_str(), "open" | "enforced") {
            return Err(format!("Agentgres: security mode is open or enforced, not {mode}"));
        }
        Ok(format!("SELECT agentsql.set_security_mode({}) AS result", lit(&mode)))
    }

    /// SHOW GRANTS [FOR who | ON kind name] · SHOW SECURITY MODE · SHOW CURRENT PRINCIPAL
    pub(super) fn show_access(&mut self) -> String {
        // called after SHOW
        if self.eat("SECURITY") {
            self.p.next_token(); // MODE
            return "SELECT agentsql.security_mode() AS security_mode".into();
        }
        if self.eat("CURRENT") {
            self.p.next_token(); // PRINCIPAL
            return "SELECT agentsql.principal() AS principal".into();
        }
        String::new()
    }

    pub(super) fn show_grants(&mut self) -> R<String> {
        if self.eat("FOR") {
            let who = self.grantee()?;
            return Ok(format!("SELECT * FROM agentsql.show_grants_for({})", lit(&who)));
        }
        if self.is("ON") {
            let (kind, name) = self.object()?;
            return Ok(format!("SELECT * FROM agentsql.show_grants_on({}, {})", lit(&kind), lit(&name)));
        }
        Ok("SELECT * FROM agentsql.show_grants_for(agentsql.principal())".into())
    }
}
