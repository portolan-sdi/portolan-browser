// The live smoke checks under tests/smoke, which read published files over the
// network. They are deliberately out of `vitest.config.js`: a unit run must not
// depend on a bucket being up. Run them with
//
//   corepack pnpm exec vitest run --config vitest.smoke.config.js
//
// happy-dom and not node, because utils/merged-config.js reads `window`.
import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  test: {
    environment: 'happy-dom',
    include: ['tests/smoke/**/*.smoke.js'],
    globals: true,
    testTimeout: 600000,
    hookTimeout: 600000,
  },
  define: {
    CONFIG_FROM_ENV: '{}',
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@stac-browser-external-config': path.resolve(__dirname, './config.js'),
    },
  },
})
