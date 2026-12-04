import { type Db, type ExternalApi, externalApiCall } from '@llmo/db'
import { lt } from 'drizzle-orm'

/** 外部 API の呼び出しの記録を残す日数。管理者の画面は直近 24 時間しか見ないが、調べるときのために少し長めに残す */
export const EXTERNAL_API_CALL_RETENTION_DAYS = 30

const MAX_ERROR_LENGTH = 1000

export type ExternalApiCallResult = {
  api: ExternalApi
  organizationId: string
  succeeded: boolean
  httpStatus?: number | null
  errorCode?: string | null
  error?: string | null
}

/**
 * 本物の外部 API を 1 回呼んだ結果を記録する（管理者の画面の、エラーの数・割合・最後のエラーに使う）。
 * 記録に失敗しても、計測は止めない（ログに残すだけ）
 */
export async function recordExternalApiCall(db: Db, call: ExternalApiCallResult): Promise<void> {
  try {
    await db.insert(externalApiCall).values({
      api: call.api,
      organizationId: call.organizationId,
      succeeded: call.succeeded,
      httpStatus: call.httpStatus ?? null,
      errorCode: call.errorCode ?? null,
      error: call.error?.slice(0, MAX_ERROR_LENGTH) ?? null,
    })
  } catch (error) {
    console.error('[api-call] 外部 API の呼び出しを記録できませんでした', call.api, error)
  }
}

/** 残す日数（EXTERNAL_API_CALL_RETENTION_DAYS）より古い記録を消す（定期の処理）。消した数を返す */
export async function pruneExternalApiCalls(db: Db, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - EXTERNAL_API_CALL_RETENTION_DAYS * 86_400_000)
  const deleted = await db
    .delete(externalApiCall)
    .where(lt(externalApiCall.calledAt, cutoff))
    .returning({ id: externalApiCall.id })
  return deleted.length
}
