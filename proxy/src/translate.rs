//! Native AgentSQL statements → calls to the `agentsql.*` SQL functions.
//!
//! The SQL text is tokenized with the PostgreSQL dialect and split into statements. A statement that
//! starts with AgentSQL syntax (`CREATE AGENT`, `RUN AGENT`, …) is parsed with DataFusion's `DFParser`
//! over its tokens, using the "wrap DFParser and handle custom statements yourself" pattern, and
//! rewritten into a `SELECT agentsql.…(…)`. Every other statement is passed through byte for byte, so
//! ordinary Postgres SQL is never reinterpreted.

use datafusion_sql::parser::DFParserBuilder;
use datafusion_sql::sqlparser::dialect::PostgreSqlDialect;
use datafusion_sql::sqlparser::parser::Parser;
use datafusion_sql::sqlparser::tokenizer::{Location, Token, TokenWithSpan, Tokenizer};
use serde_json::{json, Map, Value};

/// Result of translating one query string.
#[derive(Debug, PartialEq)]
pub enum Translation {
    /// No AgentSQL statements: send the original text unchanged.
    Unchanged,
    /// At least one AgentSQL statement was rewritten.
    Rewritten(String),
}

/// Translate a query string that may contain several statements.
/// `Err` means an AgentSQL statement was recognised but is not valid.
pub fn translate(sql: &str) -> Result<Translation, String> {
    let dialect = PostgreSqlDialect {};
    let tokens = match Tokenizer::new(&dialect, sql).tokenize_with_location() {
        Ok(t) => t,
        Err(_) => return Ok(Translation::Unchanged), // not ours to judge; Postgres will report it
    };
    let index = LineIndex::new(sql);
    let mut out = String::with_capacity(sql.len());
    let mut changed = false;
    let mut piece: Vec<TokenWithSpan> = Vec::new();
    let mut piece_start = 0usize;
    let flush = |piece: &mut Vec<TokenWithSpan>, start: usize, end: usize, out: &mut String, changed: &mut bool| -> Result<(), String> {
        if is_native(piece) {
            // keep the original whitespace and comments around the statement
            let solid: Vec<&TokenWithSpan> = piece.iter().filter(|t| !matches!(t.token, Token::Whitespace(_))).collect();
            let (a, b) = (index.offset(solid[0].span.start), index.offset(solid[solid.len() - 1].span.end));
            out.push_str(&sql[start..a.max(start)]);
            out.push_str(&translate_statement(std::mem::take(piece), sql, &index)?);
            out.push_str(&sql[b.min(end)..end]);
            *changed = true;
        } else {
            out.push_str(&sql[start..end]);
            piece.clear();
        }
        Ok(())
    };
    for t in tokens {
        if t.token == Token::SemiColon {
            let at = index.offset(t.span.start);
            flush(&mut piece, piece_start, at, &mut out, &mut changed)?;
            out.push(';');
            piece_start = at + 1;
        } else {
            piece.push(t);
        }
    }
    flush(&mut piece, piece_start, sql.len(), &mut out, &mut changed)?;
    Ok(if changed { Translation::Rewritten(out) } else { Translation::Unchanged })
}

// ---------------------------------------------------------------- recognising native statements

fn words(tokens: &[TokenWithSpan], n: usize) -> Vec<String> {
    tokens
        .iter()
        .filter(|t| !matches!(t.token, Token::Whitespace(_)))
        .take(n)
        .map(|t| match &t.token {
            Token::Word(w) if w.quote_style.is_none() => w.value.to_ascii_uppercase(),
            Token::Word(w) => format!("\"{}\"", w.value),
            other => other.to_string(),
        })
        .collect()
}

/// Does this statement start with AgentSQL syntax? Postgres statements that share a first keyword
/// (`CREATE POLICY … ON table`, `SHOW search_path`) are left alone.
fn is_native(tokens: &[TokenWithSpan]) -> bool {
    let w = words(tokens, 8);
    // connections (docs/connections.md): Postgres has no CONNECTION object
    if matches!(w.first().map(String::as_str), Some("ALTER" | "DROP" | "REFRESH")) && w.get(1).map(String::as_str) == Some("CONNECTION") {
        return true;
    }
    // DROP APP: Postgres has no APP object
    if w.first().map(String::as_str) == Some("DROP") && w.get(1).map(String::as_str) == Some("APP") {
        return true;
    }
    if grants::is_access(&words(tokens, 64)) {
        return true;
    }
    if more::is_more(&w) || reasoning::is_reasoning(&w) {
        return true;
    }
    let s = |i: usize| w.get(i).map(String::as_str).unwrap_or("");
    match s(0) {
        "CREATE" => {
            let i = if s(1) == "OR" && s(2) == "REPLACE" { 3 } else { 1 };
            match s(i) {
                "MODEL" | "TOOL" | "AGENT" | "SKILL" => true,
                // AgentSQL Apps (docs/design/18-apps.md); Postgres has neither statement
                "ENTITY" | "ACTION" | "SURFACE" => true,
                "CONNECTION" => true,
                "MEMORY" => s(i + 1) == "SCOPE",
                // evals, budgets, automations and mocks (translate/more.rs)
                k if more::CREATES.contains(&k) => true,
                // AgentSQL: CREATE POLICY p ON TOOL t …   Postgres RLS: CREATE POLICY p ON table [AS|FOR|TO|USING|WITH …]
                "POLICY" => match s(i + 3) {
                    "TOOL" | "AGENT" | "SKILL" => {
                        !matches!(s(i + 4), "" | "FOR" | "AS" | "TO" | "USING" | "WITH" | "." | ";")
                    }
                    "ALL" => s(i + 4) == "AGENTS",
                    _ => false,
                },
                _ => false,
            }
        }
        "RUN" => s(1) == "AGENT",
        "APPROVE" | "DENY" => matches!(s(1), "APPROVAL" | "PLAN"),
        "CANCEL" | "REPLAY" => s(1) == "RUN",
        "SHOW" => matches!(s(1), "RUNS" | "RUN" | "APPROVALS" | "AGENTS" | "TOOLS" | "POLICIES" | "MODELS" | "SKILLS" | "CONNECTIONS" | "CONNECTION" | "APPS" | "APP"),
        "ATTACH" | "DETACH" => s(1) == "SKILL",
        "TEST" => matches!(s(1), "POLICY" | "POLICIES"),
        "PIN" | "UNPIN" | "ACCEPT" => matches!(s(1), "SURFACE" | "APP"),
        "ADD" => s(1) == "TEST" && s(2) == "TO" && s(3) == "POLICY",
        _ => false,
    }
}

// ---------------------------------------------------------------- source positions

struct LineIndex<'a> {
    src: &'a str,
    starts: Vec<usize>,
}
impl<'a> LineIndex<'a> {
    fn new(src: &'a str) -> Self {
        let mut starts = vec![0];
        starts.extend(src.match_indices('\n').map(|(i, _)| i + 1));
        Self { src, starts }
    }
    /// Byte offset of a 1-based (line, column-in-characters) location.
    fn offset(&self, loc: Location) -> usize {
        if loc.line == 0 {
            return self.src.len();
        }
        let start = self.starts.get(loc.line as usize - 1).copied().unwrap_or(self.src.len());
        self.src[start..]
            .char_indices()
            .nth(loc.column as usize - 1)
            .map(|(i, _)| start + i)
            .unwrap_or(self.src.len())
    }
}

// ---------------------------------------------------------------- SQL emission helpers

/// A text value: a literal, or a bind parameter ($1) passed through for the extended protocol.
#[derive(Debug, Clone)]
enum Text {
    Lit(String),
    Param(String),
}
impl Text {
    fn sql(&self) -> String {
        match self {
            Text::Lit(s) => lit(s),
            Text::Param(p) => format!("{p}::text"),
        }
    }
    fn uuid(&self) -> String {
        match self {
            Text::Lit(s) => format!("{}::uuid", lit(s)),
            Text::Param(p) => format!("{p}::uuid"),
        }
    }
}

fn lit(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}
fn jsonb(v: &Value) -> String {
    format!("{}::jsonb", lit(&v.to_string()))
}
fn opt_text(t: &Option<Text>) -> String {
    t.as_ref().map(Text::sql).unwrap_or_else(|| "NULL".into())
}

// ---------------------------------------------------------------- the statement parser

struct P<'a> {
    p: Parser<'a>,
    src: &'a str,
    index: &'a LineIndex<'a>,
}

type R<T> = Result<T, String>;

impl<'a> P<'a> {
    fn peek(&self) -> Token {
        self.p.peek_token().token
    }
    fn peek_word(&self) -> Option<String> {
        match self.p.peek_token().token {
            Token::Word(w) if w.quote_style.is_none() => Some(w.value.to_ascii_uppercase()),
            _ => None,
        }
    }
    fn is(&self, kw: &str) -> bool {
        self.peek_word().as_deref() == Some(kw)
    }
    fn eat(&mut self, kw: &str) -> bool {
        if self.is(kw) {
            self.p.next_token();
            true
        } else {
            false
        }
    }
    fn err<T>(&self, what: &str) -> R<T> {
        let t = self.p.peek_token();
        let near = if t.token == Token::EOF { "end of statement".to_string() } else { format!("\"{}\"", t.token) };
        Err(format!("Agentgres syntax error: expected {what} near {near} (line {}, column {})", t.span.start.line, t.span.start.column))
    }
    fn expect(&mut self, kw: &str) -> R<()> {
        if self.eat(kw) { Ok(()) } else { self.err(kw) }
    }
    fn expect_tok(&mut self, tok: Token, what: &str) -> R<()> {
        if self.peek() == tok {
            self.p.next_token();
            Ok(())
        } else {
            self.err(what)
        }
    }
    fn eat_tok(&mut self, tok: Token) -> bool {
        if self.peek() == tok {
            self.p.next_token();
            true
        } else {
            false
        }
    }
    /// An identifier, folded to lower case unless quoted (as Postgres does).
    fn ident(&mut self, what: &str) -> R<String> {
        match self.peek() {
            Token::Word(w) => {
                self.p.next_token();
                Ok(if w.quote_style.is_some() { w.value } else { w.value.to_lowercase() })
            }
            _ => self.err(what),
        }
    }
    /// A skill's name: skill names have hyphens, so they are written quoted, as an identifier or a string.
    fn skill_name(&mut self) -> R<String> {
        match self.peek() {
            Token::SingleQuotedString(_) => self.literal("a skill name"),
            _ => self.ident("a skill name"),
        }
    }
    fn ident_list(&mut self, what: &str) -> R<Vec<String>> {
        self.expect_tok(Token::LParen, "(")?;
        let mut v = Vec::new();
        if self.eat_tok(Token::RParen) {
            return Ok(v);
        }
        loop {
            v.push(self.ident(what)?);
            if self.eat_tok(Token::Comma) {
                continue;
            }
            self.expect_tok(Token::RParen, ", or )")?;
            return Ok(v);
        }
    }
    fn text(&mut self, what: &str) -> R<Text> {
        match self.peek() {
            Token::SingleQuotedString(s) | Token::EscapedStringLiteral(s) | Token::NationalStringLiteral(s) => {
                self.p.next_token();
                Ok(Text::Lit(s))
            }
            Token::DollarQuotedString(d) => {
                self.p.next_token();
                Ok(Text::Lit(d.value))
            }
            Token::Placeholder(p) if p.starts_with('$') => {
                self.p.next_token();
                Ok(Text::Param(p))
            }
            _ => self.err(what),
        }
    }
    fn literal(&mut self, what: &str) -> R<String> {
        match self.text(what)? {
            Text::Lit(s) => Ok(s),
            Text::Param(_) => Err(format!("Agentgres: {what} must be a literal here, not a bind parameter")),
        }
    }
    fn number(&mut self, what: &str) -> R<Value> {
        let neg = self.eat_tok(Token::Minus);
        match self.peek() {
            Token::Number(n, _) => {
                self.p.next_token();
                let n = if neg { format!("-{n}") } else { n };
                if let Ok(i) = n.parse::<i64>() {
                    Ok(json!(i))
                } else {
                    n.parse::<f64>().map(|f| json!(f)).map_err(|_| format!("Agentgres: bad number {n}"))
                }
            }
            _ => self.err(what),
        }
    }
    fn at_end(&self) -> bool {
        self.peek() == Token::EOF
    }
    fn end(&self) -> R<()> {
        if self.at_end() { Ok(()) } else { self.err("end of statement") }
    }
    /// Source text of the tokens up to (not including) the matching close paren; consumes the paren.
    fn raw_parenthesized(&mut self) -> R<String> {
        self.expect_tok(Token::LParen, "(")?;
        let (mut depth, mut first, mut last) = (0i32, None::<Location>, None::<Location>);
        loop {
            let t = self.p.next_token();
            match t.token {
                Token::EOF => return Err("Agentgres syntax error: unclosed parenthesis".into()),
                Token::LParen => depth += 1,
                Token::RParen if depth == 0 => break,
                Token::RParen => depth -= 1,
                _ => {}
            }
            first.get_or_insert(t.span.start);
            last = Some(t.span.end);
        }
        match (first, last) {
            (Some(a), Some(b)) => Ok(self.src[self.index.offset(a)..self.index.offset(b)].trim().to_string()),
            _ => Err("Agentgres syntax error: empty expression".into()),
        }
    }
    /// Source text of everything until a top-level `WITH (` or the end of the statement.
    fn raw_until_with(&mut self) -> R<String> {
        let (mut depth, mut first, mut last) = (0i32, None::<Location>, None::<Location>);
        loop {
            if depth == 0 && (self.at_end() || (self.is("WITH") && self.p.peek_nth_token(1).token == Token::LParen)) {
                break;
            }
            let t = self.p.next_token();
            match t.token {
                Token::LParen => depth += 1,
                Token::RParen => depth -= 1,
                _ => {}
            }
            first.get_or_insert(t.span.start);
            last = Some(t.span.end);
        }
        match (first, last) {
            (Some(a), Some(b)) => Ok(self.src[self.index.offset(a)..self.index.offset(b)].trim().to_string()),
            _ => self.err("an input expression"),
        }
    }

    // ------------------------------------------------------------ WITH (key = value, flag, …)

    fn options(&mut self) -> R<Map<String, Value>> {
        let mut m = Map::new();
        self.expect_tok(Token::LParen, "(")?;
        if self.eat_tok(Token::RParen) {
            return Ok(m);
        }
        loop {
            let key = self.ident("an option name")?;
            let v = if self.eat_tok(Token::Eq) { self.value()? } else { Value::Bool(true) };
            m.insert(key, v);
            if self.eat_tok(Token::Comma) {
                continue;
            }
            self.expect_tok(Token::RParen, ", or )")?;
            return Ok(m);
        }
    }
    fn value(&mut self) -> R<Value> {
        if self.eat("JSON") {
            let s = self.literal("a JSON string")?;
            return serde_json::from_str(&s).map_err(|e| format!("Agentgres: invalid JSON: {e}"));
        }
        match self.peek() {
            Token::Number(..) | Token::Minus => self.number("a number"),
            Token::LParen => {
                self.p.next_token();
                let mut v = Vec::new();
                if !self.eat_tok(Token::RParen) {
                    loop {
                        v.push(self.value()?);
                        if self.eat_tok(Token::Comma) {
                            continue;
                        }
                        self.expect_tok(Token::RParen, ", or )")?;
                        break;
                    }
                }
                Ok(Value::Array(v))
            }
            Token::Word(w) if w.quote_style.is_none() => {
                self.p.next_token();
                Ok(match w.value.to_ascii_lowercase().as_str() {
                    "true" | "on" => Value::Bool(true),
                    "false" | "off" => Value::Bool(false),
                    "null" => Value::Null,
                    other => Value::String(other.to_string()),
                })
            }
            _ => Ok(Value::String(self.literal("a value")?)),
        }
    }

    // ------------------------------------------------------------ types and field lists

    /// A SQL or JSON-schema type name → JSON-schema type.
    fn type_name(&mut self) -> R<String> {
        let w = self.ident("a type")?;
        if w == "double" {
            self.eat("PRECISION");
        }
        if w == "character" {
            self.eat("VARYING");
        }
        if self.eat_tok(Token::LParen) {
            // varchar(100), numeric(10,2): size is ignored
            while !self.eat_tok(Token::RParen) {
                if self.at_end() {
                    return self.err(")");
                }
                self.p.next_token();
            }
        }
        let elem = match w.as_str() {
            "text" | "string" | "varchar" | "character" | "char" | "uuid" | "date" | "timestamp" | "timestamptz" => "string",
            "int" | "integer" | "int4" | "int8" | "bigint" | "smallint" => "integer",
            "numeric" | "number" | "decimal" | "float" | "float8" | "real" | "double" => "number",
            "bool" | "boolean" => "boolean",
            "json" | "jsonb" | "object" => "object",
            "array" => "array",
            other => return Err(format!("Agentgres: unknown type \"{other}\" (use text, integer, numeric, boolean, jsonb or a type with [])")),
        };
        // text[] and the like: an array of that type ("array:string"; fields() splits it into type and items)
        if self.eat_tok(Token::LBracket) {
            self.expect_tok(Token::RBracket, "]")?;
            return Ok(if elem == "array" { "array".into() } else { format!("array:{elem}") });
        }
        Ok(elem.to_string())
    }

    /// name type [OPTIONAL|REQUIRED] [DESCRIPTION 'd'] [[CHECK] IN ('a','b')], …
    fn fields(&mut self) -> R<Vec<Map<String, Value>>> {
        self.expect_tok(Token::LParen, "(")?;
        let mut out = Vec::new();
        loop {
            let mut f = Map::new();
            f.insert("name".into(), json!(self.ident("a field name")?));
            let t = self.type_name()?;
            match t.split_once(':') {
                Some((arr, elem)) => {
                    f.insert("type".into(), json!(arr));
                    f.insert("items".into(), json!({ "type": elem }));
                }
                None => {
                    f.insert("type".into(), json!(t));
                }
            }
            loop {
                if self.eat("OPTIONAL") || self.eat("NULL") {
                    f.insert("required".into(), json!(false));
                } else if self.eat("REQUIRED") {
                    f.insert("required".into(), json!(true));
                } else if self.is("NOT") {
                    self.p.next_token();
                    self.expect("NULL")?;
                    f.insert("required".into(), json!(true));
                } else if self.eat("DESCRIPTION") || self.eat("COMMENT") {
                    f.insert("description".into(), json!(self.literal("a description")?));
                } else if self.is("CHECK") || self.is("IN") {
                    self.eat("CHECK");
                    self.expect("IN")?;
                    match self.value()? {
                        Value::Array(v) => f.insert("enum".into(), Value::Array(v)),
                        _ => return self.err("a list of allowed values"),
                    };
                } else {
                    break;
                }
            }
            out.push(f);
            if self.eat_tok(Token::Comma) {
                continue;
            }
            self.expect_tok(Token::RParen, ", or )")?;
            return Ok(out);
        }
    }

    // ------------------------------------------------------------ statements

    fn statement(&mut self) -> R<String> {
        let first = self.peek_word().unwrap_or_default();
        let sql = match first.as_str() {
            "CREATE" if matches!(self.p.peek_nth_token(1).token, Token::Word(ref w) if w.value.eq_ignore_ascii_case("PRINCIPAL")) => {
                self.p.next_token();
                self.create_principal()?
            }
            "CREATE" => {
                self.p.next_token();
                if self.eat("OR") {
                    self.expect("REPLACE")?; // every CREATE makes a new version; OR REPLACE is accepted for familiarity
                }
                match self.peek_word().as_deref() {
                    Some("MODEL") => self.create_model()?,
                    Some("TOOL") => self.create_tool()?,
                    Some("AGENT") => self.create_agent()?,
                    Some("POLICY") => self.create_policy()?,
                    Some("SKILL") => self.create_skill()?,
                    Some("MEMORY") => self.create_memory_scope()?,
                    Some("ENTITY") => self.create_entity()?,
                    Some("ACTION") => self.create_action()?,
                    Some("SURFACE") => self.create_surface()?,
                    Some("CONNECTION") => self.create_connection()?,
                    _ => return self.err("MODEL, TOOL, AGENT, POLICY, SKILL, MEMORY SCOPE, ENTITY, ACTION, SURFACE or CONNECTION"),
                }
            }
            "GRANT" | "REVOKE" => self.grant_or_revoke()?,
            "ALTER" if matches!(self.p.peek_nth_token(1).token, Token::Word(ref w) if w.value.eq_ignore_ascii_case("CONNECTION")) => self.alter_connection()?,
            "DROP" | "REFRESH" => self.drop_or_refresh_connection()?,
            "ALTER" => self.alter_access()?,
            "SET" => self.set_security_mode()?,
            "RUN" => self.run_agent()?,
            "APPROVE" | "DENY" => self.decide()?,
            "CANCEL" => {
                self.p.next_token();
                self.expect("RUN")?;
                let id = self.text("a run id")?;
                let reason = if self.eat("BECAUSE") { Some(self.text("a reason")?) } else { None };
                format!("SELECT agentsql.cancel_run({}, true, {}) AS cancelled", id.uuid(), opt_text(&reason))
            }
            "REPLAY" => {
                self.p.next_token();
                self.expect("RUN")?;
                let id = self.text("a run id")?;
                let o = if self.eat("WITH") { self.options()? } else { Map::new() };
                format!("SELECT agentsql.replay_run({}, {}) AS run_id", id.uuid(), jsonb(&Value::Object(o)))
            }
            "SHOW" => self.show()?,
            "ATTACH" | "DETACH" => {
                let attach = first == "ATTACH";
                self.p.next_token();
                self.expect("SKILL")?;
                let skill = self.ident("a skill name")?;
                self.expect(if attach { "TO" } else { "FROM" })?;
                self.eat("AGENT");
                let agent = self.ident("an agent name")?;
                format!("SELECT agentsql.{}({}, {})", if attach { "attach_skill" } else { "detach_skill" }, lit(&agent), lit(&skill))
            }
            "TEST" => {
                self.p.next_token();
                if self.eat("POLICIES") {
                    "SELECT agentsql.test_policies(NULL) AS result".to_string()
                } else {
                    self.expect("POLICY")?;
                    let name = self.ident("a policy name")?;
                    format!("SELECT agentsql.test_policies({}) AS result", lit(&name))
                }
            }
            "PIN" | "UNPIN" | "ACCEPT" => {
                // PIN SURFACE|APP s [VERSION n] | UNPIN SURFACE|APP s | ACCEPT SURFACE|APP s VERSION n
                self.p.next_token();
                let (kind, what) = if self.eat("APP") { ("app", "an app name") } else { self.expect("SURFACE")?; ("surface", "a surface name") };
                let name = self.ident(what)?;
                let version = if self.eat("VERSION") { Some(self.number("a version")?) } else { None };
                match first.as_str() {
                    "PIN" => format!("SELECT agentsql.pin_{kind}({}, {}) AS version", lit(&name), version.map(|v| v.to_string()).unwrap_or_else(|| "NULL".into())),
                    "UNPIN" => format!("SELECT agentsql.unpin_{kind}({})", lit(&name)),
                    _ => format!("SELECT agentsql.accept_{kind}({}, {})", lit(&name),
                                 version.ok_or(format!("Agentgres: ACCEPT {} needs VERSION n", kind.to_uppercase()))?),
                }
            }
            "ADD" => {
                // ADD TEST TO POLICY name CONTEXT 'json' EXPECT PASS|FAIL
                self.p.next_token();
                self.expect("TEST")?;
                self.expect("TO")?;
                self.expect("POLICY")?;
                let name = self.ident("a policy name")?;
                self.expect("CONTEXT")?;
                self.eat("JSON");
                let s = self.literal("a JSON context")?;
                let ctx: Value = serde_json::from_str(&s).map_err(|e| format!("Agentgres: invalid JSON context: {e}"))?;
                self.expect("EXPECT")?;
                let expected = if self.eat("PASS") { "pass" } else if self.eat("FAIL") { "fail" } else { return self.err("PASS or FAIL") };
                format!("SELECT agentsql.create_policy_test({}, {}, {}) AS test_id", lit(&name), jsonb(&ctx), lit(expected))
            }
            _ => return self.err("an Agentgres statement"),
        };
        self.end()?;
        Ok(sql)
    }

    // ------------------------------------------------------------ connections (docs/connections.md)

    /// CREATE CONNECTION name FROM CATALOG [entry] [WITH (…)] | CREATE CONNECTION name URL '…' [WITH (…)]
    /// The database records the request; Studio or an executor connects (it has the key and the network).
    fn create_connection(&mut self) -> R<String> {
        self.expect("CONNECTION")?;
        let name = self.ident("a connection name")?;
        let (connector, url) = if self.eat("FROM") {
            self.expect("CATALOG")?;
            let entry = if matches!(self.peek(), Token::Word(ref w) if !w.value.eq_ignore_ascii_case("WITH")) { self.ident("a catalog entry")? } else { name.clone() };
            (Some(entry), None)
        } else if self.eat("URL") {
            (None, Some(self.literal("an MCP server URL")?))
        } else {
            return self.err("FROM CATALOG or URL '…'");
        };
        let o = if self.eat("WITH") { self.options()? } else { Map::new() };
        let opt = |v: &Option<String>| v.as_deref().map(lit).unwrap_or_else(|| "NULL".into());
        Ok(format!("SELECT * FROM agentsql.create_connection({}, {}, {}, {})", lit(&name), opt(&connector), opt(&url), jsonb(&Value::Object(o))))
    }

    /// ALTER CONNECTION name SHARE WITH (agent, …) | SHARE WITH ALL AGENTS (Pingu always has it)
    fn alter_connection(&mut self) -> R<String> {
        self.expect("ALTER")?;
        self.expect("CONNECTION")?;
        let name = self.ident("a connection name")?;
        self.expect("SHARE")?;
        self.expect("WITH")?;
        if self.eat("ALL") {
            self.expect("AGENTS")?;
            return Ok(format!("SELECT agentsql.share_connection({}, NULL) AS shared_with", lit(&name)));
        }
        let agents = self.ident_list("an agent name")?;
        if agents.is_empty() {
            return Err("Agentgres: SHARE WITH needs at least one agent, or ALL AGENTS".into());
        }
        Ok(format!("SELECT agentsql.share_connection({}, ARRAY[{}]::text[]) AS shared_with", lit(&name),
                   agents.iter().map(|a| lit(a)).collect::<Vec<_>>().join(", ")))
    }

    /// DROP CONNECTION [IF EXISTS] name | REFRESH CONNECTION name
    /// DROP CONNECTION c [IF EXISTS], REFRESH CONNECTION c, DROP APP a [IF EXISTS]
    fn drop_or_refresh_connection(&mut self) -> R<String> {
        let drop = self.eat("DROP");
        if !drop {
            self.expect("REFRESH")?;
        }
        if drop && self.eat("APP") {
            let if_exists = self.eat("IF") && { self.expect("EXISTS")?; true };
            let name = self.ident("an app name")?;
            return Ok(format!("SELECT agentsql.drop_app({}, {}) AS dropped", lit(&name), if_exists));
        }
        self.expect("CONNECTION")?;
        let if_exists = drop && self.eat("IF") && { self.expect("EXISTS")?; true };
        let name = self.ident("a connection name")?;
        Ok(if drop {
            format!("SELECT agentsql.drop_connection({}, {}) AS dropped", lit(&name), if_exists)
        } else {
            format!("SELECT * FROM agentsql.refresh_connection({})", lit(&name))
        })
    }

    /// IF NOT EXISTS: the statement does nothing when the tenant already has an object of that name.
    fn if_not_exists(&mut self) -> R<bool> {
        if !self.eat("IF") {
            return Ok(false);
        }
        self.expect("NOT")?;
        self.expect("EXISTS")?;
        Ok(true)
    }

    fn create_model(&mut self) -> R<String> {
        self.expect("MODEL")?;
        let keep = self.if_not_exists()?;
        let name = self.ident("a model name")?;
        let (mut provider, mut opts, mut secret) = (None, Map::new(), None);
        while !self.at_end() {
            if self.eat("PROVIDER") {
                provider = Some(match self.peek() {
                    Token::Word(_) => self.ident("a provider")?,
                    _ => self.literal("a provider")?,
                });
            } else if self.eat("WITH") {
                opts.extend(self.options()?);
            } else if self.eat("SECRET") {
                secret = Some(self.text("a secret reference such as 'env:ANTHROPIC_API_KEY'")?);
            } else {
                return self.err("PROVIDER, WITH or SECRET");
            }
        }
        let provider = provider.ok_or("Agentgres: CREATE MODEL needs PROVIDER")?;
        let call = format!("SELECT agentsql.create_model({}, {}, {}, {})", lit(&name), lit(&provider), jsonb(&Value::Object(opts)), opt_text(&secret));
        Ok(if keep {
            format!("{call} WHERE NOT EXISTS (SELECT 1 FROM agentsql.models WHERE tenant_id = agentsql.tenant() AND name = {})", lit(&name))
        } else {
            call
        })
    }

    /// CREATE MEMORY SCOPE [IF NOT EXISTS] name [WITH (option = value, …)]
    fn create_memory_scope(&mut self) -> R<String> {
        self.expect("MEMORY")?;
        self.expect("SCOPE")?;
        let keep = self.if_not_exists()?;
        let name = self.ident("a memory scope name")?;
        let opts = if self.eat("WITH") { self.options()? } else { Map::new() };
        let call = format!("SELECT memory.create_scope({}, {})", lit(&name), jsonb(&Value::Object(opts)));
        Ok(if keep {
            format!("{call} WHERE NOT EXISTS (SELECT 1 FROM memory.scopes WHERE tenant_id = agentsql.tenant() AND name = {})", lit(&name))
        } else {
            call
        })
    }

    /// CREATE SKILL name DESCRIPTION '…' [TOOLS (a, b)] [FILE 'path' AS $$…$$ …] [FRONTMATTER JSON '{…}'] [WITH (…)] AS $$body$$
    /// (clauses in any order; skill names have hyphens, so write them quoted: "data-analysis"),
    /// or CREATE SKILL name FROM PLAN '<plan id>': a draft skill written from a plan memory learned.
    fn create_skill(&mut self) -> R<String> {
        self.expect("SKILL")?;
        let name = self.skill_name()?;
        if self.eat("FROM") {
            self.expect("PLAN")?;
            return Ok(format!("SELECT memory.draft_skill_from_plan({}, {}) AS version", self.text("a plan id")?.uuid(), lit(&name)));
        }
        let (mut desc, mut body, mut tools, mut files, mut front, mut opts) = (None, None, Vec::new(), Vec::new(), None, Map::new());
        while !self.at_end() {
            if self.eat("DESCRIPTION") {
                desc = Some(self.text("a description")?);
            } else if self.eat("TOOLS") {
                tools = self.ident_list("a tool name")?;
            } else if self.eat("FILE") {
                let path = self.literal("a file path such as 'templates/report.md'")?;
                self.expect("AS")?;
                files.push((path, self.text("the file's content")?));
            } else if self.eat("FRONTMATTER") {
                front = Some(self.value()?);
            } else if self.eat("WITH") {
                opts.extend(self.options()?);
            } else if self.eat("AS") {
                body = Some(self.text("the skill's instructions")?);
            } else {
                return self.err("DESCRIPTION, TOOLS, FILE, FRONTMATTER, WITH or AS");
            }
        }
        let desc = desc.ok_or("Agentgres: CREATE SKILL needs DESCRIPTION")?;
        let body = body.ok_or("Agentgres: CREATE SKILL needs AS $$instructions$$")?;
        let files_sql = if files.is_empty() {
            "'{}'::jsonb".to_string()
        } else {
            format!("jsonb_build_object({})", files.iter().map(|(p, t)| format!("{}, {}", lit(p), t.sql())).collect::<Vec<_>>().join(", "))
        };
        Ok(format!(
            "SELECT agentsql.create_skill({}, {}, {}, jsonb_build_object('tools', {}, 'files', {}, 'frontmatter', {}) || {}) AS version",
            lit(&name),
            desc.sql(),
            body.sql(),
            jsonb(&json!(tools)),
            files_sql,
            jsonb(&front.unwrap_or_else(|| json!({}))),
            jsonb(&Value::Object(opts))
        ))
    }

    fn create_tool(&mut self) -> R<String> {
        self.expect("TOOL")?;
        let name = self.ident("a tool name")?;
        let (mut kind, mut params, mut desc, mut body, mut target, mut opts) = (None, Vec::new(), None, None, None::<Value>, Map::new());
        while !self.at_end() {
            if self.eat("KIND") {
                kind = Some(self.ident("a tool kind (sql, http, mcp, agent, code)")?);
            } else if self.eat("PARAMS") || self.eat("PARAMETERS") {
                params = self.fields()?;
            } else if self.eat("DESCRIPTION") || self.eat("COMMENT") {
                desc = Some(self.text("a description")?);
            } else if self.eat("AS") {
                body = Some(self.text("the tool body as a string or $$…$$")?);
            } else if self.eat("TARGET") {
                target = Some(self.target()?);
            } else if self.eat("WITH") {
                opts.extend(self.options()?);
            } else {
                return self.err("KIND, PARAMS, DESCRIPTION, AS, TARGET or WITH");
            }
        }
        let kind = kind.ok_or("Agentgres: CREATE TOOL needs KIND (sql, http, mcp, agent or code)")?;
        // a function tool's HTTP target is an endpoint that receives the standard function request
        if kind == "function" {
            if let Some(Value::Object(t)) = target.as_mut() {
                if t.contains_key("url") && !t.contains_key("http") {
                    let http = Value::Object(std::mem::take(t));
                    t.insert("http".into(), http);
                }
            }
            for k in ["signing_secret", "headers"] {
                if let Some(v) = opts.remove(k) {
                    if let Some(Value::Object(t)) = target.as_mut() {
                        if let Some(Value::Object(h)) = t.get_mut("http") {
                            h.insert(k.into(), v);
                        }
                    }
                }
            }
            if let Some(v) = opts.remove("cwd") {
                if let Some(Value::Object(t)) = target.as_mut() {
                    t.insert("cwd".into(), v);
                }
            }
        }
        // target settings written as options belong in the target
        for k in ["idempotency_arg", "headers", "body"] {
            if let Some(v) = opts.remove(k) {
                let t = target.get_or_insert_with(|| json!({}));
                if let Value::Object(o) = t {
                    o.insert(k.into(), v);
                }
            }
        }
        // sandbox limits for code tools may be given flat
        let mut sandbox = match opts.remove("sandbox") {
            Some(Value::Object(o)) => o,
            _ => Map::new(),
        };
        for k in ["language", "memory_mb", "shadow_result"] {
            if let Some(v) = opts.remove(k) {
                sandbox.insert(k.into(), v);
            }
        }
        // a code tool's timeout_ms is also its sandbox's, unless the sandbox gives its own
        if kind == "code" {
            if let Some(v) = opts.get("timeout_ms") {
                sandbox.entry("timeout_ms").or_insert_with(|| v.clone());
            }
        }
        if !sandbox.is_empty() {
            opts.insert("sandbox".into(), Value::Object(sandbox));
        }
        let params: Vec<Value> = params.into_iter().map(Value::Object).collect();
        Ok(format!(
            "SELECT agentsql.create_tool({}, {}, {}, {}, {}, {}, {}) AS version",
            lit(&name),
            lit(&kind),
            jsonb(&Value::Array(params)),
            desc.map(|d| d.sql()).unwrap_or_else(|| lit(&name)),
            opt_text(&body),
            target.as_ref().map(jsonb).unwrap_or_else(|| "NULL".into()),
            jsonb(&Value::Object(opts))
        ))
    }

    /// TARGET AGENT name | TARGET MCP server.tool | TARGET HTTP METHOD 'url' | TARGET LAMBDA 'arn'
    /// | TARGET COMMAND 'cmd' | TARGET [JSON] '{…}'
    fn target(&mut self) -> R<Value> {
        if self.eat("LAMBDA") {
            return Ok(json!({ "lambda": self.literal("a Lambda function name or ARN")? }));
        }
        if self.eat("COMMAND") {
            return Ok(json!({ "command": self.literal("a command")? }));
        }
        if self.eat("AGENT") {
            return Ok(json!({ "agent": self.ident("an agent name")? }));
        }
        if self.eat("MCP") {
            let server = self.ident("an MCP server name")?;
            let mut t = json!({ "server": server });
            if self.eat_tok(Token::Period) || self.eat("TOOL") {
                t["tool"] = json!(self.ident("an MCP tool name")?);
            }
            return Ok(t);
        }
        if self.eat("HTTP") {
            let method = self.ident("an HTTP method")?.to_uppercase();
            return Ok(json!({ "method": method, "url": self.literal("a URL")? }));
        }
        self.eat("JSON");
        let s = self.literal("AGENT, MCP, HTTP or a JSON target")?;
        serde_json::from_str(&s).map_err(|e| format!("Agentgres: invalid TARGET JSON: {e}"))
    }

    // ------------------------------------------------------------ AgentSQL Apps: entities and actions

    /// A column type as written (`varchar(20)`, `double precision`, `text[]`); create_entity checks it.
    fn column_type(&mut self) -> R<String> {
        let mut t = self.ident("a column type")?;
        if t == "double" && self.eat("PRECISION") {
            t.push_str(" precision");
        }
        if self.eat_tok(Token::LParen) {
            let mut size = Vec::new();
            loop {
                match self.peek() {
                    Token::Number(n, _) => {
                        self.p.next_token();
                        size.push(n);
                    }
                    _ => return self.err("a size"),
                }
                if self.eat_tok(Token::Comma) {
                    continue;
                }
                self.expect_tok(Token::RParen, ", or )")?;
                break;
            }
            t = format!("{t}({})", size.join(","));
        }
        if self.eat_tok(Token::LBracket) {
            self.expect_tok(Token::RBracket, "]")?;
            t.push_str("[]");
        }
        Ok(t)
    }

    /// A column default: a literal, or one of the functions create_entity allows (`now()`,
    /// `gen_random_uuid()`, `current_date`, `agentsql_app.viewer()`).
    fn column_default(&mut self) -> R<Value> {
        if let Token::Word(w) = self.peek() {
            if w.quote_style.is_none() && !matches!(w.value.to_ascii_lowercase().as_str(), "true" | "false" | "null") {
                let mut name = self.ident("a default")?;
                if self.eat_tok(Token::Period) {
                    name = format!("{name}.{}", self.ident("a function name")?);
                }
                if self.eat_tok(Token::LParen) {
                    self.expect_tok(Token::RParen, ")")?;
                    name.push_str("()");
                }
                return Ok(json!(name));
            }
        }
        self.value()
    }

    /// CREATE ENTITY name (column type [PRIMARY KEY] [NOT NULL] [DEFAULT v] [CHECK IN (…)] [DESCRIPTION 'd'], …)
    ///   [DESCRIPTION 'text'] [IN SCHEMA s] [WITH POLICY (READ USING (cond) [, WRITE USING (cond)])] [WITH (table = t)]
    fn create_entity(&mut self) -> R<String> {
        self.expect("ENTITY")?;
        let name = self.ident("an entity name")?;
        self.expect_tok(Token::LParen, "( and the columns")?;
        let mut cols = Vec::new();
        loop {
            let mut c = Map::new();
            c.insert("name".into(), json!(self.ident("a column name")?));
            c.insert("type".into(), json!(self.column_type()?));
            loop {
                if self.eat("PRIMARY") {
                    self.expect("KEY")?;
                    c.insert("primary_key".into(), json!(true));
                } else if self.is("NOT") {
                    self.p.next_token();
                    self.expect("NULL")?;
                    c.insert("not_null".into(), json!(true));
                } else if self.eat("DEFAULT") {
                    c.insert("default".into(), self.column_default()?);
                } else if self.is("CHECK") || self.is("IN") {
                    self.eat("CHECK");
                    self.expect("IN")?;
                    match self.value()? {
                        Value::Array(v) => c.insert("check_in".into(), Value::Array(v)),
                        _ => return self.err("a list of allowed values"),
                    };
                } else if self.eat("DESCRIPTION") || self.eat("COMMENT") {
                    c.insert("description".into(), json!(self.literal("a description")?));
                } else {
                    break;
                }
            }
            cols.push(Value::Object(c));
            if self.eat_tok(Token::Comma) {
                continue;
            }
            self.expect_tok(Token::RParen, ", or )")?;
            break;
        }
        let (mut desc, mut schema, mut read, mut write, mut opts) = (None, None, None, None, Map::new());
        while !self.at_end() {
            if self.eat("DESCRIPTION") || self.eat("COMMENT") {
                desc = Some(self.text("a description")?);
            } else if self.eat("IN") {
                self.expect("SCHEMA")?;
                schema = Some(self.ident("a schema name")?);
            } else if self.is("WITH") && matches!(self.p.peek_nth_token(1).token, Token::Word(ref w) if w.value.eq_ignore_ascii_case("POLICY")) {
                self.p.next_token();
                self.p.next_token();
                self.expect_tok(Token::LParen, "(")?;
                loop {
                    if self.eat("READ") {
                        self.expect("USING")?;
                        read = Some(self.raw_parenthesized()?);
                    } else if self.eat("WRITE") {
                        self.expect("USING")?;
                        write = Some(self.raw_parenthesized()?);
                    } else {
                        return self.err("READ USING (…) or WRITE USING (…)");
                    }
                    if self.eat_tok(Token::Comma) {
                        continue;
                    }
                    self.expect_tok(Token::RParen, ", or )")?;
                    break;
                }
            } else if self.eat("WITH") {
                opts.extend(self.options()?);
            } else {
                return self.err("DESCRIPTION, IN SCHEMA, WITH POLICY or WITH");
            }
        }
        let read = read.ok_or("Agentgres: CREATE ENTITY needs WITH POLICY (READ USING (…)): which rows each viewer can see")?;
        Ok(format!(
            "SELECT agentsql.create_entity({}, {}, {}, {}, {}, {}, {}) AS version",
            lit(&name),
            jsonb(&Value::Array(cols)),
            desc.map(|d| d.sql()).unwrap_or_else(|| lit(&name)),
            schema.map(|s| lit(&s)).unwrap_or_else(|| "'apps'".into()),
            lit(&read),
            write.map(|w| lit(&w)).unwrap_or_else(|| "NULL".into()),
            jsonb(&Value::Object(opts))
        ))
    }

    /// CREATE SURFACE name [DESCRIPTION 'd'] AS [JSON] 'spec' [WITH (draft)]
    fn create_surface(&mut self) -> R<String> {
        self.expect("SURFACE")?;
        let name = self.ident("a surface name")?;
        let (mut desc, mut spec, mut opts) = (None, None, Map::new());
        while !self.at_end() {
            if self.eat("DESCRIPTION") || self.eat("COMMENT") {
                desc = Some(self.text("a description")?);
            } else if self.eat("AS") {
                self.eat("JSON");
                self.eat("A2UI");
                let s = self.literal("the surface's spec as a JSON string or $$…$$")?;
                let v: Value = serde_json::from_str(&s).map_err(|e| format!("Agentgres: the surface's spec is not valid JSON: {e}"))?;
                spec = Some(v);
            } else if self.eat("WITH") {
                opts.extend(self.options()?);
            } else {
                return self.err("DESCRIPTION, AS or WITH");
            }
        }
        let spec = spec.ok_or("Agentgres: CREATE SURFACE needs AS '{…}' (its spec)")?;
        Ok(format!(
            "SELECT agentsql.create_surface({}, {}, {}, {}) AS surface",
            lit(&name),
            jsonb(&spec),
            desc.map(|d| d.sql()).unwrap_or_else(|| lit(&name)),
            jsonb(&Value::Object(opts))
        ))
    }

    /// A value in an action's SET or WHERE: `:param` or a literal.
    fn action_value(&mut self) -> R<Value> {
        match self.peek() {
            Token::Placeholder(p) if p.starts_with(':') => {
                self.p.next_token();
                Ok(json!(p))
            }
            Token::Colon => {
                self.p.next_token();
                Ok(json!(format!(":{}", self.ident("a parameter name")?)))
            }
            _ => self.value(),
        }
    }
    /// (column = value, …)
    fn assignments(&mut self) -> R<Map<String, Value>> {
        self.expect_tok(Token::LParen, "(")?;
        let mut m = Map::new();
        loop {
            let col = self.ident("a column name")?;
            self.expect_tok(Token::Eq, "=")?;
            m.insert(col, self.action_value()?);
            if self.eat_tok(Token::Comma) {
                continue;
            }
            self.expect_tok(Token::RParen, ", or )")?;
            return Ok(m);
        }
    }

    /// CREATE ACTION name ON entity [PARAMS (…)] [DESCRIPTION 'd']
    ///   ( AS $$sql$$ | INSERT SET (…) | UPDATE SET (…) | DELETE | GET | LIST [WHERE (…)] [ORDER BY c [DESC]] [LIMIT n] )
    ///   [REQUIRES (cond)] [ENSURES (cond)] [APPROVAL FROM role [WITHIN 'interval'] [WHEN (cond)]] [WITH (…)]
    fn create_action(&mut self) -> R<String> {
        self.expect("ACTION")?;
        let name = self.ident("an action name")?;
        self.expect("ON")?;
        let entity = self.ident("an entity name")?;
        let (mut params, mut desc, mut body, mut target, mut requires, mut ensures, mut approval, mut opts) =
            (Vec::new(), None, None, None::<Map<String, Value>>, None, None, None::<Map<String, Value>>, Map::new());
        let mut kind = None;
        while !self.at_end() {
            if self.eat("KIND") {
                kind = Some(self.ident("sql or entity")?);
            } else if self.eat("PARAMS") || self.eat("PARAMETERS") {
                params = self.fields()?;
            } else if self.eat("DESCRIPTION") || self.eat("COMMENT") {
                desc = Some(self.text("a description")?);
            } else if self.eat("AS") {
                body = Some(self.text("the action's SQL as a string or $$…$$")?);
            } else if self.is("INSERT") || self.is("UPDATE") {
                let op = self.ident("an operation")?;
                self.expect("SET")?;
                let mut t = Map::new();
                t.insert("op".into(), json!(op));
                t.insert("set".into(), Value::Object(self.assignments()?));
                target = Some(t);
            } else if self.is("DELETE") || self.is("GET") {
                let op = self.ident("an operation")?;
                target = Some(Map::from_iter([("op".to_string(), json!(op))]));
            } else if self.eat("LIST") {
                let mut t = Map::new();
                t.insert("op".into(), json!("list"));
                loop {
                    if self.eat("WHERE") {
                        t.insert("filter".into(), Value::Object(self.assignments()?));
                    } else if self.eat("ORDER") {
                        self.expect("BY")?;
                        t.insert("order_by".into(), json!(self.ident("a column")?));
                        if self.eat("DESC") {
                            t.insert("descending".into(), json!(true));
                        } else {
                            self.eat("ASC");
                        }
                    } else if self.eat("LIMIT") {
                        t.insert("limit".into(), self.number("a limit")?);
                    } else {
                        break;
                    }
                }
                target = Some(t);
            } else if self.eat("REQUIRES") {
                requires = Some(self.raw_parenthesized()?);
            } else if self.eat("ENSURES") {
                ensures = Some(self.raw_parenthesized()?);
            } else if self.eat("APPROVAL") {
                let mut a = Map::new();
                if self.eat("FROM") {
                    a.insert("from".into(), json!(self.ident("a role")?));
                }
                if self.eat("WITHIN") {
                    a.insert("within".into(), json!(self.literal("an interval like '4 hours'")?));
                }
                if self.eat("WHEN") {
                    a.insert("when".into(), json!(self.raw_parenthesized()?));
                }
                approval = Some(a);
            } else if self.eat("WITH") {
                opts.extend(self.options()?);
            } else {
                return self.err("PARAMS, DESCRIPTION, AS, INSERT, UPDATE, DELETE, GET, LIST, REQUIRES, ENSURES, APPROVAL or WITH");
            }
        }
        let kind = match (kind, &body, &target) {
            (Some(k), _, _) => k,
            (None, Some(_), None) => "sql".into(),
            (None, None, Some(_)) => "entity".into(),
            (None, Some(_), Some(_)) => return Err("Agentgres: an action has either AS (its own SQL) or an operation (INSERT, UPDATE, …), not both".into()),
            (None, None, None) => return Err("Agentgres: CREATE ACTION needs AS $$…$$ or an operation (INSERT, UPDATE, DELETE, GET or LIST)".into()),
        };
        let params: Vec<Value> = params.into_iter().map(Value::Object).collect();
        let opt = |v: Option<String>| v.map(|s| lit(&s)).unwrap_or_else(|| "NULL".into());
        Ok(format!(
            "SELECT agentsql.create_action({}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}) AS version",
            lit(&name),
            lit(&entity),
            lit(&kind),
            jsonb(&Value::Array(params)),
            desc.map(|d| d.sql()).unwrap_or_else(|| lit(&name)),
            opt_text(&body),
            target.map(|t| jsonb(&Value::Object(t))).unwrap_or_else(|| "NULL".into()),
            opt(requires),
            opt(ensures),
            approval.map(|a| jsonb(&Value::Object(a))).unwrap_or_else(|| "NULL".into()),
            jsonb(&Value::Object(opts))
        ))
    }

    fn create_agent(&mut self) -> R<String> {
        self.expect("AGENT")?;
        let name = self.ident("an agent name")?;
        let (mut model, mut tools, mut instr, mut output, mut opts) = (None, Vec::new(), None, None, Map::new());
        while !self.at_end() {
            if self.eat("MODEL") {
                model = Some(self.ident("a model name")?);
            } else if self.eat("TOOLS") {
                tools = self.ident_list("a tool name")?;
            } else if self.eat("SKILLS") {
                opts.insert("skills".into(), json!(self.ident_list("a skill name")?));
            } else if self.eat("INSTRUCTIONS") {
                instr = Some(self.text("instructions")?);
            } else if self.eat("OUTPUT") {
                let fields = self.fields()?;
                let mut props = Map::new();
                let mut required = Vec::new();
                for mut f in fields {
                    let n = f.remove("name").and_then(|v| v.as_str().map(String::from)).unwrap_or_default();
                    if f.remove("required").and_then(|v| v.as_bool()).unwrap_or(true) {
                        required.push(json!(n));
                    }
                    props.insert(n, Value::Object(f));
                }
                output = Some(json!({ "type": "object", "properties": props, "required": required }));
            } else if self.eat("WITH") {
                opts.extend(self.options()?);
            } else {
                return self.err("MODEL, TOOLS, SKILLS, INSTRUCTIONS, OUTPUT or WITH");
            }
        }
        let model = model.ok_or("Agentgres: CREATE AGENT needs MODEL")?;
        let instr = instr.ok_or("Agentgres: CREATE AGENT needs INSTRUCTIONS")?;
        let tools_sql = format!("ARRAY[{}]::text[]", tools.iter().map(|t| lit(t)).collect::<Vec<_>>().join(", "));
        Ok(format!(
            "SELECT agentsql.create_agent({}, {}, {}, {}, {}, {}) AS version",
            lit(&name),
            lit(&model),
            instr.sql(),
            tools_sql,
            output.as_ref().map(jsonb).unwrap_or_else(|| "NULL".into()),
            jsonb(&Value::Object(opts))
        ))
    }

    fn create_policy(&mut self) -> R<String> {
        self.expect("POLICY")?;
        let name = self.ident("a policy name")?;
        self.expect("ON")?;
        let target = if self.eat("TOOL") {
            json!({ "kind": "tool", "name": self.ident("a tool name")? })
        } else if self.eat("AGENT") {
            json!({ "kind": "agent", "name": self.ident("an agent name")? })
        } else if self.eat("SKILL") {
            json!({ "kind": "skill", "name": self.ident("a skill name")? })
        } else if self.eat("ALL") {
            self.expect("AGENTS")?;
            json!({ "kind": "all_agents" })
        } else {
            return self.err("TOOL, AGENT, SKILL or ALL AGENTS");
        };
        let mut opts = Map::new();
        if target["kind"] == "tool" {
            opts.insert("phase_tool".into(), target["name"].clone());
        }
        let (mut phase, mut check, mut on_fail) = (None, None, "deny".to_string());
        while !self.at_end() {
            if self.eat("BEFORE") {
                if self.eat("CALL") || self.eat("TOOL") {
                    phase = Some("before_tool");
                    if self.eat("OF") || self.eat("TO") {
                        opts.insert("phase_tool".into(), json!(self.ident("a tool name")?));
                    }
                } else if self.eat("OUTPUT") {
                    phase = Some("before_output");
                } else if self.eat("RUN") {
                    phase = Some("on_run_start");
                } else {
                    return self.err("CALL, OUTPUT or RUN");
                }
            } else if self.eat("ON") {
                self.expect("RUN")?;
                self.expect("START")?;
                phase = Some("on_run_start");
            } else if self.eat("USING") {
                // the memory scope whose rules proven(…) asks
                self.expect("RULES")?;
                self.expect("IN")?;
                opts.insert("rule_scope".into(), json!(self.ident("a memory scope")?));
            } else if self.eat("CHECK") {
                check = Some(self.raw_parenthesized()?);
            } else if self.eat("ELSE") {
                if self.eat("DENY") {
                    on_fail = "deny".into();
                } else if self.eat("WARN") {
                    on_fail = "warn".into();
                } else if self.eat("REQUIRE") {
                    self.expect("APPROVAL")?;
                    on_fail = "require_approval".into();
                    loop {
                        if self.eat("FROM") {
                            let role = match self.peek() {
                                Token::Word(_) => self.ident("an approver role")?,
                                _ => self.literal("an approver role")?,
                            };
                            opts.insert("approver_role".into(), json!(role));
                        } else if self.eat("WITHIN") {
                            opts.insert("approval_ttl".into(), json!(self.literal("an interval such as '4 hours'")?));
                        } else {
                            break;
                        }
                    }
                } else {
                    return self.err("DENY, WARN or REQUIRE APPROVAL");
                }
            } else if self.eat("MESSAGE") {
                opts.insert("message".into(), json!(self.literal("a message")?));
            } else if self.eat("PRIORITY") {
                opts.insert("priority".into(), self.number("a priority")?);
            } else if self.eat("WITH") {
                opts.extend(self.options()?);
            } else {
                return self.err("BEFORE CALL, BEFORE OUTPUT, ON RUN START, USING RULES IN, CHECK, ELSE, MESSAGE, PRIORITY or WITH");
            }
        }
        let phase = match (phase, target["kind"].as_str()) {
            (Some(p), _) => p,
            (None, Some("tool")) => "before_tool",
            _ => return Err("Agentgres: CREATE POLICY needs a phase: BEFORE CALL, BEFORE OUTPUT or ON RUN START".into()),
        };
        if phase != "before_tool" {
            opts.remove("phase_tool");
        }
        let check = check.ok_or("Agentgres: CREATE POLICY needs CHECK (condition)")?;
        Ok(format!(
            "SELECT agentsql.create_policy({}, {}, {}, {}, {}, {}) AS version",
            lit(&name),
            jsonb(&target),
            lit(phase),
            lit(&check),
            lit(&on_fail),
            jsonb(&Value::Object(opts))
        ))
    }

    /// RUN AGENT name [WITH] [INPUT] <expression> [WITH (options)]
    fn run_agent(&mut self) -> R<String> {
        self.expect("RUN")?;
        self.expect("AGENT")?;
        let name = self.ident("an agent name")?;
        if self.is("WITH") && self.p.peek_nth_token(1).token != Token::LParen {
            self.p.next_token();
        }
        self.eat("INPUT");
        let input = self.raw_until_with()?;
        let o = if self.eat("WITH") { self.options()? } else { Map::new() };
        Ok(format!("SELECT agentsql.run_agent({}, agentsql.to_input({}), {}) AS run_id", lit(&name), input, jsonb(&Value::Object(o))))
    }

    /// APPROVE|DENY APPROVAL <id> … | APPROVE|DENY PLAN [FOR] [RUN] <run id> …   [BECAUSE 'r'] [BY 'who']
    fn decide(&mut self) -> R<String> {
        let approve = self.peek_word().as_deref() == Some("APPROVE");
        self.p.next_token();
        let approval = if self.eat("APPROVAL") {
            self.text("an approval id")?.uuid()
        } else {
            self.expect("PLAN")?;
            self.eat("FOR");
            self.eat("RUN");
            let run = self.text("a run id")?;
            format!(
                "(SELECT approval_id FROM agentsql.approvals WHERE run_id = {} AND policy_name = 'plan_approval' AND status = 'pending' ORDER BY created_at DESC LIMIT 1)",
                run.uuid()
            )
        };
        let (mut reason, mut by) = (None, None);
        loop {
            if self.eat("BECAUSE") {
                reason = Some(self.text("a reason")?);
            } else if self.eat("BY") || self.eat("AS") {
                by = Some(self.text("who decided")?);
            } else {
                break;
            }
        }
        Ok(format!(
            "SELECT agentsql.decide_approval({approval}, {}, {}, {})",
            lit(if approve { "approve" } else { "deny" }),
            opt_text(&reason),
            opt_text(&by)
        ))
    }

    fn show(&mut self) -> R<String> {
        self.expect("SHOW")?;
        if self.eat("GRANTS") {
            return self.show_grants();
        }
        if self.is("SECURITY") || self.is("CURRENT") {
            return Ok(self.show_access());
        }
        if self.eat("CONNECTIONS") {
            return Ok("SELECT * FROM agentsql.show_connections()".into());
        }
        if self.eat("CONNECTION") {
            let name = self.ident("a connection name")?;
            return Ok(format!("SELECT * FROM agentsql.show_connection({})", lit(&name)));
        }
        if self.eat("APPS") {
            return Ok("SELECT * FROM agentsql.show_apps()".into());
        }
        if self.eat("APP") {
            let name = self.ident("an app name")?;
            return Ok(format!("SELECT * FROM agentsql.show_app({})", lit(&name)));
        }
        Ok(if self.eat("RUNS") {
            let limit = if self.eat("LIMIT") { self.number("a limit")? } else { json!(20) };
            format!("SELECT * FROM agentsql.v_runs ORDER BY created_at DESC LIMIT {limit}")
        } else if self.eat("RUN") {
            let id = self.text("a run id")?;
            format!(
                "SELECT seq, group_seq, kind, tool_name, status, thought, args, result, error, policy_result FROM agentsql.steps WHERE run_id = {} ORDER BY seq, group_seq",
                id.uuid()
            )
        } else if self.eat("APPROVALS") {
            "SELECT * FROM agentsql.v_approvals_pending ORDER BY created_at".into()
        } else if self.eat("AGENTS") {
            "SELECT name, version, model, tools, skills, status, options FROM agentsql.agents WHERE tenant_id = agentsql.tenant() AND is_current ORDER BY name".into()
        } else if self.eat("TOOLS") {
            "SELECT name, version, kind, side_effect, idempotency, description FROM agentsql.tools WHERE tenant_id = agentsql.tenant() AND is_current ORDER BY name".into()
        } else if self.eat("POLICIES") {
            "SELECT name, version, target_kind, target_name, phase, check_sql, on_fail, enabled FROM agentsql.policies WHERE tenant_id = agentsql.tenant() AND is_current ORDER BY priority, name".into()
        } else if self.eat("MODELS") {
            "SELECT name, provider, options FROM agentsql.models WHERE tenant_id = agentsql.tenant() ORDER BY name".into()
        } else if self.eat("SKILLS") {
            "SELECT name, version, status, tools, description FROM agentsql.skills WHERE tenant_id = agentsql.tenant() AND is_current ORDER BY name".into()
        } else {
            return self.err("RUNS, RUN, APPROVALS, AGENTS, TOOLS, POLICIES, MODELS, SKILLS, CONNECTIONS, CONNECTION, APPS or APP");
        })
    }
}

fn translate_statement(tokens: Vec<TokenWithSpan>, src: &str, index: &LineIndex) -> Result<String, String> {
    let dialect = PostgreSqlDialect {};
    let w = words(&tokens, 8);
    let create_more = w.first().map(String::as_str) == Some("CREATE")
        && more::CREATES.contains(&w.get(if w.get(1).map(String::as_str) == Some("OR") { 3 } else { 1 }).map(String::as_str).unwrap_or(""));
    let df = DFParserBuilder::new(tokens).with_dialect(&dialect).build().map_err(|e| e.to_string())?;
    let mut p = P { p: df.parser, src, index };
    if reasoning::is_reasoning(&w) {
        p.reasoning()
    } else if create_more || more::is_more(&w) {
        p.more()
    } else {
        p.statement()
    }
}

mod grants;
mod more;
mod reasoning;

#[cfg(test)]
mod tests;
