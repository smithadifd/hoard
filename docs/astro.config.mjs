// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://smithadifd.github.io',
  base: '/hoard',
  integrations: [
    starlight({
      title: 'Hoard',
      description: 'Self-hosted game deal tracker and backlog manager. Reference docs and self-hosting guide.',
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/smithadifd/hoard',
        },
      ],
      sidebar: [
        {
          label: 'Architecture',
          items: [
            { label: 'How it works', link: '/architecture/' },
            { label: 'Scoring engine', link: '/architecture/scoring-engine/' },
          ],
        },
        {
          label: 'Features',
          items: [
            { label: 'Overview', link: '/features/' },
            { label: 'Discord alerts', link: '/features/alerts/' },
            { label: 'Backlog recommender', link: '/features/backlog/' },
          ],
        },
        {
          label: 'Self-hosting',
          items: [
            { label: 'Guide', link: '/self-hosting/' },
            { label: 'Configuration', link: '/self-hosting/configuration/' },
            { label: 'Backup and restore', link: '/self-hosting/backups/' },
            { label: 'Upgrading', link: '/self-hosting/upgrading/' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Product philosophy', link: '/product-philosophy/' },
            { label: 'Design decisions', link: '/design-decisions/' },
            { label: 'Data sources', link: '/data-sources/' },
            { label: 'Demo mode', link: '/demo/' },
            { label: 'Offline test mode', link: '/test-mode/' },
            { label: 'Changelog', link: '/changelog/' },
          ],
        },
      ],
      editLink: {
        baseUrl: 'https://github.com/smithadifd/hoard/edit/main/docs/',
      },
      lastUpdated: true,
      // Renders ```mermaid code blocks client-side (see src/components/Head.astro
      // + src/scripts/mermaid-render.ts). Starlight has no native Mermaid
      // renderer (issue #123); this overrides the default Head component to
      // add a script that runs `mermaid.run()` after the page loads.
      components: {
        Head: './src/components/Head.astro',
      },
    }),
  ],
});
