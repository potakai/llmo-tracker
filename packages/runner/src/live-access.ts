import { type Db, type LiveKind, organizationSetting } from '@llmo/db'
import { eq, or } from 'drizzle-orm'

/** 種類ごとの、管理者の画面で本物にしてある組織の ID */
export type LiveGrantsByKind = Record<LiveKind, ReadonlySet<string>>

export const EMPTY_LIVE_GRANTS: LiveGrantsByKind = {
  llm: new Set(),
  serp: new Set(),
  site: new Set(),
}

/**
 * 管理者の画面で本物にしてある組織を、種類ごとに読む（organization_setting）。
 * organizationId を渡すと、その組織の行だけを読む（画面の 1 リクエストで使う）。
 *
 * ポリシー（createLlmPolicy など）は DB を読まないので、使う側がこれをステップ・リクエストの最初に 1 回呼んで渡す。
 * 頼む・読む直前に許可を確かめる処理（DataForSEO の task_post・task_get、サイト診断のページの取得）も、
 * そのステップの最初に読んだ値で判定する
 */
export async function loadLiveGrants(db: Db, organizationId?: string): Promise<LiveGrantsByKind> {
  const rows = await db
    .select({
      organizationId: organizationSetting.organizationId,
      llm: organizationSetting.llmLive,
      serp: organizationSetting.serpLive,
      site: organizationSetting.siteLive,
    })
    .from(organizationSetting)
    .where(
      organizationId
        ? eq(organizationSetting.organizationId, organizationId)
        : or(
            eq(organizationSetting.llmLive, true),
            eq(organizationSetting.serpLive, true),
            eq(organizationSetting.siteLive, true),
          ),
    )
  const grantsOf = (kind: LiveKind) =>
    new Set(rows.filter((row) => row[kind]).map((row) => row.organizationId))
  return { llm: grantsOf('llm'), serp: grantsOf('serp'), site: grantsOf('site') }
}
