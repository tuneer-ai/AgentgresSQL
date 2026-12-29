import path from 'node:path';
import { defineConfig } from 'vitepress';
import llmstxt from 'vitepress-plugin-llms';

// The documentation site for Agentgres (GitHub Pages): npm run docs:dev / docs:build.
const REPO = 'https://github.com/tuneer-ai/AgentgresSQL';
// Pages kept in the repository but not on the site (design notes, status, benchmarks, the long tutorial): links to
// them go to GitHub.
const OFF_SITE = /^docs\/(design|positioning|research|reviews)\/|^docs\/(status|memory-benchmark|testing-on-mac|user-guide|overview|sql-reference|native-sql-catalog)\.md$/;

const guide = [
  { text: 'Start here', items: [
    { text: 'What Agentgres is', link: '/guide/' },
    { text: 'The ideas behind it', link: '/guide/why' },
    { text: 'How it compares', link: '/guide/compare' },
    { text: "What's new in it", link: '/guide/innovation' },
    { text: 'Words used in these docs', link: '/guide/glossary' },
  ] },
  { text: 'Get started', items: [
    { text: 'Install and run', link: '/guide/install' },
    { text: 'The desktop app', link: '/guide/desktop' },
    { text: 'Choose how', link: '/guide/start' },
    { text: 'With Studio (no code)', link: '/guide/start-studio' },
    { text: 'With SQL', link: '/guide/start-sql' },
    { text: 'With the REST API', link: '/guide/start-rest' },
    { text: 'With TypeScript', link: '/guide/start-typescript' },
  ] },
  { text: 'Use it', items: [
    { text: 'Pingu', link: '/guide/pingu' },
    { text: 'A tour of Studio', link: '/guide/studio' },
  ] },
  { text: 'Next', items: [
    { text: 'How Agentgres works', link: '/concepts/' },
    { text: 'Capabilities', link: '/features/all' },
    { text: 'Operate it for a team', link: '/operate/' },
  ] },
];
const r = (text: string, page: string) => ({ text, link: `/cookbook/${page}` });
// Capabilities: one group per area (Pinot's docs organize by area too), each with the explanation first, then the
// recipes, then the reference page. URLs stay as they were (features/, cookbook/, reference pages).
const f = (text: string, page: string) => ({ text, link: `/features/${page}` });
const capabilities = [
  { text: 'Overview', items: [
    { text: 'How Agentgres works', link: '/concepts/' },
    { text: 'All features', link: '/features/all' },
    { text: 'All recipes', link: '/cookbook/' },
  ] },
  { text: 'Agents and tools', collapsed: false, items: [
    r('Query and update your tables', 'query-your-data'), r('Call an HTTP API', 'call-an-api'), r('Call your own code', 'call-your-own-code'),
    r('Calculate with Python', 'run-python'), r('Work with files', 'work-with-files'), r('Answers in a fixed shape', 'structured-answers'),
    r('Plan and check its work', 'plan-and-check'), r('Hand work to a specialist', 'delegate-to-a-specialist'),
    { text: 'Reference: tools', link: '/tools' },
  ] },
  { text: 'Governance', collapsed: false, items: [
    f('Policies and approvals', 'policies'), r('Require approval', 'require-approval'), r('Stop the wrong thing', 'block-unsafe-actions'),
    r('Limit spending', 'limit-cost'), r('Control who can use what', 'control-access'), r('Watch and audit', 'watch-and-audit'),
  ] },
  { text: 'Memory', collapsed: false, items: [
    f('Memory: how agents learn', 'memory'), r('Let agents learn', 'learn-from-runs'), r('Remember people and facts', 'remember-facts'),
    { text: 'Reference: memory', link: '/memory' },
  ] },
  { text: 'Semantic context', collapsed: false, items: [
    f('Facts and the context graph', 'context-graph'), f('Rules and proofs', 'reasoning'),
    { text: 'Reference: the context graph', link: '/memory#the-context-graph' },
  ] },
  { text: 'Evals and testing', collapsed: false, items: [
    f('Evals', 'evals'), r('Test before you ship', 'evaluate'), r('Try changes safely', 'shadow-and-replay'),
  ] },
  { text: 'Integrations', collapsed: false, items: [
    f('Connections', 'connections'), r('Connect your apps', 'connect-your-apps'), r('Use an MCP server you run', 'use-an-mcp-server'),
    { text: 'Reference: connections', link: '/connections' }, { text: 'All integrations', link: '/integrations' },
  ] },
  { text: 'Skills', collapsed: false, items: [f('Skills', 'skills'), r('Teach a procedure', 'teach-a-procedure')] },
  { text: 'Apps and automations', collapsed: false, items: [
    f('Apps', 'apps'), r('Build an app', 'build-an-app'), r('Automate', 'automate'), r('Let Pingu build it', 'let-pingu-build-an-app'),
    { text: 'Reference: apps', link: '/apps' }, { text: 'Reference: MCP Apps', link: '/mcp-apps' },
  ] },
  { text: 'Conversations and channels', collapsed: false, items: [
    r('Chat anywhere', 'chat'), r('Any SQL client', 'any-sql-client'), r('Embed in a Node app', 'embed-in-typescript'),
    { text: 'Reference: conversations', link: '/conversations' },
  ] },
  { text: 'Durability and scale', collapsed: false, items: [
    { text: 'How runs recover', link: '/recovery' }, r('Recover from failures', 'recover-from-failures'),
    f('Parallel work and scale', 'parallel-work'), r('Move agents', 'move-agents'),
  ] },
];
const operate = [
  { text: 'Operate', items: [
    { text: 'Overview', link: '/operate/' },
    { text: 'Going to production', link: '/guide/production' },
    { text: 'Migrations', link: '/migrations' },
    { text: 'How runs recover', link: '/recovery' },
    { text: 'Watch and audit', link: '/cookbook/watch-and-audit' },
    { text: 'Control who can use what', link: '/cookbook/control-access' },
    { text: 'Limit spending', link: '/cookbook/limit-cost' },
    { text: 'Move agents', link: '/cookbook/move-agents' },
    { text: 'Troubleshooting', link: '/guide/troubleshooting' },
  ] },
];
const reference = [
  { text: 'SQL', items: [
    { text: 'Statements', link: '/native-sql' },
    { text: 'Options, expressions, errors', link: '/options-and-errors' },
  ] },
  { text: 'Topics', items: [
    { text: 'Tools', link: '/tools' }, { text: 'Connections', link: '/connections' }, { text: 'Integrations', link: '/integrations' }, { text: 'Conversations', link: '/conversations' },
    { text: 'Memory and the context graph', link: '/memory' }, { text: 'Apps', link: '/apps' }, { text: 'MCP Apps', link: '/mcp-apps' }, { text: 'Recovery', link: '/recovery' },
    { text: 'Studio', link: '/studio' }, { text: 'Migrations', link: '/migrations' },
  ] },
];

/**
 * Links in the docs are written for GitHub (relative paths, README links from the repo root). On the site, a link
 * to a page stays a page link; a link to anything outside docs/ (source, examples, the proxy) goes to GitHub.
 */
function repoLinks(md: any) {
  const base = md.renderer.rules.link_open ?? ((t: any, i: number, o: any, _e: any, s: any) => s.renderToken(t, i, o));
  md.renderer.rules.link_open = (tokens: any, idx: number, options: any, env: any, self: any) => {
    const a = tokens[idx];
    const href: string = a.attrGet('href') ?? '';
    if (href && !/^([a-z]+:|#|\/)/i.test(href)) {
      const [target, hash = ''] = href.split('#');
      const repoPath = path.posix.normalize(path.posix.join('docs', path.posix.dirname(env.relativePath ?? ''), target));
      if (repoPath.startsWith('docs/') && /\.md$/.test(repoPath) && !OFF_SITE.test(repoPath)) {
        const page = '/' + repoPath.slice(5).replace(/\.md$/, '');
        a.attrSet('href', page + (hash ? `#${hash}` : ''));
      } else if (repoPath.startsWith('docs/') && /\.(svg|png|jpe?g)$/.test(repoPath)) {
        // images in docs/ stay relative
      } else if (repoPath && !repoPath.startsWith('..')) {
        const dir = /\/$/.test(target) || !/\.[a-z0-9]+$/i.test(repoPath);
        a.attrSet('href', `${REPO}/${dir ? 'tree' : 'blob'}/main/${repoPath.replace(/\/$/, '')}${hash ? `#${hash}` : ''}`);
        a.attrSet('target', '_blank');
      }
    }
    return base(tokens, idx, options, env, self);
  };
}

export default defineConfig({
  title: 'Agentgres',
  description: 'Build, run, govern and improve AI agents with SQL, on PostgreSQL or embedded PGlite.',
  base: '/AgentgresSQL/',
  cleanUrls: true,
  srcExclude: ['sql-reference.md', 'native-sql-catalog.md', 'design/**', 'positioning/**', 'research/**', 'reviews/**', 'status.md', 'memory-benchmark.md', 'testing-on-mac.md', 'user-guide.md', 'overview.md'],
  head: [['link', { rel: 'icon', href: '/AgentgresSQL/favicon.svg' }]],
  markdown: {
    config: (md) => {
      repoLinks(md);
      // the docs are plain Markdown written for GitHub: {{ }} and <placeholders> are text, not Vue templates
      const render = md.render.bind(md);
      md.render = (src: string, env: any) => (env?.relativePath === 'index.md' ? render(src, env) : `<div v-pre>${render(src, env)}</div>`);
    },
    languageAlias: { plpgsql: 'sql' },
  },
  // llms.txt, llms-full.txt and a Markdown copy of every page (page.md), for AI tools reading the docs
  vite: { plugins: [llmstxt({
    title: 'Agentgres',
    description: 'The open agent platform: a control plane and runtime for AI agents in PostgreSQL. Every action is checked against your rules and recorded, and what one run learns, every agent reuses.',
    // each section once, in reading order (the site's sidebar repeats them under several paths)
    sidebar: [...guide, ...capabilities, ...operate, ...reference],
  })] },
  appearance: 'dark',   // the Tuneer.AI look is dark; the toggle still offers light
  themeConfig: {
    logo: '/logo.svg',
    nav: [
      { text: 'Start here', link: '/guide/', activeMatch: '^/guide/(?!production|troubleshooting|pingu)' },
      { text: 'Capabilities', activeMatch: '^/(concepts|features|cookbook)/|^/recovery', items: [
        { text: 'How Agentgres works', link: '/concepts/' },
        { text: 'Agents and tools', link: '/cookbook/query-your-data' },
        { text: 'Governance', link: '/features/policies' },
        { text: 'Memory', link: '/features/memory' },
        { text: 'Semantic context', link: '/features/context-graph' },
        { text: 'Evals and testing', link: '/features/evals' },
        { text: 'Integrations', link: '/features/connections' },
        { text: 'Skills', link: '/features/skills' },
        { text: 'Apps and automations', link: '/features/apps' },
        { text: 'Durability and scale', link: '/features/parallel-work' },
        { text: 'All features', link: '/features/all' },
      ] },
      { text: 'Pingu', link: '/guide/pingu', activeMatch: '^/guide/pingu' },
      { text: 'Operate', link: '/operate/', activeMatch: '^/(operate/|migrations|guide/(production|troubleshooting))' },
      { text: 'Reference', link: '/reference', activeMatch: '^/(reference|native-sql|options-and-errors|tools|connections|integrations|conversations|memory|apps|studio)' },
    ],
    sidebar: {
      '/guide/production': operate,
      '/guide/troubleshooting': operate,
      '/guide/': guide,
      '/concepts/': capabilities,
      '/features/': capabilities,
      '/cookbook/': capabilities,
      '/recovery': capabilities,
      '/operate/': operate,
      '/migrations': operate,
      '/': reference,
    },
    socialLinks: [{ icon: 'github', link: REPO }],
    search: { provider: 'local' },
    editLink: { pattern: `${REPO}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
    outline: { level: [2, 3] },
    footer: { message: 'Agentgres (formerly AgentSQL). The package, CLI and SQL schema are still named agentsql.' },
  },
});
