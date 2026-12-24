/**
 * What an agent's step was, in plain words: "Read the PRD", "Searched the web for 'data catalogs'", "Ran Python".
 * The activity list shows these instead of tool names and arguments (those are one click away, in the row's details).
 *
 * Each step has three forms: `done` for a finished row, `doing` while it runs (the list's title then reads
 * "Reading the PRD…"), and `gist` for the one-line summary of a finished run ("read files, searched the web").
 */
export type Words = { done: string; doing: string; gist: string };

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const cut = (s: string, n = 48) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
/** A workspace path as a person would name it: the file's name, without uploads/ or outputs/. */
const file = (p: unknown) => {
  const s = str(p);
  if (!s) return 'a file';
  // Semantic_Data_Catalog_PRD.md reads as "Semantic Data Catalog PRD.md"
  const base = (s.split('/').filter(Boolean).pop() ?? s).replace(/[_]+/g, ' ');
  return cut(base, 44);
};
const host = (u: unknown) => {
  try { return new URL(str(u)).hostname.replace(/^www\./, ''); } catch { return 'a page'; }
};
const quote = (q: unknown) => (str(q) ? `“${cut(str(q), 44)}”` : '');
/** get_order → "get order"; a connection's gmail_search_messages → "search messages". */
export const humanize = (name: string, prefix?: string) => {
  let n = name;
  if (prefix && n.toLowerCase().startsWith(prefix.toLowerCase() + '_')) n = n.slice(prefix.length + 1);
  return n.replace(/[_-]+/g, ' ').trim();
};
const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const w = (done: string, doing: string, gist: string): Words => ({ done, doing, gist });

type Tool = { name: string; kind?: string; side_effect?: string; target?: any } | undefined;

/** Plain words for a step: the tool it called and the arguments it gave. */
export function describe(name: string, args: any, kind: string, tool?: Tool, agent?: string): Words {
  const a = args && typeof args === 'object' ? args : {};
  switch (name) {
    // Pingu's workspace
    case 'list_files': return w('Looked at the files', 'Looking at the files', 'looked at the files');
    case 'read_file': return w(`Read ${file(a.path)}`, `Reading ${file(a.path)}`, 'read files');
    case 'write_file': return w(`Wrote ${file(a.path)}`, `Writing ${file(a.path)}`, 'wrote files');
    case 'edit_file': return w(`Edited ${file(a.path)}`, `Editing ${file(a.path)}`, 'edited files');
    case 'view_image': return w(`Looked at ${file(a.path)}`, `Looking at ${file(a.path)}`, 'looked at images');
    case 'run_python': return w('Ran Python', 'Running Python', 'ran Python');
    // the web
    case 'web_search': return w(`Searched the web for ${quote(a.query) || 'sources'}`, `Searching the web for ${quote(a.query) || 'sources'}`, 'searched the web');
    case 'web_fetch': return w(`Read ${host(a.url)}`, `Reading ${host(a.url)}`, 'read web pages');
    // memory and past conversations
    case 'recall': return w(`Checked what's known${a.query || a.subject ? ` about ${quote(a.query ?? a.subject)}` : ''}`, `Checking what's known${a.query || a.subject ? ` about ${quote(a.query ?? a.subject)}` : ''}`, 'checked memory');
    case 'explore_context': return w(`Looked into ${quote(a.subject ?? a.about) || 'what\'s known'}`, `Looking into ${quote(a.subject ?? a.about) || 'what\'s known'}`, 'checked memory');
    case 'remember': return w(`Remembered ${quote(a.subject) || 'a fact'}`, `Remembering ${quote(a.subject) || 'a fact'}`, 'remembered facts');
    case 'share_memory': return w('Shared a fact', 'Sharing a fact', 'shared facts');
    case 'remember_about_user': return w(`Noted your ${str(a.what) || 'details'}`, `Noting your ${str(a.what) || 'details'}`, 'noted things about you');
    case 'forget_about_user': return w(`Forgot your ${str(a.what) || 'details'}`, `Forgetting your ${str(a.what) || 'details'}`, 'forgot what you asked');
    case 'search_chats': return w(`Searched past conversations${a.query ? ` for ${quote(a.query)}` : ''}`, `Searching past conversations${a.query ? ` for ${quote(a.query)}` : ''}`, 'searched past conversations');
    case 'read_chat': return w('Opened a past conversation', 'Opening a past conversation', 'read a past conversation');
    // built-ins
    case 'prove': return w(`Checked whether ${str(a.subject) || 'it'} is provably ${humanize(str(a.predicate) || 'so').toLowerCase()}`, `Checking what follows about ${str(a.subject) || 'it'}`, 'checked what can be proven');
    case 'propose_rule': return w(`Suggested a rule: ${humanize(str(a.name) || 'rule')}`, 'Suggesting a rule', 'suggested a rule');
    case 'load_skill': return w(`Followed the ${humanize(str(a.name) || 'skill')} skill`, `Loading the ${humanize(str(a.name) || 'skill')} skill`, 'followed a skill');
    case 'read_skill_file': return w(`Read the skill's ${file(a.path)}`, `Reading the skill's ${file(a.path)}`, 'followed a skill');
    case 'write_skill': return w(`Wrote a skill: ${humanize(str(a.name) || 'skill')}`, 'Writing a skill', 'wrote a skill');
    case 'ask_user': return w('Asked you a question', 'Asking you a question', 'asked you');
    case 'search_feed': return w('Looked for a shared tool', 'Looking for a shared tool', 'looked for shared tools');
    case 'search_tools': return w(`Looked for a tool${a.query ? ` to ${cut(str(a.query), 40)}` : ''}`, 'Looking for a tool', 'looked for tools');
    case 'build_tool': return w(`Built a tool: ${humanize(str(a.name) || 'tool')}`, 'Building a tool', 'built a tool');
    case 'create_agent': return w(`Created an agent: ${humanize(str(a.name) || 'agent')}`, 'Creating an agent', 'created an agent');
    case 'map_agent': {
      const n = Array.isArray(a.items) ? a.items.length : 0;
      const who = humanize(str(a.agent) || 'an agent');
      return w(`Worked through ${n || 'the'} item${n === 1 ? '' : 's'} with ${who}`, `Working through ${n || 'the'} item${n === 1 ? '' : 's'} with ${who}`, 'worked in parallel');
    }
    case 'define_entity': case 'define_action': case 'define_automation': case 'define_connector': case 'define_surface': {
      const what = name.slice('define_'.length);
      const label = { entity: 'the data', action: 'an action', automation: 'an automation', connector: 'a connector', surface: 'a screen' }[what] ?? what;
      return w(`Set up ${label}${a.name ? `: ${humanize(str(a.name))}` : ''}`, `Setting up ${label}`, 'built the app');
    }
  }
  // an agent asked (a tool of kind agent, or a subagent step)
  if (kind === 'agent') {
    const who = humanize(agent ?? name);
    return w(`Asked ${who}`, `Asking ${who}`, `asked ${who}`);
  }
  // a connected app's tool: "Used Gmail: search messages"
  const server = str(tool?.target?.server ?? tool?.target?.connection);
  if (kind === 'mcp' && server) {
    const app = title(humanize(server));
    const what = humanize(name, server);
    return w(`Used ${app}: ${what}`, `Using ${app}: ${what}`, `used ${app}`);
  }
  // anything else: the tool's own name, in words ("Get order", "Issue refund")
  const what = title(humanize(name));
  const writes = tool?.side_effect === 'write';
  const gist = kind === 'sql' ? (writes ? 'updated data' : 'looked up data') : kind === 'code' ? 'ran code' : `used ${humanize(name)}`;
  return w(what, what, gist);
}

/** A finished run in one line: "Read files, searched the web and ran Python". */
/** Steps too small to mention when there's anything else (looking around before the real work). */
const MINOR = new Set(['looked at the files', 'checked memory', 'followed a skill', 'looked for shared tools', 'looked for tools']);
export function summarize(gists: string[]): string {
  let seen = [...new Set(gists.filter(Boolean))];
  if (seen.some((g) => !MINOR.has(g))) seen = seen.filter((g) => !MINOR.has(g));
  if (!seen.length) return '';
  const shown = seen.length > 4 ? [...seen.slice(0, 3), `${seen.length - 3} more`] : seen;
  const s = shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  return title(s);
}

/**
 * How alarming a failed or blocked call is, from what happened after it. Most are recoveries: Python raised, the
 * agent fixed its code and ran it again. A raw traceback in red for those reads as if the request failed.
 * - recovered: a later call of the same tool worked
 * - retrying: the run is still going (the agent is on it)
 * - worked_around: the run succeeded without that call working
 * - bad: the run ended without succeeding: worth the person's attention
 */
export type FailureTone = 'recovered' | 'retrying' | 'worked_around' | 'bad';
export function failureTones(steps: { step_id: string; status: string; tool?: string | null; tool_name?: string | null }[], run: { running?: boolean; status?: string }): Record<string, FailureTone> {
  const out: Record<string, FailureTone> = {};
  const name = (s: (typeof steps)[number]) => s.tool ?? s.tool_name ?? '';
  steps.forEach((s, i) => {
    if (s.status !== 'failed' && s.status !== 'blocked') return;
    const later = steps.slice(i + 1).some((t) => name(t) === name(s) && t.status !== 'failed' && t.status !== 'blocked');
    out[s.step_id] = later ? 'recovered' : run.running ? 'retrying' : run.status === 'succeeded' ? 'worked_around' : 'bad';
  });
  return out;
}
