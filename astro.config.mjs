import { defineConfig } from 'astro/config';

// Static pages. The one server function, api/report.ts, is deployed by Vercel separately.
export default defineConfig({
  output: 'static',
  devToolbar: { enabled: false },
  build: { inlineStylesheets: 'never' },
  vite: {
    build: { assetsInlineLimit: 0 },
  },
});
