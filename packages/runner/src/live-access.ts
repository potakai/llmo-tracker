import { type Db, type LiveKind, organization, organizationSetting } from '@llmo/db'
import type { LiveGrants } from '@llmo/llm'
import { and, eq, isNotNull, like, or } from 'drizzle-orm'
import { isDemoMetadata } from './scheduled-brands'

/** 種類ごとの、本物を使う許可（管理者の画面で本物にしてある組織と、本物にしないデモ組織） */
export type LiveGrantsByKind = Record<LiveKind, LiveGrants>

const NOBODY: ReadonlySet<string> = new Set()

export const EMPTY_LIVE_GRANTS: LiveGrantsByKind = {
  llm: { allowed: NOBODY },
  serp: { allowed: NOBODY },
  site: { allowed: NOBODY },
}

/**
 * 本物を使う許可を、種類ごとに読む：
 * - allowed：管理者の画面で本物にしてある組織（organization_setting）
 * - denied：デモ組織（organization.metadata が {"demo":true}）。3 種類とも、allowed・LIVE_ORGANIZATION_IDS より優先して本物にしない
 * organizationId を渡すと、その組織の行だけを読む（画面の 1 リクエストで使う）。
 *
 * ポリシー（createLlmPolicy など）は DB を読まないので、使う側がこれをステップ・リクエストの最初に 1 回呼んで渡す。
 * 頼む・読む直前に許可を確かめる処理（DataForSEO の task_post・task_get、サイト診断のページの取得）も、
 * そのステップの最初に読んだ値で判定する
 */
export async function loadLiveGrants(db: Db, organizationId?: string): Promise<LiveGrantsByKind> {
  const [rows, demo] = await Promise.all([
    db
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
      ),
    loadDemoOrganizationIds(db, organizationId),
  ])
  const grantsOf = (kind: LiveKind): LiveGrants => ({
    allowed: new Set(rows.filter((row) => row[kind]).map((row) => row.organizationId)),
    denied: demo,
  })
  return { llm: grantsOf('llm'), serp: grantsOf('serp'), site: grantsOf('site') }
}

/** デモ組織の ID。metadata に demo を含む組織だけを読み、JSON として確かめる */
async function loadDemoOrganizationIds(db: Db, organizationId?: string): Promise<Set<string>> {
  const rows = await db
    .select({ id: organization.id, metadata: organization.metadata })
    .from(organization)
    .where(
      and(
        organizationId ? eq(organization.id, organizationId) : undefined,
        isNotNull(organization.metadata),
        like(organization.metadata, '%demo%'),
      ),
    )
  return new Set(rows.filter((row) => isDemoMetadata(row.metadata)).map((row) => row.id))
}
