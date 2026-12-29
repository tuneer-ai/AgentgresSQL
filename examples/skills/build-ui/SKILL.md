---
name: build-ui
description: How to make an app from a sentence over the person's connections (GitHub, Linear, Jira, Notion, Stripe, a database...) - a board, dashboard, inbox, triage queue or console written in TSX on Igloo's UI kit and saved with define_app. Use when asked for a view, screen, board, dashboard or app over data that lives in connected tools rather than in Agentgres records.
license: Apache-2.0
metadata:
  owner: pingu
  plan:
    - task: Find the tools - list the connections' tools and pick the reads and changes the app needs
      check: every tool the app will call is named, with its arguments
    - task: Sample the data - call each read once with real arguments, all in one turn
      check: you know the exact shape (field names, ids, states, dates) the app will render
    - task: Design the screen in your head, then write the app (App.tsx and any parts) and save it with define_app, listing every tool it calls
      check: define_app returned saved; if it returned problems, fix them all and call it again
    - task: Answer with what the app does, what it can change, and anything it can't do yet
      output: answer
---

# Apps from a sentence

Aim for four turns: find the tools, sample them all at once, write and save the app, answer.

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

Call each read **once**, all in the same turn, with the arguments the app will use, and look at the result: the field names, ids, the
possible states, how dates and amounts come back, how big a page is. Build the app for this shape. Never guess
field names; an app that renders `undefined` is broken.

A read's result reaches the app as its structured content when the tool returns one, otherwise as its text parsed
as JSON (or the text itself). Use `pick: 'issues'` to take a field out of a wrapper object.

## 3. Design the screen

Decide, before writing code (no design file): who uses it, what needs them most often, the layout from top to bottom,
and the changes they can make. Then build to that. The bar is a product people open every morning, not an admin page:

- **Lead with what needs the person, in words.** Open with a `Brief`: one or two sentences Pingu writes from the data
  ("$341k closes this month across five deals, and $22k is already won. *Globex is the one to move*: …"). Pass the
  fields the sentence needs (not every field) and ask a specific question. Don't open with a row of stat tiles: a
  number in a box says less than a sentence. Use `Stat` only when people compare several numbers side by side.
- **Then what needs them, with the next step.** `Attention` lists the few items that need a decision, each with why
  (from the data: days stuck, over a limit, overdue) and one `action`. An action that sends or changes something
  shows a `preview` first (a `VendorView` of the service's own draft, or a short form), and the person confirms there.
  Work out these items in code from the data: thresholds, sorting, what's stuck.
- **Show what changed.** `Changes` in a `Split` beside it: what moved since they last looked, who did it, when.
- **Then the list they work through, as `Rows`, ordered by what needs them** (then by date). The second line of each
  row says what matters about it, with a tone: risk for stuck or late, new for changed, good for done. Show a stage
  with `Stages`, an amount with `fmt.moneyShort`, and make the one value people change often `Editable`. Turn on
  `select` with an `ask`, so people can pick rows and ask about them. Use `Table` only for dense data people scan
  and sort, and `Kanban` when the person said board or moving cards between states is the main job.
- **Few boxes.** Sections are spacing and a small label, not cards. Use `Card` only for something that's really a
  separate object. Never nest boxes.
- **Live.** Pass `every` to reads that change (60 seconds is a good default) and `live` on the `Page` with the
  sources' names. Every change updates the screen at once (`optimistic`, or `Editable`) and is undone if it fails.
- **Every state designed.** `Brief` and `Rows` show their own loading state; give `Rows` an `empty` that says what
  "nothing" means ("Nothing closes this month"); `ErrorNote` with a retry when a read fails.
- **Keyboard.** A `CommandBar` with the app's actions.
- Never hard-code data you sampled. Never write your own CSS or colours: the kit follows the person's theme.

## 4. Write the app and save it

Files are TSX. `App.tsx` default-exports the app's component; other files are parts it imports (`./Card`).
Import React hooks from `react` and everything else from `igloo`. Nothing else can be imported, and there is no
`fetch`: data comes only from tools.

```tsx
import { Page, Brief, Section, Split, Attention, Changes, Rows, Mark, Stages, Editable, VendorView, CommandBar,
  ErrorNote, useTool, useAction, fmt } from 'igloo';

const STAGES = ['Discovery', 'Proposal', 'Negotiation', 'Won'];

export default function DealDesk() {
  const deals = useTool('hubspot__list_deals', { close: 'this_month' }, { pick: 'deals', every: 60 });
  const changes = useTool('hubspot__deal_changes', { since: '1d' }, { pick: 'changes', every: 60 });
  const update = useAction('hubspot__update_deal');
  const list: any[] = deals.data ?? [];
  const stalled = list.filter((d) => d.days_in_stage >= 7 && d.stage !== 'Won');
  const rank = (d: any) => (stalled.includes(d) ? 0 : d.stage === 'Won' ? 2 : 1);
  return (
    <Page title="Deal desk" subtitle="December" live="HubSpot and Slack"
      actions={<CommandBar label="Ask or do anything" actions={[{ label: 'Refresh', run: deals.reload }]} />}>
      <Brief question="In two sentences: how much closes this month and how much is won, then the one deal to move and why."
        data={deals.data && { deals: list.map(({ account, amount, stage, days_in_stage, close_date }) => ({ account, amount, stage, days_in_stage, close_date })) }} />
      <ErrorNote error={deals.error} retry={deals.reload} />
      <Split aside={<Section title="Since yesterday"><Changes items={(changes.data ?? []).map((c: any) => (
        { title: <><b>{c.account}</b> {c.what}</>, when: fmt.ago(c.at) + ' · ' + c.by }))} /></Section>}>
        <Section title="Needs you" count={stalled.length} tone="risk">
          <Attention items={stalled.map((d) => ({ id: d.id, tone: 'risk' as const,
            text: <><b>{d.account}</b> has sat in {d.stage} for {d.days_in_stage} days.</>,
            action: { label: 'Draft a nudge to ' + d.champion, preview: <VendorView app="slack__draft_view"
              tool="slack__draft_message" args={{ to: d.champion, about: d.account + ' proposal' }} /> } }))} />
        </Section>
      </Split>
      <Section title="Pipeline" subtitle="What needs you first">
        <Rows items={deals.data && [...list].sort((a, b) => rank(a) - rank(b))} loading={deals.loading} empty="Nothing closes this month"
          lead={(d: any) => <Mark name={d.account} />} title={(d: any) => <><b>{d.account}</b> {d.name}</>}
          sub={(d: any) => (stalled.includes(d) ? { text: d.days_in_stage + ' days in ' + d.stage, tone: 'risk' } : d.owner)}
          middle={(d: any) => <Stages stages={STAGES} at={d.stage} />}
          value={(d: any) => <Editable value={d.amount} format={fmt.moneyShort} parse={(s) => Number(s.replace(/[^\d.]/g, ''))}
            onSave={(amount) => update.run({ id: d.id, amount }, { success: d.account + ' updated' })} />}
          aside={(d: any) => fmt.date(d.close_date)}
          select={{ ask: { placeholder: 'Ask about these deals…' } }} />
      </Section>
    </Page>
  );
}
```

This one is saved with `tools: ["hubspot__list_deals", "hubspot__deal_changes", "hubspot__update_deal"]`,
`views: ["slack__draft_view"]` and `asks: true` (it has a `Brief` and asks about selected rows).

Call `define_app` with `name` (lowercase, a-z 0-9 _), `title`, `description` (one line on what it's for), `files`
(`{"App.tsx": "...", "Card.tsx": "..."}`), `tools` (every tool the app calls), `views` (services' own views it places,
if any), `asks: true` if it has a `Brief` or asks about selected rows (Pingu writes those from the data, as the person),
and, if it keeps settings or notes, `storage: true`. Name your components for what they are (`DealRow`, not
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
- `useBrief(question, data)` → `{text, loading, error}` and `useAnswer()` → `{ask(question, data), question, text, loading}`:
  Pingu writes from `data`, as the person (needs `asks`). `Brief` and `Rows`' `select.ask` use these for you.
- `useAsk()` → `ask(text)` sends the conversation a message. `useShareContext()` → `share(textOrObject)` tells Pingu
  what the person is looking at. `useToast()` → `toast(text, {tone, action})`. `useHost()` → `{theme, fullscreen()}`.
  `useShortcut(key, fn, {meta?})`.

**What needs the person**: `Brief {question, data | text, size}` (the opening sentence; figures are picked out and
`*the thing to act on*` is marked), `Attention {items: [{id, tone: risk|warn|new|good, text, action: {label, run | preview}, done}], empty}`,
`Suggest {onClick}` (a suggested step), `Changes {items: [{title, when, tone}]}`,
`Rows {items, rowKey, title, sub (text or {text, tone}), lead, middle, value, aside, onRowClick, loading, empty,
select: {actions: [{label, run(rows)}], ask: {placeholder, data(rows)}}}` (the main list), `Mark {name}`,
`Stages {stages, at}`, `Editable {value, onSave, format, parse, hint}`, `Num {value, format}` (counts up), `Live {sources}`.

**Layout**: `Page {title, subtitle, actions, toolbar, live, wide}`, `Section {title, subtitle, count, tone, actions}`,
`Split {aside, asideWidth}` (main column with a narrow one beside it), `Grid {min, gap}`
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
listed under views by `read_app` with no name), such as Slack's message draft or an Asana task, inside your app. Igloo calls `tool` with
`args` as the person and the view shows the result. List every view you place in define_app's `views`. Use one when the
service's own view does the job better than anything you'd build (a rich editor, a preview of what will be sent).

**Format**: `fmt.number(n, d)`, `fmt.money(n, 'USD')`, `fmt.moneyShort(n)` ($126k), `fmt.percent(n)`, `fmt.compact(n)`, `fmt.date(v)`, `fmt.ago(v)`.

Icons are Lucide names: Activity, AlertTriangle, Archive, ArrowRight, BarChart3, Bell, Bot, Bug, Calendar, Check,
CheckCircle2, Clock, Code2, CreditCard, Database, DollarSign, Download, Edit3, ExternalLink, Eye, FileText, Filter,
Flag, Folder, GitBranch, GitPullRequest, Globe, Inbox, Info, Layers, LayoutGrid, Link, List, Lock, Mail,
MessageSquare, Package, Pencil, Plus, RefreshCw, Rocket, Search, Send, Settings, Share2, Shield, ShoppingCart,
Sparkles, Star, Tag, Target, Timer, Trash2, TrendingDown, TrendingUp, Upload, User, Users, Wallet, X, Zap.

## Changing an app

This skill is for making an app. To change one that exists, you don't need it: call `read_app` for the saved files and
manifest, then `define_app` with the app's `name` and `edits` only: `[{file, find, replace}]`, where `find` is exact
text from the file that occurs once. Everything you don't pass (title, tools, views, storage, asks) stays as saved; pass
`tools` or `views` only if the change calls new ones. Look up tools or sample data only for data the app doesn't read
yet. If the person points at a part ("RepositoryPulse › Page › Row › Field"), that is the component path: find that
component in the files and change it there.

## 5. Answer

Say in two or three sentences what the app shows and what the person can change from it, and anything you couldn't
do (a tool the connection doesn't have). The app appears under your answer; don't describe its layout.
