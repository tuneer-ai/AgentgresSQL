import path from 'node:path';
import { defineConfig } from 'vitepress';

// The documentation site for Agentgres (GitHub Pages): npm run docs:dev / docs:build.
const REPO = 'https://github.com/tuneer-ai/AgentgresSQL';
// Pages kept in the repository but not on the site (design notes, status, benchmarks, the long tutorial): links to
// them go to GitHub.
const OFF_SITE = /^docs\/(design|positioning|research|reviews)\/|^docs\/(status|memory-benchmark|testing-on-mac|user-guide|overview)\.md$/;

const guide = [
  { text: 'Start here', items: [
    { text: 'What Agentgres is', link: '/guide/' },
    { text: 'The ideas behind it', link: '/guide/why' },
    { text: 'How it compares', link: '/guide/compare' },
    { text: 'Words used in these docs', link: '/guide/glossary' },
    { text: 'Install and run', link: '/guide/install' },
  ] },
  { text: 'Get started', items: [
    { text: 'Choose how', link: '/guide/start' },
    { text: 'With Studio (no code)', link: '/guide/start-studio' },
    { text: 'With SQL', link: '/guide/start-sql' },
    { text: 'With the REST API', link: '/guide/start-rest' },
    { text: 'With TypeScript', link: '/guide/start-typescript' },
  ] },
  { text: 'Using it', items: [
    { text: 'A tour of Studio', link: '/guide/studio' },
    { text: 'Pingu', link: '/guide/pingu' },
    { text: 'Going to production', link: '/guide/production' },
    { text: 'Troubleshooting', link: '/guide/troubleshooting' },
  ] },
];
const features = [{ text: 'Features in depth', items: [
  { text: 'Overview', link: '/features/' },
  { text: 'All features', link: '/features/all' },
  { text: 'Policies and approvals', link: '/features/policies' },
  { text: 'Memory', link: '/features/memory' },
  { text: 'Facts and the context graph', link: '/features/context-graph' },
  { text: 'Evals', link: '/features/evals' },
  { text: 'Connections', link: '/features/connections' },
  { text: 'Skills', link: '/features/skills' },
  { text: 'Apps', link: '/features/apps' },
  { text: 'Parallel work and scale', link: '/features/parallel-work' },
] }];
const r = (text: string, page: string) => ({ text, link: `/cookbook/${page}` });
const cookbook = [
  { text: 'Overview', items: [r('All recipes', '')] },
  { text: 'Give agents abilities', items: [
    r('Query and update your tables', 'query-your-data'), r('Call an HTTP API', 'call-an-api'), r('Call your own code', 'call-your-own-code'),
    r('Calculate with Python', 'run-python'), r('Connect your apps', 'connect-your-apps'), r('Use an MCP server you run', 'use-an-mcp-server'),
    r('Hand work to a specialist', 'delegate-to-a-specialist'), r('Teach a procedure', 'teach-a-procedure'), r('Work with files', 'work-with-files'),
  ] },
  { text: 'Make agents dependable', items: [
    r('Answers in a fixed shape', 'structured-answers'), r('Plan and check its work', 'plan-and-check'), r('Require approval', 'require-approval'),
    r('Stop the wrong thing', 'block-unsafe-actions'), r('Limit spending', 'limit-cost'), r('Control who can use what', 'control-access'),
    r('Recover from failures', 'recover-from-failures'),
  ] },
  { text: 'Talk to agents', items: [r('Chat anywhere', 'chat'), r('Any SQL client', 'any-sql-client'), r('Embed in a Node app', 'embed-in-typescript')] },
  { text: 'Make agents better', items: [
    r('Let agents learn', 'learn-from-runs'), r('Remember people and facts', 'remember-facts'), r('Test before you ship', 'evaluate'),
    r('Try changes safely', 'shadow-and-replay'),
  ] },
  { text: 'Build apps', items: [r('Build an app', 'build-an-app'), r('Automate', 'automate'), r('Let Pingu build it', 'let-pingu-build-an-app')] },
  { text: 'Run it', items: [r('Watch and audit', 'watch-and-audit'), r('Move agents', 'move-agents')] },
];
const reference = [
  { text: 'SQL', items: [
    { text: 'Statements', link: '/native-sql' },
    { text: 'Every statement and its SQL', link: '/native-sql-catalog' },
    { text: 'Functions, views, errors', link: '/sql-reference' },
  ] },
  { text: 'Topics', items: [
    { text: 'Tools', link: '/tools' }, { text: 'Connections', link: '/connections' }, { text: 'Conversations', link: '/conversations' },
    { text: 'Memory and the context graph', link: '/memory' }, { text: 'Apps', link: '/apps' }, { text: 'Recovery', link: '/recovery' },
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
  srcExclude: ['design/**', 'positioning/**', 'research/**', 'reviews/**', 'status.md', 'memory-benchmark.md', 'testing-on-mac.md', 'user-guide.md', 'overview.md'],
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
  themeConfig: {
    logo: '/favicon.svg',
    nav: [
      { text: 'Guide', link: '/guide/', activeMatch: '^/guide/' },
      { text: 'Features', link: '/features/', activeMatch: '^/features/' },
      { text: 'Cookbook', link: '/cookbook/', activeMatch: '^/cookbook/' },
      { text: 'Reference', link: '/reference', activeMatch: '^/(reference|native-sql|native-sql-catalog|sql-reference|tools|connections|conversations|memory|apps|recovery|studio|migrations)' },
    ],
    sidebar: {
      '/guide/': guide,
      '/features/': features,
      '/cookbook/': cookbook,
      '/': reference,
    },
    socialLinks: [{ icon: 'github', link: REPO }],
    search: { provider: 'local' },
    editLink: { pattern: `${REPO}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
    outline: { level: [2, 3] },
    footer: { message: 'Agentgres (formerly AgentSQL). The package, CLI and SQL schema are still named agentsql.' },
  },
});
