import { type Db, EXTERNAL_APIS, type ExternalApi, externalApiCall } from '@llmo/db'
import { and, desc, eq, gte, lte, sql } from 'drizzle-orm'

/** permanent = 待っても直らない（残高切れ・認証の失敗など。人が直すまで続く）、transient = 一時的（待てば直りうる） */
export type ApiErrorKind = 'permanent' | 'transient'

/** HTTP のステータスで、待っても直らないもの（認証の失敗・支払いが必要・アクセスの拒否） */
const PERMANENT_HTTP_STATUSES = [401, 402, 403] as const

/**
 * 待っても直らないエラーの判定の一覧（呼び出しの記録の HTTP のステータスと API のエラーコードに当てる）。判定はここだけで決める。
 * - OpenAI：エラーの本文の error.code（insufficient_quota など）
 * - Gemini：エラーの本文の error.status（PERMISSION_DENIED など）
 * - DataForSEO：status_code。https://docs.dataforseo.com/v3/appendix/errors/ の、認証・残高・アカウントの停止・アクセスの拒否
 *   （40100 認証、40104 アカウントの確認、40200 支払い、40201 停止、40203 費用の上限、40204 契約、
 *   40207 IP の許可、40208 地域、40210 残高不足）。レート制限（40202・40209 など）は一時的として扱う
 */
export const PERMANENT_API_ERRORS: Record<
  ExternalApi,
  { httpStatuses: readonly number[]; errorCodes: readonly string[] }
> = {
  openai: {
    httpStatuses: PERMANENT_HTTP_STATUSES,
    errorCodes: ['insufficient_quota', 'invalid_api_key', 'account_deactivated'],
  },
  gemini: {
    httpStatuses: PERMANENT_HTTP_STATUSES,
    errorCodes: ['PERMISSION_DENIED', 'UNAUTHENTICATED', 'API_KEY_INVALID'],
  },
  dataforseo: {
    httpStatuses: PERMANENT_HTTP_STATUSES,
    errorCodes: ['40100', '40104', '40200', '40201', '40203', '40204', '40207', '40208', '40210'],
  },
}

/** 呼び出しの記録の HTTP のステータスとエラーコードから、待っても直らないエラーか一時的なエラーかを決める */
export function classifyApiError(
  api: ExternalApi,
  failure: { httpStatus: number | null; errorCode: string | null },
): ApiErrorKind {
  const permanent = PERMANENT_API_ERRORS[api]
  const isPermanent =
    (failure.httpStatus !== null && permanent.httpStatuses.includes(failure.httpStatus)) ||
    (failure.errorCode !== null && permanent.errorCodes.includes(failure.errorCode))
  return isPermanent ? 'permanent' : 'transient'
}

export type ApiHealth = {
  api: ExternalApi
  /** 期間中に本物の API を呼んだ数（AI は回答と抽出、DataForSEO は頼んだ・取りに行った数） */
  total: number
  errors: number
  /** errors / total。呼んでいなければ null */
  errorRate: number | null
  /** 期間中の、待っても直らないエラーの数 */
  permanentErrors: number
  lastError: { at: Date; message: string; kind: ApiErrorKind } | null
}

/** 集計の期間（直近 24 時間） */
export const API_HEALTH_WINDOW_HOURS = 24

/** 期間中の失敗を何件まで読んで、待っても直らないエラーを数えるか（多すぎるときは新しいものから） */
const MAX_FAILURE_ROWS = 5000

/**
 * 外部の API ごとの、直近 24 時間の状態：呼んだ数・エラーの数と割合・待っても直らないエラーの数・最後のエラー。
 * 本物の API を呼ぶたびに足していく記録（external_api_call）から出す。回答・検索の行はリトライで上書きされるが、
 * この記録は書き換えないので、失敗が消えない。アプリ全体（組織で絞らない）
 */
export async function getApiHealth(db: Db, now: Date = new Date()): Promise<ApiHealth[]> {
  const since = new Date(now.getTime() - API_HEALTH_WINDOW_HOURS * 3_600_000)
  const inWindow = and(gte(externalApiCall.calledAt, since), lte(externalApiCall.calledAt, now))
  const [counts, failures] = await Promise.all([
    db
      .select({
        api: externalApiCall.api,
        total: sql<number>`count(*)::int`,
        errors: sql<number>`count(*) filter (where not ${externalApiCall.succeeded})::int`,
      })
      .from(externalApiCall)
      .where(inWindow)
      .groupBy(externalApiCall.api),
    db
      .select({
        api: externalApiCall.api,
        at: externalApiCall.calledAt,
        message: externalApiCall.error,
        httpStatus: externalApiCall.httpStatus,
        errorCode: externalApiCall.errorCode,
      })
      .from(externalApiCall)
      .where(and(inWindow, eq(externalApiCall.succeeded, false)))
      .orderBy(desc(externalApiCall.calledAt))
      .limit(MAX_FAILURE_ROWS),
  ])

  return EXTERNAL_APIS.map((api) => {
    const count = counts.find((c) => c.api === api)
    const total = count?.total ?? 0
    const errors = count?.errors ?? 0
    const classified = failures
      .filter((f) => f.api === api)
      .map((f) => ({ ...f, kind: classifyApiError(api, f) }))
    const latest = classified[0]
    return {
      api,
      total,
      errors,
      errorRate: total === 0 ? null : errors / total,
      permanentErrors: classified.filter((f) => f.kind === 'permanent').length,
      lastError: latest
        ? { at: latest.at, message: latest.message ?? '', kind: latest.kind }
        : null,
    }
  })
}
