// @ts-check
import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';

/**
 * @astrojs/react adds Vite's React Refresh preamble only to pages that hydrate a React island.
 * The play pages have none: they load each game's React console and controller with a dynamic
 * import, which then fails in dev ("can't detect preamble", or "$RefreshSig$ is not defined").
 * This adds the same preamble to every page in dev. It's the preamble from @vitejs/plugin-react.
 * @type {import('astro').AstroIntegration}
 */
const reactRefreshPreambleEverywhere = {
  name: 'react-refresh-preamble-everywhere',
  hooks: {
    'astro:config:setup': ({ command, injectScript }) => {
      if (command !== 'dev') return;
      injectScript('page', [
        'import { injectIntoGlobalHook } from "/@react-refresh";',
        'injectIntoGlobalHook(window);',
        'window.$RefreshReg$ = () => {};',
        'window.$RefreshSig$ = () => (type) => type;',
      ].join('\n'));
    },
  },
};

// https://astro.build/config
export default defineConfig({
  site: 'https://flareconsole.tylermercer.net',
  session: false,
  output: 'server',
  adapter: cloudflare(),
  integrations: [react(), reactRefreshPreambleEverywhere],
  markdown: {
    processor: unified(),
  },
  vite: {
    ssr: {
      external: [
        'astro/container',
        'crypto',
        'fs',
        'path',
        'sharp',
        'esbuild',
      ].flatMap(id => [id, `node:${id}`]),
    },
  },
});