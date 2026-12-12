import { it } from 'vitest'

it('外に出ようとしたエラーを握りつぶすテスト', async () => {
  await fetch('https://blocked.example.invalid/leak').catch(() => undefined)
})
