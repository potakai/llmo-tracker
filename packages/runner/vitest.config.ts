import { config } from 'dotenv'
import { defineConfig } from 'vitest/config'

config({ path: '../../.env', quiet: true })

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // 外へのネットワーク接続を止める（許可するのは localhost とテスト用 DB だけ）
    setupFiles: ['@llmo/testing/setup'],
    fileParallelism: false,
  },
})
