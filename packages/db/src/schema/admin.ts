/**
 * 運営者（管理者）が組織ごとに決める設定と、その変更の履歴。
 * 管理者は環境変数 ADMIN_USER_IDS で決める（組織やユーザーの metadata はユーザーが書き換えられるため使わない）。
 */
import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import { uuidv7 } from 'uuidv7'
import { organization, user } from './auth'

/**
 * 本物を使うかを決められる外部のもの。llm = ChatGPT／Gemini、serp = DataForSEO、site = サイト診断で本物のサイトを読む。
 * 増やすとき（GA4・Search Console など）は、ここと organization_setting の列を足す
 */
export const LIVE_KINDS = ['llm', 'serp', 'site'] as const
export type LiveKind = (typeof LIVE_KINDS)[number]

// ---------------------------------------------------------------------------
// organization_setting: 組織ごとの設定（行がなければ、すべてオフ・上限なし）
// ---------------------------------------------------------------------------

export const organizationSetting = pgTable(
  'organization_setting',
  {
    organizationId: uuid()
      .primaryKey()
      .references(() => organization.id, { onDelete: 'cascade' }),
    /** 本物の AI（ChatGPT／Gemini）を使う。全体のスイッチ LLM_MODE=live のときだけ効く */
    llmLive: boolean().notNull().default(false),
    /** 本物の DataForSEO を使う。全体のスイッチ SERP_MODE=live のときだけ効く */
    serpLive: boolean().notNull().default(false),
    /** サイト診断で本物のサイトを読む。全体のスイッチ SITE_MODE=live のときだけ効く */
    siteLive: boolean().notNull().default(false),
    /** 月の費用の上限（USD。月の区切りは日本時間）。null なら上限なし */
    monthlyBudgetUsd: numeric({ precision: 10, scale: 2, mode: 'number' }),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check(
      'organization_setting_budget_non_negative',
      sql`${t.monthlyBudgetUsd} is null or ${t.monthlyBudgetUsd} >= 0`,
    ),
  ],
)

// ---------------------------------------------------------------------------
// organization_setting_change: 設定の変更の履歴（だれが・いつ・何を変えたか）
// ---------------------------------------------------------------------------

export const organizationSettingChange = pgTable(
  'organization_setting_change',
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    organizationId: uuid()
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    /** 変えた管理者。ユーザーが消えても履歴は残す（メールアドレスを別に持つ） */
    actorUserId: uuid().references(() => user.id, { onDelete: 'set null' }),
    actorEmail: text().notNull(),
    /** 変えた項目（organization_setting の列の名前。llmLive・monthlyBudgetUsd など） */
    field: text().notNull(),
    before: jsonb(),
    after: jsonb(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('organization_setting_change_organization_id_created_at_idx').on(
      t.organizationId,
      t.createdAt,
    ),
    index('organization_setting_change_created_at_idx').on(t.createdAt),
  ],
)

// ---------------------------------------------------------------------------
// external_api_call: 外部 API を呼んだ結果の記録（管理者の画面の、直近 24 時間のエラーの集計に使う）
// ---------------------------------------------------------------------------

/**
 * 状態を見る外部 API。site = サイト診断で本物のサイトを読む（robots.txt・ページの取得）。
 * 増やすとき（GA4・Search Console など）は、ここと packages/runner の api-health.ts を足す
 */
export const EXTERNAL_APIS = ['openai', 'gemini', 'dataforseo', 'site'] as const
export type ExternalApi = (typeof EXTERNAL_APIS)[number]
export const externalApiEnum = pgEnum('external_api', EXTERNAL_APIS)

/**
 * 本物の外部 API を 1 回呼ぶたびに 1 行足す（書き換えない）。回答・検索の行はリトライで上書きされるので、
 * 失敗の記録が消えないよう、ここに別に残す。古い行は定期の処理で消す（packages/runner の pruneExternalApiCalls）
 */
export const externalApiCall = pgTable(
  'external_api_call',
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    api: externalApiEnum().notNull(),
    /** 呼び出しの費用を使った組織 */
    organizationId: uuid()
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    calledAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    succeeded: boolean().notNull(),
    /** 失敗したときの HTTP のステータス（取れなければ null） */
    httpStatus: smallint(),
    /** 失敗したときの API のエラーコード（OpenAI の insufficient_quota、DataForSEO の 40210 など。取れなければ null） */
    errorCode: text(),
    /** 失敗したときの文言 */
    error: text(),
  },
  (t) => [
    index('external_api_call_called_at_idx').on(t.calledAt),
    index('external_api_call_api_called_at_idx').on(t.api, t.calledAt),
  ],
)

export type OrganizationSetting = typeof organizationSetting.$inferSelect
export type OrganizationSettingChange = typeof organizationSettingChange.$inferSelect
export type ExternalApiCall = typeof externalApiCall.$inferSelect
