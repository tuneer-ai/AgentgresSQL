import path from 'node:path';
import { defineConfig } from 'vitepress';

// The documentation site for Agentgres (GitHub Pages): npm run docs:dev / docs:build.
const REPO = 'https://github.com/tuneer-ai/AgentgresSQL';
const design = [
  ['00-README', 'The design packet'], ['01-product-requirements', 'Product requirements'], ['02-architecture', 'Architecture'],
  ['03-language-grammar', 'Language grammar'], ['04-data-model', 'Data model'], ['05-execution-semantics', 'Execution semantics'],
  ['06-policy-governance', 'Policy and governance'], ['07-memory', 'Memory'], ['08-api-spec', 'API spec'], ['09-scaling-operations', 'Scaling and operations'],
  ['10-market-competition', 'Market and competition'], ['11-roadmap-plan', 'Roadmap'], ['12-appendix-ideas-explored', 'Ideas explored'],
  ['13-sandboxing', 'Sandboxing'], ['14-evaluation', 'Evaluation'], ['15-skills', 'Skills'], ['16-grants', 'Grants'],
  ['17-builtin-tools-gap-analysis', 'Built-in tools'], ['18-apps', 'Apps'], ['19-context-graph', 'Context graph'],
].map(([f, t]) => ({ text: `${f.slice(0, 2)} · ${t}`, link: `/design/${f}` }));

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
      // the overview includes the README, whose links start at the repo root
      const fromRoot = env.relativePath === 'overview.md';
      const repoPath = path.posix.normalize(fromRoot ? target : path.posix.join('docs', path.posix.dirname(env.relativePath ?? ''), target));
      if (repoPath.startsWith('docs/') && /\.md$/.test(repoPath) && !/^docs\/(positioning|research|reviews)\//.test(repoPath)
          && repoPath !== 'docs/design/AgentSQL-design-packet-combined.md') {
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
  srcExclude: ['positioning/**', 'research/**', 'reviews/**', 'design/AgentSQL-design-packet-combined.md'],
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
      { text: 'Guide', link: '/user-guide', activeMatch: '^/(user-guide|overview|studio|conversations|tools|apps|memory|recovery|migrations|testing-on-mac)' },
      { text: 'Native SQL', link: '/native-sql', activeMatch: '^/(native-sql|native-sql-catalog|sql-reference)' },
      { text: 'Status', link: '/status' },
      { text: 'Design', link: '/design/00-README', activeMatch: '^/design/' },
    ],
    sidebar: {
      '/design/': [{ text: 'Design packet', items: design }],
      '/': [
        { text: 'Start', items: [
          { text: 'Overview', link: '/overview' },
          { text: 'User guide', link: '/user-guide' },
          { text: 'What’s built', link: '/status' },
        ] },
        { text: 'Native SQL', items: [
          { text: 'Statements: CREATE AGENT, RUN AGENT…', link: '/native-sql' },
          { text: 'Every statement and the SQL it becomes', link: '/native-sql-catalog' },
          { text: 'SQL functions, views and errors', link: '/sql-reference' },
          { text: 'Grammar (design)', link: '/design/03-language-grammar' },
        ] },
        { text: 'Building agents', items: [
          { text: 'Writing tools', link: '/tools' },
          { text: 'Conversations and the HTTP API', link: '/conversations' },
          { text: 'Learning memory and the context graph', link: '/memory' },
          { text: 'Apps', link: '/apps' },
          { text: 'Connections', link: '/connections' },
          { text: 'Recovery', link: '/recovery' },
        ] },
        { text: 'Running it', items: [
          { text: 'Agentgres Studio', link: '/studio' },
          { text: 'Migrations', link: '/migrations' },
          { text: 'Testing on a Mac', link: '/testing-on-mac' },
          { text: 'Memory benchmark', link: '/memory-benchmark' },
        ] },
      ],
    },
    socialLinks: [{ icon: 'github', link: REPO }],
    search: { provider: 'local' },
    editLink: { pattern: `${REPO}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
    outline: { level: [2, 3] },
    footer: { message: 'Agentgres (formerly AgentSQL). The package, CLI and SQL schema are still named agentsql.' },
  },
});
