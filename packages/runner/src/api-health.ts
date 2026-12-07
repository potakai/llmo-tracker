import { type Db, EXTERNAL_APIS, type ExternalApi, externalApiCall } from '@llmo/db'
import { and, desc, eq, gte, inArray, lte, or, type SQL, sql } from 'drizzle-orm'

/** permanent = 待っても直らない（残高切れ・認証の失敗など。人が直すまで続く）、transient = 一時的（待てば直りうる） */
export type ApiErrorKind = 'permanent' | 'transient'

/** HTTP のステータスで、待っても直らないもの（認証の失敗・支払いが必要・アクセスの拒否） */
const PERMANENT_HTTP_STATUSES = [401, 402, 403] as const

/**
 * 待っても直らないエラーの判定の一覧（呼び出しの記録の HTTP のステータスと API のエラーコードに当てる）。判定はここだけで決める。
 * - OpenAI：エラーの本文の error.code（insufficient_quota など）
 * - Gemini：エラーの本文の error.status（PERMISSION_DENIED など）
 * - サイト診断：サイトが返した HTTP のステータス（401・403）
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
  // サイト診断：サイトがこのツールを拒否している（認証が要る・アクセスの拒否）。待っても直らない
  site: { httpStatuses: [401, 403], errorCodes: [] },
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
  /** 期間中に本物の API を呼んだ数（AI は回答と抽出のリクエスト、DataForSEO は頼んだ・取りに行った数、サイト診断は読んだ数） */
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

/** その API の、待っても直らない失敗の条件（SQL）。PERMANENT_API_ERRORS から作る（判定の一覧は 1 か所） */
function isPermanentFailure(api: ExternalApi): SQL {
  const { httpStatuses, errorCodes } = PERMANENT_API_ERRORS[api]
  const conditions = [
    httpStatuses.length > 0 ? inArray(externalApiCall.httpStatus, [...httpStatuses]) : undefined,
    errorCodes.length > 0 ? inArray(externalApiCall.errorCode, [...errorCodes]) : undefined,
  ].filter((c) => c !== undefined)
  if (conditions.length === 0) return sql`false`
  return and(eq(externalApiCall.api, api), or(...conditions)) as SQL
}

/**
 * 外部の API ごとの、直近 24 時間の状態：呼んだ数・エラーの数と割合・待っても直らないエラーの数・最後のエラー。
 * 本物の API を呼ぶたびに足していく記録（external_api_call）から出す。回答・検索の行はリトライで上書きされるが、
 * この記録は書き換えないので、失敗が消えない。数も最後のエラーも API ごとに DB で集計する
 * （ほかの API の失敗がたくさんあっても、件数の上限で切られない）。アプリ全体（組織で絞らない）
 */
export async function getApiHealth(db: Db, now: Date = new Date()): Promise<ApiHealth[]> {
  const since = new Date(now.getTime() - API_HEALTH_WINDOW_HOURS * 3_600_000)
  const inWindow = and(gte(externalApiCall.calledAt, since), lte(externalApiCall.calledAt, now))
  const isFailure = eq(externalApiCall.succeeded, false)
  const permanent = or(...EXTERNAL_APIS.map(isPermanentFailure)) as SQL
  const [counts, latestFailures] = await Promise.all([
    db
      .select({
        api: externalApiCall.api,
        total: sql<number>`count(*)::int`,
        errors: sql<number>`count(*) filter (where ${isFailure})::int`,
        permanentErrors: sql<number>`count(*) filter (where ${isFailure} and ${permanent})::int`,
      })
      .from(externalApiCall)
      .where(inWindow)
      .groupBy(externalApiCall.api),
    // API ごとの最後の失敗（distinct on で 1 件ずつ）
    db
      .selectDistinctOn([externalApiCall.api], {
        api: externalApiCall.api,
        at: externalApiCall.calledAt,
        message: externalApiCall.error,
        httpStatus: externalApiCall.httpStatus,
        errorCode: externalApiCall.errorCode,
      })
      .from(externalApiCall)
      .where(and(inWindow, isFailure))
      .orderBy(externalApiCall.api, desc(externalApiCall.calledAt)),
  ])

  return EXTERNAL_APIS.map((api) => {
    const count = counts.find((c) => c.api === api)
    const total = count?.total ?? 0
    const errors = count?.errors ?? 0
    const latest = latestFailures.find((f) => f.api === api)
    return {
      api,
      total,
      errors,
      errorRate: total === 0 ? null : errors / total,
      permanentErrors: count?.permanentErrors ?? 0,
      lastError: latest
        ? { at: latest.at, message: latest.message ?? '', kind: classifyApiError(api, latest) }
        : null,
    }
  })
}
