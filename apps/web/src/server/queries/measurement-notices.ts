import 'server-only'
import {
  brand as brandTable,
  type Provider,
  prompt as promptTable,
  response,
  run,
  serpResult,
} from '@llmo/db'
import {
  BUDGET_EXCEEDED_MESSAGE,
  monthlyBudgetOf,
  monthlySpendOf,
  tokyoMonthOf,
} from '@llmo/runner'
import { and, eq, gte, lt, lte, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { addDays, todayInTokyo } from '@/lib/stats'
import { inOrganization } from './tenant'

/** その日の計測の日付（日本時間）。自動は対象日、手動は作った日 */
const runDate = sql<string>`coalesce(${run.scheduledFor}, (${run.createdAt} at time zone 'Asia/Tokyo')::date)::text`

export type FailedMeasurementDay = { date: string; provider: Provider }

/**
 * 計測の回答が全部失敗した日（AI ごと）。直近 days 日、新しい順。
 * その日・その AI の回答が 1 件以上あって、成功が 0 件なら入る（API の残高切れなどで、その日の数字が抜けている）
 */
export async function listFailedMeasurementDays(
  organizationId: string,
  brandId: string,
  days: number,
  today: string = todayInTokyo(),
): Promise<FailedMeasurementDay[]> {
  const from = addDays(today, -(days - 1))
  const rows = await db
    .select({ date: runDate, provider: response.provider })
    .from(response)
    .innerJoin(run, eq(run.id, response.runId))
    .where(
      and(
        eq(run.brandId, brandId),
        inOrganization(run.brandId, organizationId),
        sql`${runDate} >= ${from}`,
        sql`${runDate} <= ${today}`,
      ),
    )
    .groupBy(runDate, response.provider)
    .having(sql`count(*) filter (where ${response.status} = 'succeeded') = 0`)
    .orderBy(sql`1 desc`, response.provider)
  return rows
}

export type BudgetNotice = { budgetUsd: number; spentUsd: number }

/**
 * 組織が今月（日本時間）、月の費用の上限に達しているか。上限に達している、または上限のために計測を止めた
 * （run を取り消した・Google の検索を頼まなかった）なら、画面に出す内容を返す。上限がなければ null
 */
export async function getBudgetNotice(
  organizationId: string,
  now: Date = new Date(),
): Promise<BudgetNotice | null> {
  const budgetUsd = await monthlyBudgetOf(db, organizationId)
  if (budgetUsd === null) return null
  const [spend, stopped] = await Promise.all([
    monthlySpendOf(db, organizationId, now),
    hasStoppedForBudget(organizationId, now),
  ])
  if (spend.totalUsd < budgetUsd && !stopped) return null
  return { budgetUsd, spentUsd: spend.totalUsd }
}

async function hasStoppedForBudget(organizationId: string, now: Date): Promise<boolean> {
  const month = tokyoMonthOf(now)
  const [cancelled] = await db
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        // 止まった日時（finishedAt）が日本時間の今月に入っているか。作った日時では決めない
        // （月末に作って、月が変わってから上限で止まった run も、今月の案内に出す）
        eq(run.cancelReason, 'budget_exceeded'),
        gte(run.finishedAt, month.start),
        lt(run.finishedAt, month.end),
        inOrganization(run.brandId, organizationId),
      ),
    )
    .limit(1)
  if (cancelled) return true
  const [skipped] = await db
    .select({ id: serpResult.id })
    .from(serpResult)
    .innerJoin(promptTable, eq(promptTable.id, serpResult.promptId))
    .innerJoin(brandTable, eq(brandTable.id, promptTable.brandId))
    .where(
      and(
        eq(brandTable.organizationId, organizationId),
        eq(serpResult.error, BUDGET_EXCEEDED_MESSAGE),
        gte(serpResult.searchedOn, month.firstDate),
        lte(serpResult.searchedOn, month.lastDate),
      ),
    )
    .limit(1)
  return skipped !== undefined
}
