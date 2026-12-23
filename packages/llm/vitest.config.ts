import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // 外へのネットワーク接続を止める（本物の API に届かないように）
    setupFiles: ['@llmo/testing/setup'],
  },
})
