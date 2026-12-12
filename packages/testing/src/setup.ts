import { afterAll, afterEach } from 'vitest'
import {
  describeBlocked,
  guardConfigFromEnv,
  installNetworkGuard,
  takeBlockedConnections,
} from './network-guard'

/**
 * Vitest の setupFiles に入れる。外へのネットワーク接続を止め、止めた接続があればテストを落とす。
 * コードがエラーを握りつぶしても（失敗した run として記録するなど）、ここで落ちる
 */
installNetworkGuard(guardConfigFromEnv(process.env))

function failIfBlocked(): void {
  const blocked = takeBlockedConnections()
  if (blocked.length > 0) throw new Error(describeBlocked(blocked))
}

afterEach(failIfBlocked)
afterAll(failIfBlocked)
