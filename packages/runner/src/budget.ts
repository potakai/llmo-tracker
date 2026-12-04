import {
  analysis,
  brand as brandTable,
  type Db,
  organizationSetting,
  prompt as promptTable,
  response,
  run as runTable,
  serpResult,
} from '@llmo/db'
import { DEMO_MODEL_PREFIX, FAKE_MODEL_PREFIX } from '@llmo/llm'
import { and, eq, gte, inArray, isNotNull, lt, lte, notLike, sql } from 'drizzle-orm'
import { tokyoDate } from './daily'

/** 費用の上限で止めたときの理由（run の取り消しの理由・Google の検索の行の error に残す） */
export const BUDGET_EXCEEDED_MESSAGE = '月の費用の上限に達したため、今日の計測をしませんでした'

/** 上限を決めている組織で、料金表にないモデルのために止めたときの理由 */
export const COST_UNKNOWN_MESSAGE =
  '料金表にないモデルのため、月の費用の上限を確かめられず、計測をしませんでした'

const TOKYO_OFFSET = '+09:00'

/** 日本時間の月の範囲。start 以上 end 未満。firstDate・lastDate は日本時間の日付（serp_result.searched_on と比べる） */
export type TokyoMonth = { start: Date; end: Date; firstDate: string; lastDate: string }

/** at を含む、日本時間の月（月の切り替えは日本時間の 1 日 0 時） */
export function tokyoMonthOf(at: Date): TokyoMonth {
  const [year, month] = tokyoDate(at).split('-').map(Number) as [number, number]
  const next = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 }
  const firstDate = `${year}-${pad(month)}-01`
  const start = new Date(`${firstDate}T00:00:00${TOKYO_OFFSET}`)
  const end = new Date(`${next.year}-${pad(next.month)}-01T00:00:00${TOKYO_OFFSET}`)
  // 月の最後の日 = 次の月の 1 日の前の日（日本時間）
  const lastDate = tokyoDate(new Date(end.getTime() - 1))
  return { start, end, firstDate, lastDate }
}

/** 月の残りの日数（at の日本時間の日付の翌日から、月末まで） */
export function remainingDaysInTokyoMonth(at: Date): number {
  const month = tokyoMonthOf(at)
  const today = Number(tokyoDate(at).slice(8, 10))
  const last = Number(month.lastDate.slice(8, 10))
  return last - today
}

const pad = (n: number) => String(n).padStart(2, '0')

export type MonthlySpend = { llmUsd: number; serpUsd: number; totalUsd: number }

const ZERO_SPEND: MonthlySpend = { llmUsd: 0, serpUsd: 0, totalUsd: 0 }

/**
 * 組織ごとの、その月（日本時間）の費用。
 * - AI：本物の回答の response.cost_usd（フェイク・デモの回答は費用がかからないので除く）。月は回答を保存した時刻で決める。
 *   run の回答の分析（名前の抜き出し）を本物の AI でした費用（analysis.extraction_cost_usd。月は分析を保存した時刻）と、
 *   Google の AI による概要を本物の AI で抜き出した費用（serp_result.extraction_cost_usd）も、AI の分に入れる。
 *   こちらの月は検索した日で決める（検索の行がフェイクでも、抽出が本物なら費用がかかる）
 * - DataForSEO：本物の行の serp_result.cost_usd。月は検索した日（日本時間の日付）で決める
 * organizationIds を省略すると、すべての組織
 */
export async function monthlySpendByOrganization(
  db: Db,
  at: Date,
  organizationIds?: readonly string[],
): Promise<Map<string, MonthlySpend>> {
  const month = tokyoMonthOf(at)
  if (organizationIds?.length === 0) return new Map()
  const inOrgs = (column: typeof brandTable.organizationId) =>
    organizationIds ? inArray(column, [...organizationIds]) : undefined

  const [llmRows, analysisRows, serpRows] = await Promise.all([
    db
      .select({
        organizationId: brandTable.organizationId,
        usd: sql<string>`coalesce(sum(${response.costUsd}), 0)`,
      })
      .from(response)
      .innerJoin(runTable, eq(runTable.id, response.runId))
      .innerJoin(brandTable, eq(brandTable.id, runTable.brandId))
      .where(
        and(
          gte(response.createdAt, month.start),
          lt(response.createdAt, month.end),
          notLike(response.model, `${FAKE_MODEL_PREFIX}%`),
          notLike(response.model, `${DEMO_MODEL_PREFIX}%`),
          inOrgs(brandTable.organizationId),
        ),
      )
      .groupBy(brandTable.organizationId),
    db
      .select({
        organizationId: brandTable.organizationId,
        usd: sql<string>`coalesce(sum(${analysis.extractionCostUsd}), 0)`,
      })
      .from(analysis)
      .innerJoin(response, eq(response.id, analysis.responseId))
      .innerJoin(runTable, eq(runTable.id, response.runId))
      .innerJoin(brandTable, eq(brandTable.id, runTable.brandId))
      .where(
        and(
          gte(analysis.createdAt, month.start),
          lt(analysis.createdAt, month.end),
          isNotNull(analysis.extractionCostUsd),
          inOrgs(brandTable.organizationId),
        ),
      )
      .groupBy(brandTable.organizationId),
    db
      .select({
        organizationId: brandTable.organizationId,
        usd: sql<string>`coalesce(sum(${serpResult.costUsd}) filter (where ${serpResult.mode} = 'live'), 0)`,
        extractionUsd: sql<string>`coalesce(sum(${serpResult.extractionCostUsd}), 0)`,
      })
      .from(serpResult)
      .innerJoin(promptTable, eq(promptTable.id, serpResult.promptId))
      .innerJoin(brandTable, eq(brandTable.id, promptTable.brandId))
      .where(
        and(
          gte(serpResult.searchedOn, month.firstDate),
          lte(serpResult.searchedOn, month.lastDate),
          inOrgs(brandTable.organizationId),
        ),
      )
      .groupBy(brandTable.organizationId),
  ])

  const result = new Map<string, MonthlySpend>()
  const add = (organizationId: string, key: 'llmUsd' | 'serpUsd', usd: number) => {
    const current = result.get(organizationId) ?? ZERO_SPEND
    const next = { ...current, [key]: current[key] + usd }
    result.set(organizationId, { ...next, totalUsd: next.llmUsd + next.serpUsd })
  }
  for (const row of [...llmRows, ...analysisRows])
    add(row.organizationId, 'llmUsd', Number(row.usd))
  for (const row of serpRows) {
    add(row.organizationId, 'serpUsd', Number(row.usd))
    add(row.organizationId, 'llmUsd', Number(row.extractionUsd))
  }
  return result
}

/** 1 つの組織の、その月（日本時間）の費用 */
export async function monthlySpendOf(
  db: Db,
  organizationId: string,
  at: Date,
): Promise<MonthlySpend> {
  const byOrg = await monthlySpendByOrganization(db, at, [organizationId])
  return byOrg.get(organizationId) ?? ZERO_SPEND
}

/** 組織の月の費用の上限（USD）。設定がなければ null（上限なし） */
export async function monthlyBudgetOf(db: Db, organizationId: string): Promise<number | null> {
  const [row] = await db
    .select({ budget: organizationSetting.monthlyBudgetUsd })
    .from(organizationSetting)
    .where(eq(organizationSetting.organizationId, organizationId))
    .limit(1)
  return row?.budget ?? null
}

/** 止める理由。budget_exceeded = 上限を超える見込み、cost_unknown = 料金表にないモデルで、見込みを出せない */
export type BudgetStopReason = 'budget_exceeded' | 'cost_unknown'

export type BudgetCheck =
  | { allowed: true; budgetUsd: number | null; spentUsd: number }
  | { allowed: false; reason: BudgetStopReason; budgetUsd: number; spentUsd: number }

/**
 * これから本物で使う見込みの額（projectedUsd）を足しても、その組織の月の上限を超えないか。
 * 上限ちょうどまでは使ってよい（超えるときだけ止める）。
 * 見込みを出せない（projectedUsd が null。料金表にないモデル）ときは、上限を決めている組織では止める
 * （上限のない組織は、これまでどおり止めない）
 */
export async function checkMonthlyBudget(
  db: Db,
  input: { organizationId: string; projectedUsd: number | null; at?: Date },
): Promise<BudgetCheck> {
  const budgetUsd = await monthlyBudgetOf(db, input.organizationId)
  if (budgetUsd === null) return { allowed: true, budgetUsd, spentUsd: 0 }
  const spent = await monthlySpendOf(db, input.organizationId, input.at ?? new Date())
  const spentUsd = spent.totalUsd
  if (input.projectedUsd === null) {
    return { allowed: false, reason: 'cost_unknown', budgetUsd, spentUsd }
  }
  return isWithinBudget(spentUsd, input.projectedUsd, budgetUsd)
    ? { allowed: true, budgetUsd, spentUsd }
    : { allowed: false, reason: 'budget_exceeded', budgetUsd, spentUsd }
}

/** 今月の費用 ＋ 見込み が上限以下か。小数の誤差で「ちょうど」が超えにならないよう、1 万分の 1 ドルで丸める */
export function isWithinBudget(spentUsd: number, projectedUsd: number, budgetUsd: number): boolean {
  const toTenThousandths = (usd: number) => Math.round(usd * 10_000)
  return toTenThousandths(spentUsd + projectedUsd) <= toTenThousandths(budgetUsd)
}
