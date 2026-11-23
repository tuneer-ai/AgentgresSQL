/**
 * `agentsql chat`: talk to an agent in the terminal.
 *
 * Messages go in with agentsql.send_message; everything shown comes back as live events from the
 * thread's NOTIFY channel — the reply as it is written, tool calls as they are decided and run,
 * questions (ask_user), approvals and the final answer. Any executor connected to the same
 * database can do the work; with `executor` set, one runs in this process.
 */
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { AgentSQL } from './client.js';
import type { Executor } from './executor.js';

export interface ChatOptions {
  client: AgentSQL;
  agent?: string;
  threadId?: string;
  /** Run an executor in this process (needed for an in-memory database). */
  executor?: Executor;
  input?: Readable;
  output?: Writable;
  /** Also show the model's own prose and every step status. */
  verbose?: boolean;
  color?: boolean;
}

const HIDDEN_TOOLS = new Set(['ask_user', 'update_plan']);

function argText(args: any) {
  if (!args || typeof args !== 'object') return '';
  return Object.entries(args).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ');
}

/** Start an interactive chat. Resolves when the user quits (or the input ends and the agent is idle). */
export async function runChat(o: ChatOptions): Promise<{ threadId: string }> {
  const { client } = o;
  const out = o.output ?? process.stdout;
  const color = o.color ?? (out as any).isTTY === true;
  const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const dim = paint('2'), bold = paint('1'), green = paint('32'), red = paint('31'), yellow = paint('33'), cyan = paint('36');

  let threadId = o.threadId ?? await client.startThread(o.agent ?? (() => { throw new Error('agent or threadId is required'); })());
  const agent = o.agent ?? (await client.sql('SELECT agent_name FROM agentsql.threads WHERE thread_id = $1', [threadId])).rows[0]?.agent_name;

  const tty = (out as any).isTTY === true;
  let rl: readline.Interface | undefined;   // created last, so no input line is read before its handler exists
  let streaming: string | null = null;   // run whose reply is being printed
  let busy = false;                      // waiting for the agent
  let idleWaiters: (() => void)[] = [];
  const write = (s: string) => out.write(s);
  const line = (s: string) => {
    if (streaming) { write('\n'); streaming = null; }
    write(`\r\x1b[K`.repeat(color ? 1 : 0) + s + '\n');
  };
  const settle = () => {
    busy = false;
    rl?.prompt(true);
    const w = idleWaiters; idleWaiters = []; w.forEach((f) => f());
  };

  const onEvent = (e: any) => {
    if (e.type === 'delta') {
      if (e.depth > 0) return;
      if (e.kind === 'text') { if (o.verbose) line(dim(`  … ${e.text.trim()}`)); return; }
      if (e.kind === 'reset') {   // the reply was cut off and is being written again
        if (streaming === e.run_id) { write(`\n${dim('  (cut off; writing it again)')}\n`); streaming = null; }
        return;
      }
      if (streaming !== e.run_id) {
        if (streaming) write('\n');
        write(`\r${color ? '\x1b[K' : ''}${cyan(`${agent}> `)}`);
        streaming = e.run_id;
      }
      write(e.text);
      return;
    }
    if (e.type === 'step') {
      if (!['tool', 'subagent'].includes(e.kind) || HIDDEN_TOOLS.has(e.tool)) return;
      const call = `${e.tool}(${argText(e.args)})`;
      const pad = '  '.repeat((e.depth ?? 0) + 1);   // subagent steps are indented
      if (e.status === 'committed') line(dim(`${pad}${green('✓')} ${call}`));
      else if (e.status === 'blocked') line(`${pad}${red('✗')} ${call} ${dim('— ' + (e.message ?? 'blocked'))}`);
      else if (e.status === 'failed') line(`${pad}${red('✗')} ${call} ${dim('— ' + (e.error ?? 'failed'))}`);
      else if (o.verbose) line(dim(`${pad}· ${call} ${e.status}`));   // approvals are announced by a thread message
      return;
    }
    if (e.type === 'message') {
      if (e.role === 'user') return;   // the user's own words are already on screen
      if (e.role === 'system') {
        line(yellow(`  ${e.content}`));
        if (e.meta?.kind === 'approval') line(dim('  (/approve or /deny <reason> to decide here)'));
        if (e.meta?.kind === 'stopped' || e.meta?.kind === 'approval') settle();
        return;
      }
      const streamed = streaming === e.run_id;
      if (streamed) { write('\n'); streaming = null; } else line(`${cyan(`${agent}> `)}${e.content}`);
      if (e.meta?.kind === 'question' && Array.isArray(e.meta.options)) line(dim(`  options: ${e.meta.options.map((x: string, i: number) => `[${i + 1}] ${x}`).join('  ')}`));
      settle();
    }
  };
  const unsubscribe = await client.subscribe(threadId, onEvent);
  o.executor?.start();

  line(dim(`Chatting with ${agent} (thread ${threadId}). /help for commands.`));
  for (const m of await client.threadMessages(threadId)) {   // an existing thread: show it
    line(`${m.role === 'user' ? bold('you> ') : m.role === 'agent' ? cyan(`${agent}> `) : yellow('  ')}${m.content}`);
  }

  const pendingApprovals = async () => (await client.sql(
    `SELECT a.approval_id FROM agentsql.approvals a JOIN agentsql.runs r ON r.run_id = a.run_id
     WHERE r.thread_id = $1 AND a.status = 'pending' ORDER BY a.created_at`, [threadId])).rows.map((r: any) => r.approval_id as string);

  async function handle(text: string): Promise<boolean> {
    const t = text.trim();
    if (!t) return true;
    if (t === '/quit' || t === '/exit') return false;
    if (t === '/help') {
      line(dim('  /approve [reason]  approve what the agent is waiting for\n  /deny <reason>     deny it\n  /new               start a new thread\n  /history           show this thread\n  /quit              leave'));
      return true;
    }
    if (t.startsWith('/approve') || t.startsWith('/deny')) {
      const ids = await pendingApprovals();
      if (!ids.length) { line(dim('  nothing is waiting for approval')); return true; }
      const deny = t.startsWith('/deny');
      const reason = t.replace(/^\/(approve|deny)\s*/, '') || null;
      for (const id of ids) await client.decideApproval(id, deny ? 'deny' : 'approve', reason ?? undefined);
      line(dim(`  ${deny ? 'denied' : 'approved'} ${ids.length} request${ids.length > 1 ? 's' : ''}`));
      busy = true;
      return true;
    }
    if (t === '/new') {
      await unsubscribeCurrent();
      threadId = await client.startThread(agent);
      current = await client.subscribe(threadId, onEvent);
      line(dim(`  new thread ${threadId}`));
      return true;
    }
    if (t === '/history') {
      for (const m of await client.threadMessages(threadId)) line(dim(`  ${m.seq}. ${m.role}: ${m.content}`));
      return true;
    }
    busy = true;
    try {
      await client.sendMessage(threadId, t);
    } catch (e) {
      line(red(`  ${(e as Error).message}`));
      busy = false;
    }
    return true;
  }
  let current = unsubscribe;
  const unsubscribeCurrent = () => current();

  rl = readline.createInterface({ input: o.input ?? process.stdin, output: out, terminal: tty });
  rl.setPrompt(bold('you> '));
  await new Promise<void>((resolve) => {
    const r = rl!;
    let queue = Promise.resolve(true);
    const finish = async () => {
      await queue;
      if (busy) await new Promise<void>((r) => idleWaiters.push(r));   // input ended: let the agent answer first
      resolve();
    };
    r.on('line', (l) => {
      queue = queue.then(async (go) => {
        if (!go) return false;
        if (busy && !tty) await new Promise<void>((r) => idleWaiters.push(r));   // piped input: one turn at a time
        const keep = await handle(l);
        if (!keep) { r.close(); }
        else if (!busy) r.prompt(true);
        return keep;
      });
    });
    r.on('close', () => { void finish(); });
    r.prompt();
  });
  await unsubscribeCurrent();
  await o.executor?.stop();
  if (streaming) write('\n');
  return { threadId };
}
