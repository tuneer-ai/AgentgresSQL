//! Statements for reasoning over facts (docs/design/21-neurosymbolic-reasoning.md):
//!
//!   CREATE PREDICATE p (subject service [, object service | text [CHECK IN ('a', 'b')] | numeric]) IN scope
//!          [MANY] [FRESH FOR '5 minutes'] [CLOSED WHEN q] [ALSO CALLED (a, 'b c')] [DESCRIPTION '…']
//!   CREATE PREDICATE p INVERSE OF q IN scope [ALSO CALLED (…)] [DESCRIPTION '…']      DROP PREDICATE p IN scope
//!   CREATE INFERENCE RULE r IN scope AS $$ head(X) :- premise(X, Y) $$                DROP INFERENCE RULE r IN scope
//!   ADD TEST TO INFERENCE RULE r IN scope GIVEN (fact('a'), …) EXPECT (head('a'), not head('b'))
//!   DROP TEST FROM INFERENCE RULE r IN scope GIVEN (…) EXPECT (…)
//!   SHOW OUTDATED MEMORY IN scope |  CONFIRM FILE 'workspace:path'
//!   TEST INFERENCE RULE r IN scope | TEST INFERENCE RULES IN scope
//!   APPROVE | DENY INFERENCE RULE r IN scope [BECAUSE '…']
//!   MAP TOOL t TO FACTS IN scope SUBJECT :arg | '$.path' (p = true, q = '$.path', r = EACH '$.path')
//!   UNMAP TOOL t FROM FACTS IN scope
//!   CONFIRM FACT '<id>'                 FORGET FACT '<id>'
//!   PROVE p('x' [, 'y' | Y]) IN scope [TRUST stated]
//!   SHOW PROOF '<id>'
//!   SHOW PREDICATES | INFERENCE RULES | FACT MAPPINGS | RULE PROBLEMS IN scope

use super::{jsonb, lit, opt_text, Text, P, R};
use datafusion_sql::sqlparser::tokenizer::Token;
use serde_json::{json, Map, Value};

/// Is this one of these statements? `w` is the statement's first words, upper-cased.
pub(super) fn is_reasoning(w: &[String]) -> bool {
    let s = |i: usize| w.get(i).map(String::as_str).unwrap_or("");
    let rule = |i: usize| s(i) == "INFERENCE" && matches!(s(i + 1), "RULE" | "RULES");
    match s(0) {
        "CREATE" => {
            let i = if s(1) == "OR" && s(2) == "REPLACE" { 3 } else { 1 };
            s(i) == "PREDICATE" || rule(i)
        }
        "DROP" => s(1) == "PREDICATE" || rule(1) || (s(1) == "TEST" && s(2) == "FROM" && rule(3)),
        "ADD" => s(1) == "TEST" && s(2) == "TO" && rule(3),
        "TEST" | "APPROVE" | "DENY" => rule(1),
        "MAP" | "UNMAP" => s(1) == "TOOL",
        "CONFIRM" => matches!(s(1), "FACT" | "FILE"),
        "FORGET" => s(1) == "FACT",
        "PROVE" => true,
        "SHOW" => matches!(s(1), "PROOF" | "PREDICATES") || rule(1) || (s(1) == "FACT" && s(2) == "MAPPINGS") || (s(1) == "RULE" && s(2) == "PROBLEMS") || (s(1) == "OUTDATED" && s(2) == "MEMORY"),
        _ => false,
    }
}

impl<'a> P<'a> {
    pub(super) fn reasoning(&mut self) -> R<String> {
        let first = self.peek_word().unwrap_or_default();
        self.p.next_token();
        let sql = match first.as_str() {
            "CREATE" => {
                if self.eat("OR") {
                    self.expect("REPLACE")?;
                }
                if self.eat("PREDICATE") {
                    self.create_predicate()?
                } else {
                    let (name, scope) = self.rule_name()?;
                    self.expect("AS")?;
                    format!("SELECT memory.create_rule({scope}, {name}, {}) AS version", self.text("the rule, in $$ … $$")?.sql())
                }
            }
            "DROP" => {
                if self.eat("PREDICATE") {
                    let name = lit(&self.name_or_text("a predicate")?);
                    format!("SELECT memory.drop_predicate({}, {name})", self.in_scope()?)
                } else if self.eat("TEST") {
                    self.expect("FROM")?;
                    format!("SELECT memory.drop_rule_test({})", self.rule_test()?)
                } else {
                    let (name, scope) = self.rule_name()?;
                    format!("SELECT memory.drop_rule({scope}, {name})")
                }
            }
            "ADD" => {
                self.expect("TEST")?;
                self.expect("TO")?;
                format!("SELECT memory.add_rule_test({}) AS test_id", self.rule_test()?)
            }
            "TEST" => {
                self.expect("INFERENCE")?;
                if self.eat("RULES") {
                    format!("SELECT * FROM memory.test_rules({})", self.in_scope()?)
                } else {
                    self.expect("RULE")?;
                    let name = lit(&self.ident("a rule name")?);
                    format!("SELECT * FROM memory.test_rules({}, {name})", self.in_scope()?)
                }
            }
            "APPROVE" | "DENY" => {
                let (name, scope) = self.rule_name()?;
                let reason = if self.eat("BECAUSE") { Some(self.text("a reason")?) } else { None };
                format!("SELECT memory.decide_rule({scope}, {name}, {}, {}) AS status", first == "APPROVE", opt_text(&reason))
            }
            "MAP" => self.map_tool()?,
            "UNMAP" => {
                self.expect("TOOL")?;
                let tool = lit(&self.ident("a tool name")?);
                self.expect("FROM")?;
                self.expect("FACTS")?;
                format!("SELECT memory.unmap_tool({}, {tool})", self.in_scope()?)
            }
            "CONFIRM" if self.eat("FILE") => {
                format!("SELECT memory.confirm_file({}) AS file", self.text("a file's id, as SHOW OUTDATED MEMORY gives it")?.sql())
            }
            "CONFIRM" | "FORGET" => {
                self.expect("FACT")?;
                let id = self.text("a fact id")?.uuid();
                format!("SELECT memory.{}_fact({id}) AS fact_id", if first == "CONFIRM" { "confirm" } else { "retract" })
            }
            "PROVE" => {
                let pred = lit(&self.name_or_text("a predicate")?);
                self.expect_tok(Token::LParen, "(")?;
                let subject = self.text("what it is about, in quotes")?.sql();
                let mut object = "NULL".to_string();
                if self.eat_tok(Token::Comma) {
                    object = match self.peek() {
                        // a variable (X): every value
                        Token::Word(ref w) if w.quote_style.is_none() && w.value.starts_with(|c: char| c.is_ascii_uppercase() || c == '_') => {
                            self.p.next_token();
                            "NULL".into()
                        }
                        Token::Number(..) | Token::Minus => lit(&self.number("a number")?.to_string()),
                        Token::Word(ref w) if matches!(w.value.to_ascii_lowercase().as_str(), "true" | "false") => {
                            self.p.next_token();
                            lit(&w.value.to_lowercase())
                        }
                        _ => self.text("a value in quotes, or a variable like X for every value")?.sql(),
                    };
                }
                self.expect_tok(Token::RParen, ")")?;
                let scope = self.in_scope()?;
                let trust = if self.eat("TRUST") { format!(", {}", lit(&self.ident("verified, stated or inferred")?)) } else { String::new() };
                format!("SELECT * FROM memory.prove({scope}, {pred}, {subject}, {object}{trust})")
            }
            "SHOW" => {
                let what = self.peek_word().unwrap_or_default();
                self.p.next_token();
                if what == "PROOF" {
                    format!("SELECT * FROM memory.show_proof({})", self.text("a proof id")?.uuid())
                } else {
                    let f = match what.as_str() {
                        "PREDICATES" => "show_predicates",
                        "INFERENCE" => { self.expect("RULES")?; "show_rules" }
                        "FACT" => { self.expect("MAPPINGS")?; "show_mappings" }
                        "OUTDATED" => { self.expect("MEMORY")?; "show_outdated" }
                        _ => { self.expect("PROBLEMS")?; "show_problems" }
                    };
                    format!("SELECT * FROM memory.{f}({})", self.in_scope()?)
                }
            }
            _ => return self.err("an Agentgres statement"),
        };
        self.end()?;
        Ok(sql)
    }

    /// IN scope, as a SQL literal.
    pub(super) fn in_scope(&mut self) -> R<String> {
        self.expect("IN")?;
        Ok(lit(&self.ident("a memory scope")?))
    }

    /// INFERENCE RULE r IN scope GIVEN (…) EXPECT (…), as the arguments of the functions that add and drop a test
    fn rule_test(&mut self) -> R<String> {
        let (name, scope) = self.rule_name()?;
        self.expect("GIVEN")?;
        let given = self.raw_parenthesized()?;
        self.expect("EXPECT")?;
        let expect = self.raw_parenthesized()?;
        Ok(format!("{scope}, {name}, {}, {}", lit(&given), lit(&expect)))
    }

    /// INFERENCE RULE r IN scope, as SQL literals: (rule, scope).
    fn rule_name(&mut self) -> R<(String, String)> {
        self.expect("INFERENCE")?;
        self.expect("RULE")?;
        let name = lit(&self.ident("a rule name")?);
        Ok((name, self.in_scope()?))
    }

    fn create_predicate(&mut self) -> R<String> {
        let name = lit(&self.name_or_text("a predicate name")?);
        let mut d = Map::new();
        if self.eat("INVERSE") {
            self.expect("OF")?;
            d.insert("inverse_of".into(), json!(self.name_or_text("a predicate")?));
        } else {
            self.expect_tok(Token::LParen, "(")?;
            self.expect("SUBJECT")?;
            d.insert("subject".into(), json!(self.name_or_text("a kind of thing, like service")?));
            if self.eat_tok(Token::Comma) {
                self.expect("OBJECT")?;
                d.insert("object".into(), json!(self.name_or_text("a kind of thing, text, numeric or boolean")?));
                if self.eat("CHECK") {
                    self.expect("IN")?;
                    self.expect_tok(Token::LParen, "(")?;
                    let mut allowed = Vec::new();
                    loop {
                        allowed.push(json!(self.literal("an allowed value")?));
                        if !self.eat_tok(Token::Comma) {
                            break;
                        }
                    }
                    self.expect_tok(Token::RParen, ")")?;
                    d.insert("check".into(), Value::Array(allowed));
                }
            }
            self.expect_tok(Token::RParen, ")")?;
        }
        let scope = self.in_scope()?;
        while !self.at_end() {
            if self.eat("MANY") {
                d.insert("many".into(), json!(true));
            } else if self.eat("FRESH") {
                self.expect("FOR")?;
                d.insert("fresh_for".into(), json!(self.literal("an interval, like '5 minutes'")?));
            } else if self.eat("CLOSED") {
                self.expect("WHEN")?;
                d.insert("closed_when".into(), json!(self.name_or_text("a predicate that says it was checked")?));
            } else if self.eat("ALSO") {
                self.expect("CALLED")?;
                self.expect_tok(Token::LParen, "(")?;
                let mut names = Vec::new();
                loop {
                    names.push(json!(self.name_or_text("another name")?));
                    if !self.eat_tok(Token::Comma) {
                        break;
                    }
                }
                self.expect_tok(Token::RParen, ")")?;
                d.insert("also_called".into(), Value::Array(names));
            } else if self.eat("DESCRIPTION") {
                d.insert("description".into(), json!(self.literal("a description")?));
            } else {
                return self.err("MANY, FRESH FOR, CLOSED WHEN, ALSO CALLED or DESCRIPTION");
            }
        }
        Ok(format!("SELECT memory.create_predicate({scope}, {name}, {}) AS predicate", jsonb(&Value::Object(d))))
    }

    fn map_tool(&mut self) -> R<String> {
        self.expect("TOOL")?;
        let tool = lit(&self.ident("a tool name")?);
        self.expect("TO")?;
        self.expect("FACTS")?;
        let scope = self.in_scope()?;
        self.expect("SUBJECT")?;
        // an argument (:name) or a path into the result
        let subject = match self.peek() {
            Token::Placeholder(ref p) if p.starts_with(':') => {
                self.p.next_token();
                p.clone()
            }
            Token::Colon => {
                self.p.next_token();
                format!(":{}", self.word_as_written("one of the tool's parameters")?)
            }
            _ => self.literal("one of the tool's parameters (:name) or a path into its result ('$.name')")?,
        };
        self.expect_tok(Token::LParen, "(")?;
        let mut fields = Vec::new();
        loop {
            let mut f = Map::new();
            f.insert("predicate".into(), json!(self.name_or_text("a predicate")?));
            self.expect_tok(Token::Eq, "=")?;
            if self.eat("EACH") {
                f.insert("each".into(), json!(true));
                f.insert("path".into(), json!(self.literal("a path, like '$.items[*].name'")?));
            } else {
                match self.value()? {
                    Value::String(s) if s.starts_with('$') => f.insert("path".into(), json!(s)),
                    v => f.insert("value".into(), v),
                };
            }
            fields.push(Value::Object(f));
            if !self.eat_tok(Token::Comma) {
                break;
            }
        }
        self.expect_tok(Token::RParen, ")")?;
        Ok(format!("SELECT memory.map_tool({scope}, {tool}, {}, {})", Text::Lit(subject).sql(), jsonb(&Value::Array(fields))))
    }
}
