import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitepress';

const packageVersion = (
  JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

export default defineConfig({
  title: 'Portler',
  description: 'Process runner with automatic port assignment and env resolution, from local development to production.',
  base: '/Portler/',
  cleanUrls: true,
  lastUpdated: true,
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: '/Portler/logo.svg' }]],

  themeConfig: {
    nav: [
      { text: 'Guide', link: '/guide/what-is-portler', activeMatch: '/guide/' },
      { text: 'Reference', link: '/reference/configuration', activeMatch: '/reference/' },
      {
        text: `v${packageVersion}`,
        items: [
          { text: 'npm', link: 'https://www.npmjs.com/package/portler' },
          { text: 'Releases', link: 'https://github.com/YJJosh/Portler/releases' },
        ],
      },
    ],

    sidebar: {
      '/guide/': [
        {
          text: 'Introduction',
          items: [
            { text: 'What is Portler?', link: '/guide/what-is-portler' },
            { text: 'Install', link: '/guide/install' },
            { text: 'Getting started', link: '/guide/getting-started' },
            { text: 'Agent skill', link: '/guide/agent-skill' },
          ],
        },
        {
          text: 'Core concepts',
          items: [
            { text: 'Services & environment', link: '/guide/services' },
            { text: 'Ports', link: '/guide/ports' },
            { text: 'Dependencies & readiness', link: '/guide/dependencies' },
            { text: 'Setup & production', link: '/guide/setup-and-production' },
          ],
        },
        {
          text: 'Tools and containers',
          items: [
            { text: 'Runtimes', link: '/guide/runtimes' },
            { text: 'Docker services', link: '/guide/docker' },
            { text: 'Container engines', link: '/guide/container-engines' },
            { text: 'Kubernetes mode', link: '/guide/kubernetes' },
          ],
        },
        {
          text: 'Data',
          items: [
            { text: 'Volumes', link: '/guide/volumes' },
            { text: 'Databases & presets', link: '/guide/databases' },
          ],
        },
        {
          text: 'Reaching the project',
          items: [
            { text: 'Proxy: one project URL', link: '/guide/proxy' },
            { text: 'Sharing over the network', link: '/guide/sharing' },
          ],
        },
        {
          text: 'Machine and team',
          items: [
            { text: 'Interactive mode', link: '/guide/interactive' },
            { text: 'Portler in CI', link: '/guide/ci' },
            { text: 'Download proxies & mirrors', link: '/guide/mirrors' },
            { text: 'Admin policy', link: '/guide/admin-policy' },
          ],
        },
      ],

      '/reference/': [
        {
          text: 'Reference',
          items: [
            { text: 'portler.yml', link: '/reference/configuration' },
            { text: 'Environment variables', link: '/reference/environment' },
            { text: 'Generated files', link: '/reference/generated-files' },
            { text: 'Network access', link: '/reference/network' },
            { text: 'Versions and support', link: '/reference/versions' },
          ],
        },
        {
          text: 'CLI',
          items: [
            { text: 'Overview', link: '/reference/cli/' },
          ],
        },
        {
          text: 'Run',
          items: [
            { text: 'portler up', link: '/reference/cli/up' },
            { text: 'portler down', link: '/reference/cli/down' },
            { text: 'portler restart', link: '/reference/cli/restart' },
            { text: 'portler start', link: '/reference/cli/start' },
            { text: 'portler setup', link: '/reference/cli/setup' },
            { text: 'portler run', link: '/reference/cli/run' },
            { text: 'portler exec', link: '/reference/cli/exec' },
          ],
        },
        {
          text: 'Inspect',
          items: [
            { text: 'portler ps', link: '/reference/cli/ps' },
            { text: 'portler logs', link: '/reference/cli/logs' },
            { text: 'portler ports', link: '/reference/cli/ports' },
            { text: 'portler env', link: '/reference/cli/env' },
            { text: 'portler check', link: '/reference/cli/check' },
          ],
        },
        {
          text: 'Data',
          items: [
            { text: 'portler volumes', link: '/reference/cli/volumes' },
            { text: 'portler clean', link: '/reference/cli/clean' },
          ],
        },
        {
          text: 'Deploy',
          items: [
            { text: 'portler compose render', link: '/reference/cli/compose-render' },
            { text: 'portler k8s render', link: '/reference/cli/k8s-render' },
            { text: 'portler lock', link: '/reference/cli/lock' },
          ],
        },
        {
          text: 'Portler',
          items: [
            { text: 'portler init', link: '/reference/cli/init' },
            { text: 'portler update', link: '/reference/cli/update' },
            { text: 'portler interactive', link: '/reference/cli/interactive' },
            { text: 'portler policy', link: '/reference/cli/policy' },
          ],
        },
      ],
    },

    socialLinks: [{ icon: 'github', link: 'https://github.com/YJJosh/Portler' }],

    search: {
      provider: 'local',
    },

    editLink: {
      pattern: 'https://github.com/YJJosh/Portler/edit/main/docs/:path',
      text: 'Edit this page on GitHub',
    },

    footer: {
      message: 'Released under the MIT License.',
    },

    outline: { level: [2, 3] },
  },
});
