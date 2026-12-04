import type { Db } from '@llmo/db'
import { SiteFetchError, type SiteFetchErrorReason, type SiteFetcher } from '@llmo/site'
import { recordExternalApiCall } from '../external-api-calls'

/** リクエストを送らずにやめた理由（robots.txt で止められた・登録したドメインの外など）。サイトを呼んでいないので記録しない */
const NOT_SENT: ReadonlySet<SiteFetchErrorReason> = new Set([
  'invalid_url',
  'outside_site',
  'blocked_address',
  'robots_disallowed',
])

/**
 * 応答の HTTP のステータスで、サイトの取得の失敗として数えるもの：サーバーのエラー（5xx）、認証が要る・アクセスの拒否（401・403）、
 * 回数の制限（429）。404 などは、ページがないだけなので成功として数える（robots.txt・llms.txt がないのはふつう）
 */
function isFailureStatus(status: number): boolean {
  return status >= 500 || status === 401 || status === 403 || status === 429
}

/**
 * 本物のサイトを読むたびに、結果を外部 API の呼び出しとして記録する（API の種類は site）。
 * robots.txt もページも記録する。フェイクの読み手はそのまま返す
 */
export function recordingSiteFetcher(
  db: Db,
  organizationId: string,
  fetcher: SiteFetcher,
): SiteFetcher {
  if (fetcher.mode !== 'live') return fetcher
  const record = (call: {
    succeeded: boolean
    httpStatus?: number
    errorCode?: string
    error?: string
  }) => recordExternalApiCall(db, { api: 'site', organizationId, ...call })
  return {
    mode: fetcher.mode,
    async fetch(url, options) {
      try {
        const res = await fetcher.fetch(url, options)
        const failed = isFailureStatus(res.status)
        await record({
          succeeded: !failed,
          httpStatus: res.status,
          error: failed ? `HTTP ${res.status}: ${res.url}` : undefined,
        })
        return res
      } catch (error) {
        if (error instanceof SiteFetchError && NOT_SENT.has(error.reason)) throw error
        await record({
          succeeded: false,
          errorCode: error instanceof SiteFetchError ? error.reason : undefined,
          error: `${error instanceof Error ? error.message : String(error)}: ${url}`,
        })
        throw error
      }
    },
  }
}
