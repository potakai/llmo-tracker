import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// network-guard.test.ts が別のプロセスで流す。ふだんの pnpm test では読まない
export default defineConfig({
  test: {
    root: fileURLToPath(new URL('.', import.meta.url)),
    include: ['*.leak.ts'],
    setupFiles: [fileURLToPath(new URL('../../src/setup.ts', import.meta.url))],
  },
})
