---
name: build-ui
description: How to make an app from a sentence over the person's connections (GitHub, Linear, Jira, Notion, Stripe, a database...) - a board, dashboard, inbox, triage queue or console written in TSX on Igloo's UI kit and saved with define_app. Use when asked for a view, screen, board, dashboard or app over data that lives in connected tools rather than in Agentgres records.
license: Apache-2.0
metadata:
  owner: pingu
  plan:
    - task: Find the tools - list the connections' tools and pick the reads and changes the app needs
      check: every tool the app will call is named, with its arguments
    - task: Sample the data - call each read once with real arguments
      check: you know the exact shape (field names, ids, states, dates) the app will render
    - task: Design the screen - one sentence on what the person does first, then the layout
      output: app/design.md
    - task: Write the app (App.tsx and any parts) and save it with define_app, listing every tool it calls
      inputs: [app/design.md]
      check: define_app returned saved; if it returned problems, fix them all and call it again
    - task: Answer with what the app does, what it can change, and anything it can't do yet
      output: answer
---

# Apps from a sentence

The person picks connections and says what they want ("a board of my open Linear issues by state, drag to move";
"Stripe revenue this month next to failed payments I can retry"). You make it as an **app**: TSX on Igloo's UI kit,
compiled by `define_app` and shown in Igloo. It reads and changes data only through the connection tools you list,
and every call runs **as the person using it**, through their grants and approvals. You never see their tokens.

Use the build-app skill instead when the data should live in Agentgres (new records, states, who may change what).
Use this skill when the data already lives in a connected tool and the person wants a better way to see and work it.

## 1. Find the tools

List the tools of the connections the person picked. Choose the reads that fill the screen and the changes the
person will make. Prefer tools that return structured results. Note each tool's full name (connection, two underscores, tool: linear__list_issues)
and its arguments; the app calls tools by these names and `define_app` refuses any it can't find.

## 2. Sample the data

Call each read **once**, with the arguments the app will use, and look at the result: the field names, ids, the
possible states, how dates and amounts come back, how big a page is. Build the app for this shape. Never guess
field names; an app that renders `undefined` is broken.

A read's result reaches the app as its structured content when the tool returns one, otherwise as its text parsed
as JSON (or the text itself). Use `pick: 'issues'` to take a field out of a wrapper object.

## 3. Design the screen

Write `app/design.md` in a few lines: who uses it, the first thing they do, the layout from top to bottom, and the
changes they can make. Then build to that. The bar is a well-made 2026 product, not an admin form:

- **One job per screen.** Lead with what the person came for: the board, the queue, the numbers. No welcome text.
- **Direct manipulation.** Drag cards between columns, select rows and act on them together, edit in a side sheet.
  Every change updates the screen at once (`optimistic`) and is put back if the call fails.
- **Density with calm.** Stats in a row on top, then the main view. Badges for states (`tone="auto"` keeps a state's
  colour stable), avatars for people, `fmt.ago` for recent times, `fmt.money` and `fmt.compact` for amounts.
- **Every state designed.** `Skeleton` while loading, `EmptyState` with a next step when there's nothing,
  `ErrorNote` with Try again when a read fails. Never a blank panel.
- **Keyboard.** A `CommandBar` (⌘K) with the app's actions; `useShortcut` for the one or two most frequent.
- **Ask Pingu.** Put an `Ask` bar where a question about the view makes sense, with `context` describing what's shown.
- Never hard-code data you sampled. Never write your own CSS or colours: the kit follows the person's theme.

## 4. Write the app and save it

Files are TSX. `App.tsx` default-exports the app's component; other files are parts it imports (`./Card`).
Import React hooks from `react` and everything else from `igloo`. Nothing else can be imported, and there is no
`fetch`: data comes only from tools.

```tsx
import { useState } from 'react';
import { Page, Kanban, Badge, Avatar, Row, Text, Stat, Grid, Button, Sheet, Field, Input, CommandBar,
  useTool, useAction, fmt } from 'igloo';

export default function App() {
  const issues = useTool('linear__list_issues', { assignee: 'me', state: 'open' }, { pick: 'issues', every: 60 });
  const move = useAction('linear__update_issue');
  const [open, setOpen] = useState<any>(null);
  const states = ['Backlog', 'Todo', 'In Progress', 'In Review'];
  return (
    <Page title="My issues" subtitle="Drag a card to change its state"
      actions={<><CommandBar actions={[{ label: 'Refresh', icon: 'RefreshCw', run: issues.reload }]} />
        <Button icon="RefreshCw" onClick={issues.reload}>Refresh</Button></>}>
      <Grid min={180}>
        {states.map((s) => <Stat key={s} label={s} value={(issues.data ?? []).filter((i: any) => i.state === s).length} />)}
      </Grid>
      <Kanban columns={states} items={issues.data} field="state" loading={issues.loading}
        onMove={(issue, to) => move.run({ id: issue.id, state: to }, { success: `Moved to ${to}` })}
        onCardClick={setOpen}
        renderCard={(i: any) => <>
          <Text>{i.title}</Text>
          <Row justify="space-between"><Badge tone="auto">{i.team}</Badge><Avatar name={i.assignee} /></Row>
        </>} />
      <Sheet open={!!open} onClose={() => setOpen(null)} title={open?.identifier}>
        <Field label="Title"><Input defaultValue={open?.title} /></Field>
      </Sheet>
    </Page>
  );
}
```

Call `define_app` with `name` (lowercase, a-z 0-9 _), `title`, `description` (one line on what it's for), `files`
(`{"App.tsx": "...", "Card.tsx": "..."}`), `tools` (every tool the app calls), `views` (services' own views it places,
if any) and, if it keeps settings or notes, `storage: true`. Name your components for what they are (`DealRow`, not
`Row2`): when the person points at a part of the app to change it, you're told its component path. If it returns problems, they come as `file:line:col: what's wrong`; fix all of them and call again.
Calling `define_app` again with the same name makes a new version; the person's pinned version stays until they
accept the new one.

## The kit

**Data**
- `useTool(name, args?, {pick?, every?, skip?})` → `{data, setData, loading, error, reload}`. `every` re-reads every
  N seconds (at least 5). `skip` waits (e.g. until a selection exists).
- `useAction(name)` → `{run(args, {optimistic?, success?}), busy, error}`. `optimistic` changes the screen and
  returns a function that undoes it; a failed call undoes it and shows the error. `run` returns the result.
- `useAppState(key, initial, {shared?})` → `[value, set, loading]`: the app's own saved state (needs `storage`).
  Per person by default; `shared` is the same for everyone who may change the app.
- `useAsk()` → `ask(text)` sends the conversation a message. `useShareContext()` → `share(textOrObject)` tells Pingu
  what the person is looking at. `useToast()` → `toast(text, {tone, action})`. `useHost()` → `{theme, fullscreen()}`.
  `useShortcut(key, fn, {meta?})`.

**Layout**: `Page {title, subtitle, actions, toolbar, wide}`, `Section {title, subtitle, actions}`, `Grid {min, gap}`
(responsive columns of at least `min` px), `Stack {gap}`, `Row {gap, align, justify, wrap}`,
`Card {title, subtitle, actions, footer, onClick, flush}`, `Heading`, `Text {muted, size, mono}`.

**Show**: `Stat {label, value, delta, hint, icon, trend}` (delta as a percent number or text; trend draws a
sparkline), `Badge {tone: 'auto'|'blue'|'green'|'amber'|'red'|'violet'|'pink'|'teal'|'neutral', dot}`,
`Avatar {name}`, `Progress {value, max, tone, label}`, `Timeline {items: [{time, title, body, tone}]}`,
`Chart` (the same spec as a chart block: `{type: 'bar'|'line'|'area'|'pie'|'scatter', title, x, series, data}`),
`Skeleton {lines | height}`, `EmptyState {icon, title, body, action}`, `ErrorNote {error, retry}`, `Icon {name}`.

**Collections**: `Table {columns: [{key, label, align, width, render, sortable}], rows, rowKey, search, onRowClick,
bulk: [{label, icon, variant, run(rows)}], loading, empty, dense}` (sorting, search and selection built in);
`List {items, render, onClick}`; `Kanban {columns, items, field, itemKey, renderCard, onMove, onCardClick, loading}`.

**Input**: `Button {variant: primary|secondary|ghost|danger, size, icon, loading, kbd}`, `IconButton {icon, label}`,
`Field {label, hint}`, `Input`, `Textarea`, `Select {options, value, onChange}`, `SearchInput`, `Switch`,
`Tabs {tabs, value, onChange}`.

**Overlays**: `Sheet {open, onClose, title, footer, width}` (side panel for details and edits),
`Dialog {open, onClose, title, footer}`, `CommandBar {actions: [{label, hint, icon, run}]}`,
`Ask {placeholder, context}`.

**A service's own view**: `VendorView {app, tool, args, height}` shows a connected service's own interface (an MCP App,
listed as vendor in SHOW APPS), such as Slack's message draft or an Asana task, inside your app. Igloo calls `tool` with
`args` as the person and the view shows the result. List every view you place in define_app's `views`. Use one when the
service's own view does the job better than anything you'd build (a rich editor, a preview of what will be sent).

**Format**: `fmt.number(n, d)`, `fmt.money(n, 'USD')`, `fmt.percent(n)`, `fmt.compact(n)`, `fmt.date(v)`, `fmt.ago(v)`.

Icons are Lucide names: Activity, AlertTriangle, Archive, ArrowRight, BarChart3, Bell, Bot, Bug, Calendar, Check,
CheckCircle2, Clock, Code2, CreditCard, Database, DollarSign, Download, Edit3, ExternalLink, Eye, FileText, Filter,
Flag, Folder, GitBranch, GitPullRequest, Globe, Inbox, Info, Layers, LayoutGrid, Link, List, Lock, Mail,
MessageSquare, Package, Pencil, Plus, RefreshCw, Rocket, Search, Send, Settings, Share2, Shield, ShoppingCart,
Sparkles, Star, Tag, Target, Timer, Trash2, TrendingDown, TrendingUp, Upload, User, Users, Wallet, X, Zap.

## 5. Answer

Say in two or three sentences what the app shows and what the person can change from it, and anything you couldn't
do (a tool the connection doesn't have). The app appears under your answer; don't describe its layout.
