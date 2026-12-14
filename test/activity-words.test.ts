/** The activity list says what a step did in plain words, not with tool names (studio/src/activity-words.ts). */
import { describe as suite, expect, it } from 'vitest';
import { describe, summarize } from '../studio/src/activity-words.js';

suite('activity in plain words', () => {
  it('names what each step did, not the tool', () => {
    expect(describe('read_file', { path: 'uploads/Semantic_Data_Catalog_PRD.md' }, 'sql')).toMatchObject({
      done: 'Read Semantic Data Catalog PRD.md', doing: 'Reading Semantic Data Catalog PRD.md', gist: 'read files' });
    expect(describe('list_files', {}, 'sql').done).toBe('Looked at the files');
    expect(describe('run_python', { code: 'import pandas' }, 'code').done).toBe('Ran Python');
    expect(describe('view_image', { path: 'outputs/architecture.png' }, 'sql').done).toBe('Looked at architecture.png');
    expect(describe('web_search', { query: 'semantic data catalog primitives' }, 'http').done).toBe('Searched the web for “semantic data catalog primitives”');
    expect(describe('web_fetch', { url: 'https://www.example.com/a/b' }, 'http').done).toBe('Read example.com');
    expect(describe('remember_about_user', { what: 'role', value: 'VP' }, 'sql').done).toBe('Noted your role');
    expect(describe('load_skill', { name: 'write-document' }, 'skill').done).toBe('Followed the write document skill');
    expect(describe('map_agent', { agent: 'summarizer', items: [1, 2, 3] }, 'builtin').done).toBe('Worked through 3 items with summarizer');
    expect(describe('define_surface', { name: 'ride_board' }, 'builtin').done).toBe('Set up a screen: ride board');
  });
  it('falls back to the tool, in words: agents, connected apps, your own tools', () => {
    expect(describe('fraud_check', { order_id: 'A-1' }, 'agent', undefined, 'fraud_agent').done).toBe('Asked fraud agent');
    expect(describe('gmail_search_messages', { q: 'x' }, 'mcp', { name: 'gmail_search_messages', target: { server: 'gmail', tool: 'search' } }).done)
      .toBe('Used Gmail: search messages');
    expect(describe('get_order', { order_id: 'A-1' }, 'sql', { name: 'get_order', side_effect: 'read' })).toMatchObject({ done: 'Get order', gist: 'looked up data' });
    expect(describe('issue_refund', {}, 'sql', { name: 'issue_refund', side_effect: 'write' }).gist).toBe('updated data');
  });
  it('sums up a finished run', () => {
    expect(summarize(['looked at the files', 'read files', 'read files', 'searched the web', 'ran Python', 'looked at images']))
      .toBe('Read files, searched the web, ran Python and looked at images');   // looking around isn't worth saying
    expect(summarize(['read files', 'searched the web', 'ran Python', 'looked at images', 'wrote files'])).toBe('Read files, searched the web, ran Python and 2 more');
    expect(summarize(['looked at the files'])).toBe('Looked at the files');
    expect(summarize(['read files', 'ran Python'])).toBe('Read files and ran Python');
    expect(summarize([])).toBe('');
  });
});

import { failureTones } from '../studio/src/activity-words.js';
suite('failed calls are told by what happened next', () => {
  const steps = [
    { step_id: '1', tool: 'run_python', status: 'committed' },
    { step_id: '2', tool: 'run_python', status: 'failed' },      // ValueError, fixed by the next call
    { step_id: '3', tool: 'run_python', status: 'committed' },
    { step_id: '4', tool: 'web_fetch', status: 'blocked' },      // never worked
    { step_id: '5', tool: 'run_python', status: 'failed' },      // the latest
  ];
  it('a call that worked on a later try is recovered, whatever the run did', () => {
    for (const run of [{ running: true }, { status: 'succeeded' }, { status: 'failed' }]) expect(failureTones(steps, run)['2']).toBe('recovered');
  });
  it('the rest: retrying while the run works, worked around once it succeeds, alarming only if it did not', () => {
    expect(failureTones(steps, { running: true })).toMatchObject({ 4: 'retrying', 5: 'retrying' });
    expect(failureTones(steps, { status: 'succeeded' })).toMatchObject({ 4: 'worked_around', 5: 'worked_around' });
    expect(failureTones(steps, { status: 'failed' })).toMatchObject({ 4: 'bad', 5: 'bad' });
    expect(Object.keys(failureTones(steps, { status: 'succeeded' }))).toEqual(['2', '4', '5']);
  });
});
