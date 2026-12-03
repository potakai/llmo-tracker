import 'server-only'
import {
  brand as brandTable,
  member,
  organizationSetting,
  organizationSettingChange,
  organization as organizationTable,
  prompt as promptTable,
  user,
} from '@llmo/db'
import { isLiveOrganizationAllowed, type LlmMode } from '@llmo/llm'
import {
  isDemoMetadata,
  type MonthlySpend,
  monthlySpendByOrganization,
  remainingDaysInTokyoMonth,
} from '@llmo/runner'
import { ESTIMATED_TASK_COST_USD } from '@llmo/serp'
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'
import { estimateDailyRunCostUsd } from '@/lib/daily-cost'
import { db } from '@/lib/db'
import { type LivePolicies, loadLivePolicies } from '@/lib/live-policies'
import { perAnswerCosts } from '../cost-estimate'
import { DEFAULT_ORGANIZATION_SETTING, type OrganizationSettingValues } from './settings'

/** 本物・サンプルの今の判定（全体のスイッチ・DB の許可・環境変数をすべて見た結果） */
export type EffectiveModes = { llm: LlmMode; serp: LlmMode; site: LlmMode }

export type AdminOrganization = {
  id: string
  name: string
  createdAt: Date
  isDemo: boolean
  memberEmails: string[]
  brandCount: number
  /** 有効な（アーカイブしていない）質問の数 */
  promptCount: number
  setting: OrganizationSettingValues
  /** LIVE_ORGANIZATION_IDS にもある（管理者の画面でオフにしても、環境変数から外すまで本物のまま） */
  isAllowedByEnv: boolean
  modes: EffectiveModes
  spend: MonthlySpend
  /** 上限に対する今月の費用の割合。上限がなければ null */
  budgetRatio: number | null
  /** 月末までの見込み（USD）。料金表にないモデルを使っていて目安が出せなければ null */
  projectedMonthUsd: number | null
}

/** ブランドの有効な（アーカイブしていない）質問（left join の条件） */
const activePromptOfBrand = and(
  eq(promptTable.brandId, brandTable.id),
  isNull(promptTable.archivedAt),
)

const ZERO_SPEND: MonthlySpend = { llmUsd: 0, serpUsd: 0, totalUsd: 0 }

/** 管理者の画面の組織の一覧（作った順） */
export async function listOrganizationsForAdmin(
  now: Date = new Date(),
): Promise<AdminOrganization[]> {
  const [orgs, emails, counts, settings, spend, policies, daily] = await Promise.all([
    db
      .select({
        id: organizationTable.id,
        name: organizationTable.name,
        createdAt: organizationTable.createdAt,
        metadata: organizationTable.metadata,
      })
      .from(organizationTable)
      .orderBy(asc(organizationTable.createdAt)),
    memberEmailsByOrganization(),
    brandAndPromptCounts(),
    db.select().from(organizationSetting),
    monthlySpendByOrganization(db, now),
    loadLivePolicies(),
    dailyCostInputs(),
  ])
  const settingOf = new Map(settings.map((s) => [s.organizationId, s]))
  const isAllowedByEnv = isLiveOrganizationAllowed(process.env)
  const remainingDays = remainingDaysInTokyoMonth(now)

  return orgs.map((org) => {
    const row = settingOf.get(org.id)
    const setting = row
      ? {
          llmLive: row.llmLive,
          serpLive: row.serpLive,
          siteLive: row.siteLive,
          monthlyBudgetUsd: row.monthlyBudgetUsd,
        }
      : DEFAULT_ORGANIZATION_SETTING
    const modes = modesOf(policies, org.id)
    const orgSpend = spend.get(org.id) ?? ZERO_SPEND
    const perDay = dailyCostUsd(daily.get(org.id) ?? [], modes)
    return {
      id: org.id,
      name: org.name,
      createdAt: org.createdAt,
      isDemo: isDemoMetadata(org.metadata),
      memberEmails: emails.get(org.id) ?? [],
      brandCount: counts.get(org.id)?.brands ?? 0,
      promptCount: counts.get(org.id)?.prompts ?? 0,
      setting,
      isAllowedByEnv: isAllowedByEnv(org.id),
      modes,
      spend: orgSpend,
      budgetRatio:
        setting.monthlyBudgetUsd === null || setting.monthlyBudgetUsd === 0
          ? null
          : orgSpend.totalUsd / setting.monthlyBudgetUsd,
      projectedMonthUsd: perDay === null ? null : orgSpend.totalUsd + perDay * remainingDays,
    }
  })
}

function modesOf(policies: LivePolicies, organizationId: string): EffectiveModes {
  return {
    llm: policies.llm.modeFor(organizationId),
    serp: policies.serp.modeFor(organizationId),
    site: policies.site.modeFor(organizationId),
  }
}

async function memberEmailsByOrganization(): Promise<Map<string, string[]>> {
  const rows = await db
    .select({ organizationId: member.organizationId, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .orderBy(asc(member.createdAt))
  const grouped = new Map<string, string[]>()
  for (const row of rows) {
    grouped.set(row.organizationId, [...(grouped.get(row.organizationId) ?? []), row.email])
  }
  return grouped
}

async function brandAndPromptCounts(): Promise<Map<string, { brands: number; prompts: number }>> {
  const rows = await db
    .select({
      organizationId: brandTable.organizationId,
      brands: sql<number>`count(distinct ${brandTable.id})::int`,
      prompts: sql<number>`count(${promptTable.id})::int`,
    })
    .from(brandTable)
    .leftJoin(promptTable, activePromptOfBrand)
    .groupBy(brandTable.organizationId)
  return new Map(rows.map((r) => [r.organizationId, { brands: r.brands, prompts: r.prompts }]))
}

/** 毎朝の計測の費用の目安に使う、自動計測がオンのブランドの設定と質問の数 */
type DailyCostInput = {
  samplesPerPrompt: number
  providers: ('openai' | 'gemini')[]
  promptCount: number
  keywordCount: number
}

async function dailyCostInputs(): Promise<Map<string, DailyCostInput[]>> {
  const rows = await db
    .select({
      organizationId: brandTable.organizationId,
      samplesPerPrompt: brandTable.samplesPerPrompt,
      providers: brandTable.providers,
      promptCount: sql<number>`count(${promptTable.id})::int`,
      keywordCount: sql<number>`count(${promptTable.id}) filter (where ${promptTable.kind} = 'keyword')::int`,
    })
    .from(brandTable)
    .leftJoin(promptTable, activePromptOfBrand)
    .where(eq(brandTable.scheduleEnabled, true))
    .groupBy(brandTable.id)
  const grouped = new Map<string, DailyCostInput[]>()
  for (const { organizationId, ...input } of rows) {
    grouped.set(organizationId, [...(grouped.get(organizationId) ?? []), input])
  }
  return grouped
}

/**
 * 1 日あたりの本物の費用の目安（USD）。ブランドの設定画面の「毎朝の費用の目安」と同じ計算
 * （検索の無料枠を使い切ったあとの額で、少なく見積もらない）＋ DataForSEO の 1 件の目安 × キーワードの数。
 * サンプル（fake）の種類は費用がかからないので 0。目安がわからない AI があれば null
 */
function dailyCostUsd(brands: readonly DailyCostInput[], modes: EffectiveModes): number | null {
  const costs = perAnswerCosts()
  let total = 0
  for (const b of brands) {
    if (modes.llm === 'live') {
      const run = estimateDailyRunCostUsd({ ...b, perAnswerUsd: costs.beyondFreeSearchesUsd })
      if (run === null) return null
      total += run
    }
    if (modes.serp === 'live') total += b.keywordCount * ESTIMATED_TASK_COST_USD
  }
  return total
}

export type AdminSettingChange = {
  id: string
  organizationName: string
  actorEmail: string
  field: string
  before: unknown
  after: unknown
  createdAt: Date
}

/** 設定の変更の履歴（新しい順） */
export async function listSettingChanges(limit = 50): Promise<AdminSettingChange[]> {
  return db
    .select({
      id: organizationSettingChange.id,
      organizationName: organizationTable.name,
      actorEmail: organizationSettingChange.actorEmail,
      field: organizationSettingChange.field,
      before: organizationSettingChange.before,
      after: organizationSettingChange.after,
      createdAt: organizationSettingChange.createdAt,
    })
    .from(organizationSettingChange)
    .innerJoin(
      organizationTable,
      eq(organizationTable.id, organizationSettingChange.organizationId),
    )
    .orderBy(desc(organizationSettingChange.createdAt))
    .limit(limit)
}
