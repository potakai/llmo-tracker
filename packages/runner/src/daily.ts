import { type Db, run as runTable } from '@llmo/db'
import { and, eq } from 'drizzle-orm'
import { cancelScheduledRunsOfDisabledBrands } from './cancel-run'
import { createScheduledRun } from './create-run'
import { recoverStaleRuns } from './recover'
import { listScheduledBrands } from './scheduled-brands'

export { isDemoMetadata } from './scheduled-brands'

export type DailyRunsResult = {
  /** 作った run（このあとジョブに渡す） */
  created: { runId: string; brandId: string }[]
  /** その日の run がすでにある、または実行中の run があって作らなかったブランドの数 */
  skipped: number
  /**
   * ジョブに渡す run：その日の自動実行で、まだ queued のものすべて（今回作ったものを含む）。
   * 前回 run を作ったあと、ジョブに渡す前に落ちていた分もここで拾い直す
   */
  toDispatch: string[]
  /** 拾い直す前にブランドの自動計測がオフになっていたので、配信せずに取り消した run */
  cancelled: string[]
}

/**
 * 毎日の自動実行：有効な質問が 1 つ以上あるブランドごとに、その日の run を作る。
 * - 自動計測をオフにしたブランド（schedule_enabled = false）は対象外。手動の計測はオフでもできる
 * - デモ組織は対象外（閲覧専用で、計測すると費用がかかるため）
 * - 何度呼んでも、1 ブランド 1 日 1 つ（DB の一意制約）。ジョブがリトライされても重複しない
 * - 作る前に、止まった run を回収する。回収のジョブは 1 時間ごとなので、止まった run が残っていると、
 *   そのブランドのその日の run が「同時に動く run は 1 つまで」で見送られ、あとで作り直されないため
 */
export async function createDailyRuns(db: Db, date: string): Promise<DailyRunsResult> {
  await recoverStaleRuns(db)
  const brands = await listScheduledBrands(db)

  const result: DailyRunsResult = { created: [], skipped: 0, toDispatch: [], cancelled: [] }
  for (const b of brands) {
    const created = await createScheduledRun(db, b.id, date)
    if (created) result.created.push({ runId: created.id, brandId: b.id })
    else result.skipped += 1
  }

  // 拾い直す前に自動計測がオフにされた分は、配信せずに取り消す（届いても executeRun が取り消すが、先に枠を空ける）
  result.cancelled = await cancelScheduledRunsOfDisabledBrands(db, eq(runTable.scheduledFor, date))
  const queued = await db
    .select({ id: runTable.id })
    .from(runTable)
    .where(and(eq(runTable.scheduledFor, date), eq(runTable.status, 'queued')))
  result.toDispatch = queued.map((r) => r.id)
  return result
}

/** 日本時間での日付（YYYY-MM-DD）。自動実行の「何日分の計測か」に使う */
export function tokyoDate(at: Date): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(at)
}
