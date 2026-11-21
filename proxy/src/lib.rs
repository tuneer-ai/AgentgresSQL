//! Native SQL for AgentSQL.
//!
//! * [`translate`] turns AgentSQL statements (`CREATE AGENT`, `RUN AGENT`, `APPROVE PLAN`, …) into
//!   calls to the `agentsql.*` functions, using DataFusion's SQL parser, and leaves all other SQL alone.
//! * [`proxy`] serves that over the Postgres wire protocol in front of any Postgres that has the
//!   AgentSQL schema, so psql, drivers and BI tools can use the native syntax.
//!
//! The proxy never executes agent statements itself: every one becomes a function call that runs in
//! Postgres, where the policy gate and the rest of AgentSQL live.

pub mod proxy;
pub mod tls;
pub mod translate;
