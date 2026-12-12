import { takeBlockedConnections } from '@llmo/testing'
import { expect, it } from 'vitest'

// 実在しないドメイン。止まらなくても本物の API には届かない
const BLOCKED_URL = 'https://blocked.example.invalid/v1/responses'

it('このパッケージのテストでも、外へ fetch すると止まる', async () => {
  await expect(fetch(BLOCKED_URL)).rejects.toThrow(BLOCKED_URL)

  expect(takeBlockedConnections().map((blocked) => blocked.target)).toEqual([BLOCKED_URL])
})
