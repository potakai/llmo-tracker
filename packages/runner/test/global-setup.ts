import { runMigrations } from '@llmo/db/migrate'
import { guardConfigFromEnv, installNetworkGuard } from '@llmo/testing'

export default async function setup() {
  // globalSetup はテストのワーカーの外で動くので、setupFiles とは別に止める
  installNetworkGuard(guardConfigFromEnv(process.env))
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error('TEST_DATABASE_URL が設定されていません（ルートの .env を確認）')
  await runMigrations(url, { reset: true })
}
