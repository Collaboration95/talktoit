import { defineConfig } from 'vite'
// Extend Vite's UserConfig with the test block without loading Vitest in production builds.
import type {} from 'vitest/config'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'
import { env } from 'node:process'

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': resolve(__dirname, './src') } },
  // Vitest runs in memory. A literal host keeps Vite from resolving localhost.
  ...(env['VITEST'] === 'true' ? { server: { host: '127.0.0.1' } } : {}),
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      thresholds: { statements: 80, lines: 80, functions: 80, branches: 70 },
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['tests/**', 'src/main.tsx', '**/*.d.ts'],
    },
  },
})
