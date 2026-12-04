import { brand, organizationSetting } from '@llmo/db'
import {
  createFakeProvider,
  createRuleBasedExtractor,
  DEFAULT_EXTRACTOR_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_MODEL,
} from '@llmo/llm'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { createApp } from '@/server/app'
import { TestClient } from './helpers'

async function setupBrand(samplesPerPrompt = 2) {
  const client = new TestClient()
  await client.signUp('dave')
  await client.createOrganization('Dave Inc')
  const { json } = await client.post('/api/brands', {
    name: '◯◯会計',
    competitors: [{ name: '競合A' }],
    prompts: ['おすすめの会計ソフトは？', '安い会計ソフトは？'],
    samplesPerPrompt,
  })
  return { client, brandId: json.brand.id as string }
}

describe('手動実行', () => {
  it('実行すると、質問 × AI × サンプル数 の回答が保存される', async () => {
    const { client, brandId } = await setupBrand(2)

    const started = await client.post(`/api/brands/${brandId}/runs`, {})
    expect(started.status).toBe(202)
    expect(started.json.run.trigger).toBe('manual')

    // テストでは実行が終わってからレスポンスが返る
    const list = await client.get(`/api/brands/${brandId}/runs`)
    expect(list.json.runs).toHaveLength(1)
    // 2 質問 × 2 AI × 2 回 = 8
    expect(list.json.runs[0]).toMatchObject({ status: 'succeeded', succeeded: 8, failed: 0 })

    const detail = await client.get(`/api/brands/${brandId}/runs/${started.json.run.id}`)
    expect(detail.status).toBe(200)
    expect(detail.json.run.responses).toHaveLength(8)
    expect(detail.json.run.responses[0].answerText).toContain('◯◯会計')
    expect(detail.json.run.responses[0].citations.length).toBeGreaterThan(0)
  })

  it('他の組織のブランドは実行できない（404）', async () => {
    const { brandId } = await setupBrand()
    const other = new TestClient()
    await other.signUp('eve')
    await other.createOrganization('Eve Inc')

    const res = await other.post(`/api/brands/${brandId}/runs`, {})
    expect(res.status).toBe(404)
    const runs = await other.get(`/api/brands/${brandId}/runs`)
    expect(runs.status).toBe(404)
  })

  it('他のブランドの run ID を指定しても見えない（404）', async () => {
    const a = await setupBrand(1)
    const started = await a.client.post(`/api/brands/${a.brandId}/runs`, {})

    // 同じ組織の別ブランドの URL に、さっきの run ID を付けてみる
    const { json } = await a.client.post('/api/brands', { name: '別ブランド', prompts: ['質問'] })
    const res = await a.client.get(`/api/brands/${json.brand.id}/runs/${started.json.run.id}`)
    expect(res.status).toBe(404)
  })
})

describe('ダッシュボードの数字', () => {
  it('実行したあとは、今日の言及率と競合とのシェアが出る', async () => {
    const { client, brandId } = await setupBrand(3)
    await client.post(`/api/brands/${brandId}/runs`, {})

    const res = await client.get(`/api/brands/${brandId}/metrics?days=7`)
    expect(res.status).toBe(200)
    const { metrics } = res.json
    expect(metrics.trend.all).toHaveLength(7)
    // 2 質問 × 2 AI × 3 回 = 12 件の回答が、今日の点に入る
    expect(metrics.latest.n).toBe(12)
    expect(metrics.latest.rate).toBeGreaterThanOrEqual(0)
    expect(metrics.latest.low).toBeLessThanOrEqual(metrics.latest.rate)
    expect(metrics.latest.high).toBeGreaterThanOrEqual(metrics.latest.rate)

    const names = metrics.shareOfVoice.map((e: { name: string }) => e.name)
    expect(names).toContain('◯◯会計')
    expect(metrics.topDomains.length).toBeGreaterThan(0)
  })

  it('日数の指定が範囲外なら 400', async () => {
    const { client, brandId } = await setupBrand(1)
    const res = await client.get(`/api/brands/${brandId}/metrics?days=365`)
    expect(res.json.error.code).toBe('VALIDATION_ERROR')
    expect(res.status).toBe(400)
  })
})

describe('ジョブに渡せなかったとき', () => {
  it('503 を返し、run を終わらせて、すぐに次の実行ができる', async () => {
    let fail = true
    const flaky = createApp({
      dispatchRun: () => {
        if (fail) throw new Error('Inngest に接続できません')
      },
    })
    const client = new TestClient(flaky)
    await client.signUp('frank')
    await client.createOrganization('Frank Inc')
    const { json } = await client.post('/api/brands', { name: '◯◯会計', prompts: ['質問'] })
    const brandId = json.brand.id as string

    const res = await client.post(`/api/brands/${brandId}/runs`, {})
    expect(res.status).toBe(503)
    expect(res.json.error.code).toBe('DISPATCH_FAILED')

    const list = await client.get(`/api/brands/${brandId}/runs`)
    expect(list.json.runs[0].status).toBe('failed')

    fail = false
    const retry = await client.post(`/api/brands/${brandId}/runs`, {})
    expect(retry.status).toBe(202)
  })
})

describe('今すぐ計測と、月の費用の上限', () => {
  /** 本物の AI で計測する組織として動くアプリ（料金表にあるモデル名を名乗るフェイク） */
  async function setupLiveBrand(
    budgetUsd: number | null,
    openaiModel = DEFAULT_OPENAI_MODEL,
    extractorModel?: string,
  ) {
    const dispatched: string[] = []
    const live = createApp({
      dispatchRun: (runId) => {
        dispatched.push(runId)
      },
      llmModeFor: () => 'live',
      runLlmFor: () => ({
        mode: 'live',
        providers: {
          openai: { ...createFakeProvider('openai'), model: openaiModel },
          gemini: { ...createFakeProvider('gemini'), model: DEFAULT_GEMINI_MODEL },
        },
        // 本物の抽出器のふり（費用の見積もりにはモデル名だけを使う）
        extractor: { ...createRuleBasedExtractor(), model: extractorModel },
      }),
    })
    const client = new TestClient(live)
    await client.signUp(`budget-${crypto.randomUUID().slice(0, 8)}`)
    await client.createOrganization('Budget Inc')
    const { json } = await client.post('/api/brands', {
      name: '◯◯会計',
      prompts: ['質問'],
      samplesPerPrompt: 1,
    })
    const brandId = json.brand.id as string
    const [found] = await db.select().from(brand).where(eq(brand.id, brandId))
    if (budgetUsd !== null) {
      await db
        .insert(organizationSetting)
        .values({ organizationId: found!.organizationId, monthlyBudgetUsd: budgetUsd })
    }
    return { client, brandId, dispatched }
  }

  it('上限を超える見込みなら、押した時点で断り、run を作らない', async () => {
    const { client, brandId, dispatched } = await setupLiveBrand(0)

    const res = await client.post(`/api/brands/${brandId}/runs`, {})

    expect(res.status).toBe(409)
    expect(res.json.error).toMatchObject({
      code: 'BUDGET_EXCEEDED',
      message: '今月の費用の上限に達しています',
    })
    expect(dispatched).toEqual([])
    const list = await client.get(`/api/brands/${brandId}/runs`)
    expect(list.json.runs).toEqual([])
  })

  it('上限に収まる見込みなら、受け付ける', async () => {
    const { client, brandId, dispatched } = await setupLiveBrand(100)
    const res = await client.post(`/api/brands/${brandId}/runs`, {})
    expect(res.status).toBe(202)
    expect(dispatched).toHaveLength(1)
  })

  it('上限を決めている組織で、料金表にないモデルなら、押した時点で断る', async () => {
    const { client, brandId, dispatched } = await setupLiveBrand(100, 'gpt-unknown')
    const res = await client.post(`/api/brands/${brandId}/runs`, {})
    expect(res.status).toBe(409)
    expect(res.json.error.code).toBe('COST_UNKNOWN')
    expect(dispatched).toEqual([])
  })

  it('見込みには、回答の分析（名前の抜き出し）の費用も入れる', async () => {
    // 1 質問 × 2 AI × 1 回：回答だけなら約 $0.062、分析（約 $0.0045 × 2）を足すと約 $0.071
    const answersOnly = await setupLiveBrand(0.07)
    expect(
      (await answersOnly.client.post(`/api/brands/${answersOnly.brandId}/runs`, {})).status,
    ).toBe(202)

    const withAnalysis = await setupLiveBrand(0.07, DEFAULT_OPENAI_MODEL, DEFAULT_EXTRACTOR_MODEL)
    const res = await withAnalysis.client.post(`/api/brands/${withAnalysis.brandId}/runs`, {})
    expect(res.status).toBe(409)
    expect(res.json.error.code).toBe('BUDGET_EXCEEDED')
  })

  it('上限を決めている組織で、抽出器のモデルが料金表にないなら、押した時点で断る', async () => {
    const { client, brandId } = await setupLiveBrand(100, DEFAULT_OPENAI_MODEL, 'unknown-extractor')
    const res = await client.post(`/api/brands/${brandId}/runs`, {})
    expect(res.status).toBe(409)
    expect(res.json.error.code).toBe('COST_UNKNOWN')
  })
})
