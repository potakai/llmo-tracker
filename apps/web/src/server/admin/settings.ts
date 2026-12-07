import 'server-only'
import {
  type LiveKind,
  organizationSetting,
  organizationSettingChange,
  organization as organizationTable,
} from '@llmo/db'
import { eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { isDemoOrganization } from '../demo'
import { errors } from '../errors'

/** 管理者が変えられる組織の設定（organization_setting の列） */
export type OrganizationSettingValues = {
  llmLive: boolean
  serpLive: boolean
  siteLive: boolean
  monthlyBudgetUsd: number | null
}

export type OrganizationSettingPatch = Partial<OrganizationSettingValues>

/** 行がない組織の設定：すべてオフ・上限なし */
export const DEFAULT_ORGANIZATION_SETTING: OrganizationSettingValues = {
  llmLive: false,
  serpLive: false,
  siteLive: false,
  monthlyBudgetUsd: null,
}

/** 本物の切り替えの列と、種類（LiveKind）の対応 */
export const LIVE_SETTING_FIELDS: Record<LiveKind, 'llmLive' | 'serpLive' | 'siteLive'> = {
  llm: 'llmLive',
  serp: 'serpLive',
  site: 'siteLive',
}

const FIELDS = ['llmLive', 'serpLive', 'siteLive', 'monthlyBudgetUsd'] as const

export type SettingActor = { userId: string; email: string }

/**
 * 組織の設定を変え、変えた項目ごとに履歴を残す（同じトランザクション）。値が変わらない項目は履歴に残さない。
 * - 組織がなければ 404
 * - デモ組織は本物にできない（閲覧専用で、だれでもログインできるため）。設定そのものを変えさせない
 */
export async function updateOrganizationSetting(
  actor: SettingActor,
  organizationId: string,
  patch: OrganizationSettingPatch,
): Promise<OrganizationSettingValues> {
  const [org] = await db
    .select({ id: organizationTable.id })
    .from(organizationTable)
    .where(eq(organizationTable.id, organizationId))
    .limit(1)
  if (!org) throw errors.notFound('組織')
  if (await isDemoOrganization(organizationId)) throw errors.demoCannotBeLive()

  return db.transaction(async (tx) => {
    // 同時に変えられても履歴の「前の値」がずれないよう、行を確保してからロックして読む
    await tx.insert(organizationSetting).values({ organizationId }).onConflictDoNothing()
    const [current] = await tx
      .select()
      .from(organizationSetting)
      .where(eq(organizationSetting.organizationId, organizationId))
      .for('update')
    const before: OrganizationSettingValues = current
      ? {
          llmLive: current.llmLive,
          serpLive: current.serpLive,
          siteLive: current.siteLive,
          monthlyBudgetUsd: current.monthlyBudgetUsd,
        }
      : DEFAULT_ORGANIZATION_SETTING
    const after: OrganizationSettingValues = { ...before, ...definedOnly(patch) }
    const changed = FIELDS.filter((field) => before[field] !== after[field])
    if (changed.length === 0) return before

    await tx
      .update(organizationSetting)
      .set(after)
      .where(eq(organizationSetting.organizationId, organizationId))
    await tx.insert(organizationSettingChange).values(
      changed.map((field) => ({
        organizationId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        field,
        before: before[field],
        after: after[field],
      })),
    )
    return after
  })
}

/** undefined の項目を落とす（送られてこなかった項目は変えない） */
function definedOnly(patch: OrganizationSettingPatch): OrganizationSettingPatch {
  return Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as OrganizationSettingPatch
}
