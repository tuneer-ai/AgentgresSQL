---
layout: home
hero:
  name: Agentgres
  text: AI agents, built and governed in Postgres
  tagline: Models, tools, agents and policies are rows you create with SQL. Every step an agent takes is a row a trigger checks against your policies before anything happens. Runs are durable, queryable and replayable, and what worked is remembered.
  actions:
    - theme: brand
      text: Get started
      link: /user-guide
    - theme: alt
      text: Native SQL
      link: /native-sql
    - theme: alt
      text: GitHub
      link: https://github.com/tuneer-ai/AgentgresSQL
features:
  - title: Agents are SQL
    details: CREATE MODEL, CREATE TOOL, CREATE AGENT, CREATE POLICY, RUN AGENT. Through agentsql-proxy any Postgres client speaks them; the functions work everywhere.
    link: /native-sql
  - title: Governed by the database
    details: A policy gate checks every step before it runs. Approvals, budgets, grants and caller rights are enforced in Postgres, not in prompts.
    link: /sql-reference#policy-expressions
  - title: Durable and replayable
    details: Runs and steps are rows. Executors lease work, recover after crashes, and every decision is traceable.
    link: /recovery
  - title: Memory that learns
    details: Plans that worked are reused; a context graph links what agents learned, made and decided, with personal, group and shared memory.
    link: /memory
  - title: Pingu
    details: A general-purpose agent built only from these primitives, with files, Python, the web, memory and apps. Studio tells you when a new version ships.
    link: /overview#pingu-the-super-agent
  - title: Studio
    details: A web console to build agents, chat, approve, and see runs, memory and the context graph. Every form shows the SQL it runs.
    link: /studio
---
