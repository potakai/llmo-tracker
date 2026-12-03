import { organizationSetting, response, run, serpResult } from '@llmo/db'
import {
  type AnswerProvider,
  createFakeProvider,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_MODEL,
} from '@llmo/llm'
import { createFakeSerpProvider, type SerpProvider } from '@llmo/serp'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import {
  BUDGET_EXCEEDED_MESSAGE,
  claimSerpTasks,
  executeRun,
  isWithinBudget,
  monthlySpendOf,
  postSerpTasks,
  projectedRunCostUsd,
  remainingDaysInTokyoMonth,
  tokyoMonthOf,
} from '../src'
import { countingProviders, db, extractor, seedBrand } from './fixtures'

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
  it('本物の回答と本物の検索の費用を、日本時間の月で集計する。フェイク・ほかの組織は数えない', async () => {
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
      { promptId: keywordId, searchedOn: '2026-12-01', mode: 'live', costUsd: 0.5 },
      { promptId: keywordId, searchedOn: '2026-11-30', mode: 'live', costUsd: 3 },
      { promptId: keywordId, searchedOn: '2026-12-03', mode: 'fake', costUsd: 2 },
    ])

    const spend = await monthlySpendOf(db, brand.organizationId, new Date('2026-12-15T00:00:00Z'))

    expect(spend).toEqual({ llmUsd: 1.25, serpUsd: 0.5, totalUsd: 1.75 })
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
    const projected = projectedRunCostUsd(
      {
        prompts: prompts.map((p) => ({ id: p.id, text: p.text })),
        providers: ['openai', 'gemini'],
        samplesPerPrompt: 2,
      },
      providers,
    )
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
