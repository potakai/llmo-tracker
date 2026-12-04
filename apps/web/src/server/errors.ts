import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

/** API が返すエラーの形。フロントはこの code で分岐する */
export type ApiError = {
  error: {
    code: string
    message: string
    issues?: unknown
  }
}

export class AppError extends HTTPException {
  constructor(
    status: ContentfulStatusCode,
    readonly code: string,
    message: string,
  ) {
    super(status, { message })
  }
}

export const errors = {
  unauthorized: () => new AppError(401, 'UNAUTHORIZED', 'ログインが必要です'),
  noActiveOrganization: () =>
    new AppError(400, 'NO_ACTIVE_ORGANIZATION', '操作する組織が選ばれていません'),
  forbidden: () => new AppError(403, 'FORBIDDEN', 'この組織のメンバーではありません'),
  // 他の組織のデータは「存在しない」と同じ扱いにする（存在するかどうかを漏らさない）
  notFound: (what: string) => new AppError(404, 'NOT_FOUND', `${what}が見つかりません`),
  runAlreadyActive: () =>
    new AppError(
      409,
      'RUN_ALREADY_ACTIVE',
      'このブランドはすでに実行中です。終わるまで待ってください',
    ),
  dispatchFailed: () =>
    new AppError(
      503,
      'DISPATCH_FAILED',
      '計測を始められませんでした。少し待ってからもう一度試してください',
    ),
  noPrompts: () => new AppError(400, 'NO_PROMPTS', '有効な質問が1つもありません'),
  demoReadOnly: () =>
    new AppError(403, 'DEMO_READ_ONLY', 'デモアカウントは閲覧専用です。計測や編集はできません'),
  promptLimit: (max: number) =>
    new AppError(
      400,
      'PROMPT_LIMIT',
      `有効な質問は${max}個までです。使わない質問をアーカイブしてください`,
    ),
  noDomain: () =>
    new AppError(
      400,
      'NO_DOMAIN',
      'サイトのドメインが登録されていません。ブランド情報でドメインを登録してください',
    ),
  siteAuditDailyLimit: () =>
    new AppError(
      429,
      'SITE_AUDIT_DAILY_LIMIT',
      '今すぐ診断は 1 日 1 回までです。明日またお試しください',
    ),
  siteAuditActive: () =>
    new AppError(
      409,
      'SITE_AUDIT_ACTIVE',
      'サイト診断はすでに動いています。終わるまで待ってください',
    ),
  demoCannotBeLive: () =>
    new AppError(
      400,
      'DEMO_CANNOT_BE_LIVE',
      'デモ組織は本物の AI・DataForSEO にできません。設定も変えられません',
    ),
  budgetExceeded: () => new AppError(409, 'BUDGET_EXCEEDED', '今月の費用の上限に達しています'),
  costUnknown: () =>
    new AppError(
      409,
      'COST_UNKNOWN',
      '料金表にないモデルのため、今月の費用の上限を確かめられません。運営者に問い合わせてください',
    ),
  duplicate: (what: string) => new AppError(409, 'DUPLICATE', `同じ${what}がすでにあります`),
}

export function handleError(err: Error, c: Context) {
  if (err instanceof AppError) {
    return c.json<ApiError>({ error: { code: err.code, message: err.message } }, err.status)
  }
  if (err instanceof HTTPException) {
    return c.json<ApiError>({ error: { code: 'HTTP_ERROR', message: err.message } }, err.status)
  }
  console.error(err)
  return c.json<ApiError>(
    { error: { code: 'INTERNAL_ERROR', message: 'サーバーでエラーが発生しました' } },
    500,
  )
}
