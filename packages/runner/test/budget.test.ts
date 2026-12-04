import { analysis, organizationSetting, response, run, serpResult } from '@llmo/db'
import {
  type AnswerProvider,
  createFakeProvider,
  DEFAULT_EXTRACTOR_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_MODEL,
  type Extractor,
  typicalExtractionCostUsd,
} from '@llmo/llm'
import { createFakeSerpProvider, type SerpProvider } from '@llmo/serp'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import {
  BUDGET_EXCEEDED_MESSAGE,
  claimSerpTasks,
  collectSerpResults,
  executeRun,
  executeRunSlice,
  isWithinBudget,
  monthlySpendOf,
  postSerpTasks,
  projectedRunCostUsd,
  remainingDaysInTokyoMonth,
  tokyoMonthOf,
} from '../src'
import { countingProviders, db, extractor, seedBrand } from './fixtures'

/**
 * 本物の AI（OpenAI）で抽出したふりをする抽出器。呼ばれた回数を数え、使ったトークン数を返す。
 * model を料金表にない名前にすると、費用を見積もれない抽出器になる
 */
function liveExtractor(model: string = DEFAULT_EXTRACTOR_MODEL) {
  const calls = { count: 0 }
  const live: Extractor = {
    model,
    async extract(input) {
      calls.count += 1
      const result = await extractor.extract(input)
      return {
        ...result,
        extractorModel: model,
        llmCall: { inputTokens: 3_000, outputTokens: 500, failure: null },
      }
    },
  }
  return { live, calls }
}

/** 料金表にあるモデル名を名乗るフェイク（費用の見込みが 0 にならないように） */
const pricedFake = (id: 'openai' | 'gemini'): AnswerProvider => ({
  ...createFakeProvider(id),
  model: id === 'openai' ? DEFAULT_OPENAI_MODEL : DEFAULT_GEMINI_MODEL,
})

async function setBudget(organizationId: string, monthlyBudgetUsd: number | null) {
  await db
    .insert(organizationSetting)
    .values({ organizationId, monthlyBudgetUsd })
    .onConflictDoUpdate({ target: organizationSetting.organizationId, set: { monthlyBudgetUsd } })
}

/** 本物の AI の回答を 1 件、費用と保存した時刻を決めて入れる */
async function addLiveAnswer(
  brandId: string,
  promptId: string,
  costUsd: number,
  createdAt: Date,
  model = DEFAULT_OPENAI_MODEL,
) {
  const [r] = await db
    .insert(run)
    .values({ brandId, trigger: 'manual', status: 'succeeded' })
    .returning()
  await db.insert(response).values({
    runId: r!.id,
    promptId,
    provider: 'openai',
    model,
    sampleIndex: 0,
    status: 'succeeded',
    answerText: '回答',
    costUsd,
    createdAt,
  })
}

describe('tokyoMonthOf（月の区切りは日本時間）', () => {
  it('日本時間の 12 月 1 日 0 時（UTC では 11 月 30 日 15 時）からは 12 月になる', () => {
    const december = tokyoMonthOf(new Date('2026-11-30T15:00:00Z'))
    expect(december).toMatchObject({ firstDate: '2026-12-01', lastDate: '2026-12-31' })
    expect(december.start.toISOString()).toBe('2026-11-30T15:00:00.000Z')
    expect(december.end.toISOString()).toBe('2026-12-31T15:00:00.000Z')

    const november = tokyoMonthOf(new Date('2026-11-30T14:59:59.999Z'))
    expect(november).toMatchObject({ firstDate: '2026-11-01', lastDate: '2026-11-30' })
  })

  it('月の残りの日数は、日本時間の今日の翌日から月末まで', () => {
    // 日本時間の 11 月 30 日（月末）
    expect(remainingDaysInTokyoMonth(new Date('2026-11-29T15:00:00Z'))).toBe(0)
    // 日本時間の 2 月 1 日（2027 年はうるう年ではない）
    expect(remainingDaysInTokyoMonth(new Date('2027-01-31T15:00:00Z'))).toBe(27)
  })
})

describe('monthlySpendOf（今月の費用の集計）', () => {
  it('本物の回答・本物の検索・AI による概要の抽出の費用を、日本時間の月で集計する。フェイク・ほかの組織は数えない', async () => {
    const { brand, prompts } = await seedBrand({ prompts: ['質問'], keywords: ['検索語 集計'] })
    const other = await seedBrand({ prompts: ['質問'] })
    const promptId = prompts[0]!.id
    const keywordId = prompts.find((p) => p.kind === 'keyword')!.id
    // 日本時間の 12 月 1 日 0 時ちょうど（12 月に入る）と、その 1 ミリ秒前（11 月）
    await addLiveAnswer(brand.id, promptId, 1.25, new Date('2026-11-30T15:00:00Z'))
    await addLiveAnswer(brand.id, promptId, 9, new Date('2026-11-30T14:59:59.999Z'))
    // フェイクの回答は費用がかからない
    await addLiveAnswer(brand.id, promptId, 5, new Date('2026-12-02T00:00:00Z'), 'fake-openai')
    // ほかの組織の回答
    await addLiveAnswer(other.brand.id, other.prompts[0]!.id, 7, new Date('2026-12-02T00:00:00Z'))
    await db.insert(serpResult).values([
      // AI による概要の抽出の費用は、AI の分に入る
      {
        promptId: keywordId,
        searchedOn: '2026-12-01',
        mode: 'live',
        costUsd: 0.5,
        extractionCostUsd: 0.25,
      },
      { promptId: keywordId, searchedOn: '2026-11-30', mode: 'live', costUsd: 3 },
      { promptId: keywordId, searchedOn: '2026-12-03', mode: 'fake', costUsd: 2 },
    ])

    const spend = await monthlySpendOf(db, brand.organizationId, new Date('2026-12-15T00:00:00Z'))

    expect(spend).toEqual({ llmUsd: 1.5, serpUsd: 0.5, totalUsd: 2 })
  })
})

describe('isWithinBudget', () => {
  it('上限ちょうどまでは使ってよく、超えると止める（小数の誤差で超えにしない）', () => {
    expect(isWithinBudget(0.1, 0.2, 0.3)).toBe(true)
    expect(isWithinBudget(9.99, 0.01, 10)).toBe(true)
    expect(isWithinBudget(9.99, 0.0101, 10)).toBe(false)
  })
})

describe('run を始める前の、月の費用の上限', () => {
  async function liveRun(budgetFor: (projectedUsd: number) => number | null) {
    const { brand, prompts } = await seedBrand({ prompts: ['質問1', '質問2'], samplesPerPrompt: 2 })
    const { providers, calls } = countingProviders({
      openai: pricedFake('openai'),
      gemini: pricedFake('gemini'),
    })
    const projected =
      projectedRunCostUsd(
        {
          prompts: prompts.map((p) => ({ id: p.id, text: p.text })),
          providers: ['openai', 'gemini'],
          samplesPerPrompt: 2,
        },
        providers,
      ) ?? Number.NaN
    expect(projected).toBeGreaterThan(0)
    // 今月すでに使った額：見込みと足して、ちょうど 1 ドル単位になるように
    const spent = Math.ceil(projected) - projected
    if (spent > 0) await addLiveAnswer(brand.id, prompts[0]!.id, spent, new Date())
    await setBudget(brand.organizationId, budgetFor(spent + projected))
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual' })
      .returning()
    const summary = await executeRun(
      { db, llmFor: () => ({ providers, extractor, mode: 'live' }) },
      created!.id,
    )
    const [saved] = await db.select().from(run).where(eq(run.id, created!.id))
    return { summary, saved, calls }
  }

  it('今月の費用 ＋ 見込みが上限ちょうどなら、本物で計測する', async () => {
    const { summary, calls } = await liveRun((total) => Math.round(total))
    expect(summary.status).toBe('succeeded')
    expect(calls.openai + calls.gemini).toBe(8)
  })

  it('上限を超える見込みなら、本物を呼ばずに止め、理由を残す', async () => {
    const { summary, saved, calls } = await liveRun((total) => Math.round(total) - 0.01)
    expect(summary.status).toBe('cancelled')
    expect(calls.openai + calls.gemini).toBe(0)
    expect(saved).toMatchObject({ status: 'cancelled', cancelReason: 'budget_exceeded' })
  })

  it('上限を決めていなければ、止めない', async () => {
    const { summary } = await liveRun(() => null)
    expect(summary.status).toBe('succeeded')
  })

  it('フェイクの AI なら、上限を超えていても止めない（費用がかからない）', async () => {
    const { brand } = await seedBrand({ prompts: ['質問'], samplesPerPrompt: 1 })
    await setBudget(brand.organizationId, 0)
    const { providers, calls } = countingProviders()
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual' })
      .returning()
    const summary = await executeRun(
      { db, llmFor: () => ({ providers, extractor, mode: 'fake' }) },
      created!.id,
    )
    expect(summary.status).toBe('succeeded')
    expect(calls.openai + calls.gemini).toBe(2)
  })
})

describe('DataForSEO に頼む前の、月の費用の上限', () => {
  async function postWithBudget(date: string, alreadySpentUsd: number, budgetUsd: number) {
    const { brand, prompts } = await seedBrand({ prompts: [], keywords: [`検索語 ${date}`] })
    const promptIds = prompts.map((p) => p.id)
    if (alreadySpentUsd > 0) {
      // 同じ月の、前の日の本物の検索の費用
      await db.insert(serpResult).values({
        promptId: promptIds[0]!,
        searchedOn: `${date.slice(0, 8)}01`,
        mode: 'live',
        status: 'succeeded',
        aiOverviewPresent: false,
        costUsd: alreadySpentUsd,
      })
    }
    await setBudget(brand.organizationId, budgetUsd)
    const posted: string[] = []
    const live: SerpProvider = {
      ...createFakeSerpProvider(),
      mode: 'live',
      async postTask(input) {
        posted.push(input.keyword)
        return { taskId: `live-${input.keyword}`, costUsd: 0.0012 }
      },
    }
    await claimSerpTasks(
      db,
      date,
      promptIds.map((promptId) => ({ promptId, mode: 'live' as const })),
    )
    await postSerpTasks(
      {
        db,
        serp: { modeFor: () => 'live', providerFor: () => live },
        extractorFor: () => extractor,
      },
      date,
      { budgetMs: Number.POSITIVE_INFINITY, promptIds },
    )
    const rows = await db.select().from(serpResult).where(eq(serpResult.searchedOn, date))
    return { posted, row: rows.find((r) => promptIds.includes(r.promptId)) }
  }

  it('今月の費用 ＋ 見込み（1 件の目安）が上限ちょうどなら、頼む', async () => {
    const { posted, row } = await postWithBudget('2031-10-05', 0.9988, 1)
    expect(posted).toHaveLength(1)
    expect(row).toMatchObject({ status: 'pending', taskId: expect.any(String) })
  })

  it('上限を超える見込みなら頼まず、理由を残す', async () => {
    const { posted, row } = await postWithBudget('2031-11-05', 0.9989, 1)
    expect(posted).toEqual([])
    expect(row).toMatchObject({ status: 'failed', error: BUDGET_EXCEEDED_MESSAGE, taskId: null })
  })
})

describe('フェイクで始まった run が、途中で本物に切り替わるとき', () => {
  /** 1 つ目の slice をフェイクで進めてから、上限を決め、次の slice を本物で進める */
  async function switchToLive(budgetUsd: number | null) {
    const { brand } = await seedBrand({ prompts: ['質問1', '質問2'], samplesPerPrompt: 2 })
    const fake = countingProviders()
    const live = countingProviders({ openai: pricedFake('openai'), gemini: pricedFake('gemini') })
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual' })
      .returning()
    const runId = created!.id
    // 予算 0 でも 1 件は進む（フェイクなので上限は確かめない）
    await executeRunSlice(
      { db, providers: fake.providers, extractor, mode: 'fake', concurrency: 1 },
      runId,
      {
        budgetMs: 0,
      },
    )
    await setBudget(brand.organizationId, budgetUsd)
    const result = await executeRunSlice(
      { db, providers: live.providers, extractor, mode: 'live' },
      runId,
      { budgetMs: Number.POSITIVE_INFINITY },
    )
    const [saved] = await db.select().from(run).where(eq(run.id, runId))
    return { result, saved, liveCalls: live.calls.openai + live.calls.gemini }
  }

  it('切り替わった時点で上限を確かめ、超える見込みなら本物を呼ばずに止める', async () => {
    const { result, saved, liveCalls } = await switchToLive(0)
    expect(liveCalls).toBe(0)
    expect(result).toMatchObject({ done: true, summary: { status: 'cancelled' } })
    expect(saved).toMatchObject({ status: 'cancelled', cancelReason: 'budget_exceeded' })
  })

  it('上限に収まれば本物で続け、確かめた時刻を残す（そのあとは確かめ直さない）', async () => {
    const { result, saved, liveCalls } = await switchToLive(1000)
    expect(liveCalls).toBeGreaterThan(0)
    expect(result).toMatchObject({ done: true })
    expect(saved?.liveBudgetCheckedAt).toBeInstanceOf(Date)
  })
})

describe('一度上限を確かめて本物で始めた run', () => {
  it('途中で上限を下げても、確かめ直さずに最後までやる', async () => {
    const { brand } = await seedBrand({ prompts: ['質問1', '質問2'], samplesPerPrompt: 2 })
    const live = countingProviders({ openai: pricedFake('openai'), gemini: pricedFake('gemini') })
    const deps = { db, providers: live.providers, extractor, mode: 'live' as const, concurrency: 1 }
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual' })
      .returning()
    await executeRunSlice(deps, created!.id, { budgetMs: 0 })
    await setBudget(brand.organizationId, 0)
    const result = await executeRunSlice(deps, created!.id, { budgetMs: Number.POSITIVE_INFINITY })
    expect(result).toMatchObject({ done: true, summary: { status: 'succeeded' } })
    expect(live.calls.openai + live.calls.gemini).toBe(8)
  })
})

describe('料金表にないモデル', () => {
  const unpriced = (id: 'openai' | 'gemini'): AnswerProvider => ({
    ...createFakeProvider(id),
    model: `${id}-unknown-model`,
  })

  async function runWith(budgetUsd: number | null) {
    const { brand } = await seedBrand({ prompts: ['質問'], samplesPerPrompt: 1 })
    await setBudget(brand.organizationId, budgetUsd)
    const { providers, calls } = countingProviders({
      openai: unpriced('openai'),
      gemini: pricedFake('gemini'),
    })
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual' })
      .returning()
    const summary = await executeRun({ db, providers, extractor, mode: 'live' }, created!.id)
    const [saved] = await db.select().from(run).where(eq(run.id, created!.id))
    return { summary, saved, calls: calls.openai + calls.gemini }
  }

  it('上限を決めている組織では、費用を見積もれないので、本物を呼ばずに理由を付けて止める', async () => {
    const { summary, saved, calls } = await runWith(100)
    expect(summary.status).toBe('cancelled')
    expect(calls).toBe(0)
    expect(saved).toMatchObject({ status: 'cancelled', cancelReason: 'cost_unknown' })
  })

  it('上限のない組織では、これまでどおり計測する', async () => {
    const { summary, calls } = await runWith(null)
    expect(summary.status).toBe('succeeded')
    expect(calls).toBe(2)
  })
})

describe('Google の AI による概要の抽出（本物の AI）の前の、月の費用の上限', () => {
  /** AI による概要が出る検索結果を 1 件取りに行き、本物の抽出器で名前を抜き出す */
  async function collectWithLiveExtractor(date: string, budgetUsd: number | null, model?: string) {
    const { brand, prompts } = await seedBrand({ prompts: [], keywords: [`検索語 抽出 ${date}`] })
    const promptIds = prompts.map((p) => p.id)
    const { live, calls } = liveExtractor(model)
    const fake = createFakeSerpProvider()
    const provider: SerpProvider = {
      ...fake,
      mode: 'live',
      postTask: async (input) => ({ taskId: `live-${input.keyword}`, costUsd: 0 }),
      fetchTask: async (input) => {
        const fetched = await fake.fetchTask({ ...input, taskId: 'fake' })
        if (fetched.status !== 'ready') throw new Error('フェイクの結果が出ませんでした')
        return {
          ...fetched,
          serp: {
            ...fetched.serp,
            aiOverview: { asynchronous: false, text: '◯◯会計がおすすめです', references: [] },
          },
        }
      },
    }
    const deps = {
      db,
      serp: { modeFor: () => 'live' as const, providerFor: () => provider },
      extractorFor: () => live,
    }
    await claimSerpTasks(
      db,
      date,
      promptIds.map((promptId) => ({ promptId, mode: 'live' as const })),
    )
    await postSerpTasks(deps, date, { budgetMs: Number.POSITIVE_INFINITY, promptIds })
    // 検索を頼んだあとに上限を決める（抽出の前の確かめだけを見る）
    await setBudget(brand.organizationId, budgetUsd)
    await collectSerpResults(deps, date, { budgetMs: Number.POSITIVE_INFINITY, promptIds })
    const [row] = await db
      .select()
      .from(serpResult)
      .where(and(eq(serpResult.searchedOn, date), eq(serpResult.promptId, promptIds[0]!)))
    return { row, calls: calls.count }
  }

  it('上限に収まれば本物の AI で抜き出し、その費用を検索の行に残す', async () => {
    const { row, calls } = await collectWithLiveExtractor('2031-12-01', 100)
    expect(calls).toBe(1)
    expect(row).toMatchObject({ status: 'succeeded', extractorModel: DEFAULT_EXTRACTOR_MODEL })
    expect(row?.extractionCostUsd).toBeGreaterThan(0)
  })

  it('上限を超える見込みなら本物の AI を呼ばず、ルールベースで抜き出す（取れた検索結果は残す）', async () => {
    const { row, calls } = await collectWithLiveExtractor('2032-01-01', 0)
    expect(calls).toBe(0)
    expect(row).toMatchObject({ status: 'succeeded', extractorModel: 'rule-based' })
    expect(row?.extractionCostUsd).toBeNull()
  })

  it('上限を決めている組織で、料金表にないモデルなら、本物の AI を呼ばない', async () => {
    const { row, calls } = await collectWithLiveExtractor('2032-02-01', 100, 'unknown-extractor')
    expect(calls).toBe(0)
    expect(row).toMatchObject({ status: 'succeeded', extractorModel: 'rule-based' })
  })

  it('上限のない組織では、料金表にないモデルでも本物の AI で抜き出す', async () => {
    const { calls } = await collectWithLiveExtractor('2032-03-01', null, 'unknown-extractor')
    expect(calls).toBe(1)
  })
})

describe('run の中の回答の分析（名前の抜き出し）の費用', () => {
  it('本物の抽出器で分析した費用を保存し、今月の費用（AI の分）に入れる', async () => {
    const { brand } = await seedBrand({ prompts: ['質問'], samplesPerPrompt: 1 })
    const { providers } = countingProviders({
      openai: pricedFake('openai'),
      gemini: pricedFake('gemini'),
    })
    const { live, calls } = liveExtractor()
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual' })
      .returning()

    await executeRun({ db, providers, extractor: live, mode: 'live' }, created!.id)

    expect(calls.count).toBe(2)
    const answers = await db.select().from(response).where(eq(response.runId, created!.id))
    const analyses = await db
      .select({ costUsd: analysis.extractionCostUsd })
      .from(analysis)
      .innerJoin(response, eq(response.id, analysis.responseId))
      .where(eq(response.runId, created!.id))
    expect(analyses).toHaveLength(2)
    for (const a of analyses) expect(a.costUsd).toBeGreaterThan(0)
    const answerUsd = answers.reduce((sum, a) => sum + (a.costUsd ?? 0), 0)
    const analysisUsd = analyses.reduce((sum, a) => sum + (a.costUsd ?? 0), 0)
    const spend = await monthlySpendOf(db, brand.organizationId, new Date())
    expect(spend.llmUsd).toBeCloseTo(answerUsd + analysisUsd, 6)
  })

  it('「今すぐ計測」などの見込みにも、回答ごとの分析の費用を足す', () => {
    const brand = {
      prompts: [{ id: 'p1', text: '質問' }],
      providers: ['openai', 'gemini'] as ('openai' | 'gemini')[],
      samplesPerPrompt: 2,
    }
    const { providers } = countingProviders({
      openai: pricedFake('openai'),
      gemini: pricedFake('gemini'),
    })
    const at = new Date('2026-12-01T00:00:00Z')
    const answersOnly = projectedRunCostUsd(brand, providers, undefined, at) ?? Number.NaN
    const withAnalysis =
      projectedRunCostUsd(brand, providers, liveExtractor().live, at) ?? Number.NaN
    const perAnalysis = typicalExtractionCostUsd(DEFAULT_EXTRACTOR_MODEL, at) ?? Number.NaN
    expect(withAnalysis).toBeCloseTo(answersOnly + 4 * perAnalysis, 6)
    expect(projectedRunCostUsd(brand, providers, liveExtractor('unknown').live, at)).toBeNull()
  })

  /** 回答はフェイクでそろっていて、分析だけが残っている run を、本物の抽出器で進める */
  async function analysisOnlyRun(budgetUsd: number | null, extractorModel?: string) {
    const { brand, prompts } = await seedBrand({ prompts: ['質問'], samplesPerPrompt: 1 })
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual', status: 'running', startedAt: new Date() })
      .returning()
    await db.insert(response).values(
      (['openai', 'gemini'] as const).map((provider) => ({
        runId: created!.id,
        promptId: prompts[0]!.id,
        provider,
        model: `fake-${provider}`,
        sampleIndex: 0,
        status: 'succeeded' as const,
        answerText: '◯◯会計がおすすめです',
      })),
    )
    await setBudget(brand.organizationId, budgetUsd)
    const { providers } = countingProviders({
      openai: pricedFake('openai'),
      gemini: pricedFake('gemini'),
    })
    const { live, calls } = liveExtractor(extractorModel)
    const result = await executeRunSlice(
      { db, providers, extractor: live, mode: 'live' },
      created!.id,
      { budgetMs: Number.POSITIVE_INFINITY },
    )
    const [saved] = await db.select().from(run).where(eq(run.id, created!.id))
    return { result, saved, calls: calls.count }
  }

  it('回答がそろって分析だけが残っている run が本物に切り替わっても、分析の見込みで上限を確かめて止める', async () => {
    const { saved, calls } = await analysisOnlyRun(0)
    expect(calls).toBe(0)
    expect(saved).toMatchObject({ status: 'cancelled', cancelReason: 'budget_exceeded' })
  })

  it('分析の見込みが上限に収まれば、本物の抽出器で分析する', async () => {
    const { result, calls } = await analysisOnlyRun(100)
    expect(calls).toBe(2)
    expect(result).toMatchObject({ done: true })
  })

  it('上限を決めている組織で、抽出器のモデルが料金表にないなら、理由を付けて止める', async () => {
    const { saved, calls } = await analysisOnlyRun(100, 'unknown-extractor')
    expect(calls).toBe(0)
    expect(saved).toMatchObject({ status: 'cancelled', cancelReason: 'cost_unknown' })
  })
})
