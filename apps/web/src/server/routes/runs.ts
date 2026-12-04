import {
  abandonRun,
  checkMonthlyBudget,
  createManualRun,
  projectedRunCostUsd,
  RunAlreadyActiveError,
} from '@llmo/runner'
import { Hono } from 'hono'
import { db } from '@/lib/db'
import { loadLlmPolicy } from '@/lib/live-policies'
import type { AppDeps } from '../app'
import type { OrgEnv } from '../context'
import { errors } from '../errors'
import { getRunDetail, listRuns } from '../queries/runs'
import { brandParams, runParams } from '../schemas/brand'
import { validate } from '../validator'
import { findBrandInOrg } from './brands'

/** 実行（run）まわり。どれもブランドが自分の組織のものかを先に確かめる */
export const createRunRoutes = (deps: AppDeps) => {
  const runLlmFor =
    deps.runLlmFor ??
    (async (organizationId: string) => (await loadLlmPolicy(organizationId)).llmFor(organizationId))

  /**
   * 「今すぐ計測」を押した時点で、本物の AI の組織なら、月の費用の上限を確かめる（超える見込みなら run を作らずに断る）。
   * 見込みは、回答の取得と回答の分析（名前の抜き出し）の両方。
   * 実行するときにも確かめ直す（押してから始まるまでに、ほかの計測で費用が増えることがあるため）
   */
  async function assertWithinBudget(
    organizationId: string,
    brand: Parameters<typeof projectedRunCostUsd>[0],
  ) {
    const llm = await runLlmFor(organizationId)
    if (llm.mode !== 'live') return
    const budget = await checkMonthlyBudget(db, {
      organizationId,
      projectedUsd: projectedRunCostUsd(brand, llm.providers, llm.extractor),
    })
    if (budget.allowed) return
    throw budget.reason === 'cost_unknown' ? errors.costUnknown() : errors.budgetExceeded()
  }

  return (
    new Hono<OrgEnv>()
      // 手動実行：run を作ってジョブに渡す。結果はあとで一覧・詳細から見る
      .post('/:brandId/runs', validate('param', brandParams), async (c) => {
        const { brandId } = c.req.valid('param')
        const brand = await findBrandInOrg(c.var.organizationId, brandId)
        if (brand.prompts.length === 0) throw errors.noPrompts()
        await assertWithinBudget(c.var.organizationId, brand)

        let created: Awaited<ReturnType<typeof createManualRun>>
        try {
          created = await createManualRun(db, brand.id)
        } catch (error) {
          if (error instanceof RunAlreadyActiveError) throw errors.runAlreadyActive()
          throw error
        }
        try {
          await deps.dispatchRun(created.id)
        } catch (error) {
          // ジョブに渡せなかった run を残すと、30 分後の回収までそのブランドで実行できなくなる
          console.error('[run] ジョブに渡せませんでした', created.id, error)
          await abandonRun(db, created.id)
          throw errors.dispatchFailed()
        }
        return c.json({ run: created }, 202)
      })

      // 実行の一覧（新しい順に 20 件。回答の成功・失敗の数つき）
      .get('/:brandId/runs', validate('param', brandParams), async (c) => {
        const { brandId } = c.req.valid('param')
        await findBrandInOrg(c.var.organizationId, brandId)
        return c.json({ runs: await listRuns(c.var.organizationId, brandId) })
      })

      // 実行の詳細（回答・引用元・分析結果つき）
      .get('/:brandId/runs/:runId', validate('param', runParams), async (c) => {
        const { brandId, runId } = c.req.valid('param')
        await findBrandInOrg(c.var.organizationId, brandId)
        const found = await getRunDetail(c.var.organizationId, brandId, runId)
        if (!found) throw errors.notFound('実行')
        return c.json({ run: found })
      })
  )
}
