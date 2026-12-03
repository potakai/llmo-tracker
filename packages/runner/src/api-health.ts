import { type Db, response, serpResult } from '@llmo/db'
import { DEMO_MODEL_PREFIX, FAKE_MODEL_PREFIX } from '@llmo/llm'
import { and, desc, eq, gte, isNotNull, like, notLike, or, type SQL, sql } from 'drizzle-orm'
import { SERP_API_ERROR_PREFIXES } from './serp-tasks'

/** 状態を見る外部の API。増やすとき（GA4・Search Console など）は、ここと判定の一覧・集計を足す */
export const EXTERNAL_APIS = ['openai', 'gemini', 'dataforseo'] as const
export type ExternalApi = (typeof EXTERNAL_APIS)[number]

/** permanent = 待っても直らない（残高切れ・認証の失敗など。人が直すまで続く）、transient = 一時的（待てば直りうる） */
export type ApiErrorKind = 'permanent' | 'transient'

/** HTTP のステータスで、待っても直らないもの（認証の失敗・支払いが必要・アクセスの拒否） */
const PERMANENT_HTTP_STATUS = /\bHTTP (401|402|403)\b/

/**
 * 待っても直らないエラーの判定の一覧（保存したエラーの文言に当てる）。判定はここだけで決める。
 * - OpenAI・Gemini：保存する文言の頭に「HTTP <ステータス> <コード>:」を付けている（packages/llm の describeProviderError）
 * - DataForSEO：保存する文言の後ろに「（コード <status_code>）」を付けている（serp-tasks の errorMessage）。
 *   コードは https://docs.dataforseo.com/v3/appendix/errors/ の、認証・残高・アカウントの停止・アクセスの拒否
 *   （40100 認証、40104 アカウントの確認、40200 支払い、40201 停止、40203 費用の上限、40204 契約、
 *   40207 IP の許可、40208 地域、40210 残高不足）。レート制限（40202・40209 など）は一時的として扱う
 */
export const PERMANENT_API_ERRORS: Record<ExternalApi, readonly RegExp[]> = {
  openai: [
    PERMANENT_HTTP_STATUS,
    /\binsufficient_quota\b/,
    /\binvalid_api_key\b/,
    /\baccount_deactivated\b/,
  ],
  gemini: [
    PERMANENT_HTTP_STATUS,
    /\bPERMISSION_DENIED\b/,
    /\bUNAUTHENTICATED\b/,
    /\bAPI_KEY_INVALID\b/,
  ],
  dataforseo: [
    PERMANENT_HTTP_STATUS,
    /コード (40100|40104|40200|40201|40203|40204|40207|40208|40210)\b/,
  ],
}

/** 保存したエラーの文言から、待っても直らないエラーか一時的なエラーかを決める */
export function classifyApiError(api: ExternalApi, message: string): ApiErrorKind {
  return PERMANENT_API_ERRORS[api].some((pattern) => pattern.test(message))
    ? 'permanent'
    : 'transient'
}

export type ApiHealth = {
  api: ExternalApi
  /** 期間中に本物の API を呼んだ数（AI は回答の数、DataForSEO は頼んだ・取りに行った検索の数） */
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

/** エラーの文言を何件まで読んで、待っても直らないエラーを数えるか（多すぎるときは新しいものから） */
const MAX_ERROR_ROWS = 500

/**
 * 外部の API ごとの、直近 24 時間の状態：呼んだ数・エラーの数と割合・待っても直らないエラーの数・最後のエラー。
 * 本物の API の呼び出しだけを数える（フェイク・デモの回答、フェイクの検索は除く）。アプリ全体（組織で絞らない）
 */
export async function getApiHealth(db: Db, now: Date = new Date()): Promise<ApiHealth[]> {
  const since = new Date(now.getTime() - API_HEALTH_WINDOW_HOURS * 3_600_000)
  return Promise.all([
    llmHealth(db, 'openai', since),
    llmHealth(db, 'gemini', since),
    dataForSeoHealth(db, since),
  ])
}

async function llmHealth(db: Db, api: 'openai' | 'gemini', since: Date): Promise<ApiHealth> {
  const where = and(
    eq(response.provider, api),
    gte(response.createdAt, since),
    notLike(response.model, `${FAKE_MODEL_PREFIX}%`),
    notLike(response.model, `${DEMO_MODEL_PREFIX}%`),
  )
  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      errors: sql<number>`count(*) filter (where ${response.status} = 'failed')::int`,
    })
    .from(response)
    .where(where)
  const failures = await db
    .select({ at: response.createdAt, message: response.error })
    .from(response)
    .where(and(where, eq(response.status, 'failed')))
    .orderBy(desc(response.createdAt))
    .limit(MAX_ERROR_ROWS)
  return toHealth(api, counts, failures)
}

/**
 * DataForSEO：本物の行のうち、期間中に更新されたもの。エラーは、呼び出しが失敗して終わった行
 * （error が SERP_API_ERROR_PREFIXES で始まる）と、取りに行って障害で失敗したままの行（last_fetch_error）。
 * 許可がない・上限に達した・期限切れなど、API を呼ばずに終わらせた行は数えない
 */
async function dataForSeoHealth(db: Db, since: Date): Promise<ApiHealth> {
  const isApiFailure = or(
    ...SERP_API_ERROR_PREFIXES.map((prefix) =>
      and(eq(serpResult.status, 'failed'), like(serpResult.error, `${prefix}%`)),
    ),
  ) as SQL
  const hasFetchError = and(eq(serpResult.status, 'pending'), isNotNull(serpResult.lastFetchError))
  const isError = or(isApiFailure, hasFetchError) as SQL
  // API を呼んだ行：頼めた（task ID がある）、または呼び出しが失敗した
  const isCalled = or(isNotNull(serpResult.taskId), isApiFailure) as SQL
  const where = and(eq(serpResult.mode, 'live'), gte(serpResult.updatedAt, since))

  const [counts] = await db
    .select({
      total: sql<number>`count(*) filter (where ${isCalled})::int`,
      errors: sql<number>`count(*) filter (where ${isError})::int`,
    })
    .from(serpResult)
    .where(where)
  const failures = await db
    .select({
      at: sql<Date>`coalesce(${serpResult.lastFetchErrorAt}, ${serpResult.updatedAt})`.mapWith(
        (value: string | Date) => new Date(value),
      ),
      message: sql<string>`coalesce(${serpResult.error}, ${serpResult.lastFetchError})`,
    })
    .from(serpResult)
    .where(and(where, isError))
    .orderBy(desc(serpResult.updatedAt))
    .limit(MAX_ERROR_ROWS)
  return toHealth('dataforseo', counts, failures)
}

function toHealth(
  api: ExternalApi,
  counts: { total: number; errors: number } | undefined,
  failures: readonly { at: Date; message: string | null }[],
): ApiHealth {
  const total = counts?.total ?? 0
  const errors = counts?.errors ?? 0
  const kinds = failures.map((f) => classifyApiError(api, f.message ?? ''))
  const latest = failures[0]
  return {
    api,
    total,
    errors,
    errorRate: total === 0 ? null : errors / total,
    permanentErrors: kinds.filter((kind) => kind === 'permanent').length,
    lastError: latest
      ? { at: latest.at, message: latest.message ?? '', kind: kinds[0] ?? 'transient' }
      : null,
  }
}
