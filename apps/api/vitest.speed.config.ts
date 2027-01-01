import { defineConfig } from 'vitest/config'
import config from './vitest.config.js'

// These tests measure time, so nothing else may run next to them, not even another of these files.
export default defineConfig({
  ...config,
  test: { ...config.test, include: ['test/**/*.speed.ts'], fileParallelism: false },
})
