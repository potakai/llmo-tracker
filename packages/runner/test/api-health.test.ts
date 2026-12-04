import { externalApiCall, organization, response, run, serpResult } from '@llmo/db'
import { type AnswerProvider, createFakeProvider, DEFAULT_OPENAI_MODEL } from '@llmo/llm'
import { createFakeSerpProvider, SerpApiError, type SerpProvider } from '@llmo/serp'
import { APICallError } from 'ai'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import {
  claimSerpTasks,
  classifyApiError,
  collectSerpResults,
  executeRun,
  getApiHealth,
  postSerpTasks,
  pruneExternalApiCalls,
} from '../src'
import { countingProviders, db, extractor, seedBrand } from './fixtures'

describe('classifyApiError（待っても直らないエラーか）', () => {
  it.each([
    ['openai', 429, 'insufficient_quota', 'permanent'],
    ['openai', 401, 'invalid_api_key', 'permanent'],
    ['openai', 429, 'rate_limit_exceeded', 'transient'],
    ['openai', 500, null, 'transient'],
    ['openai', null, null, 'transient'],
    ['gemini', 403, 'PERMISSION_DENIED', 'permanent'],
    ['gemini', 400, 'API_KEY_INVALID', 'permanent'],
    ['gemini', 429, 'RESOURCE_EXHAUSTED', 'transient'],
    ['dataforseo', 402, null, 'permanent'],
    ['dataforseo', null, '40210', 'permanent'],
    ['dataforseo', null, '40200', 'permanent'],
    ['dataforseo', null, '40202', 'transient'],
    ['dataforseo', 500, null, 'transient'],
  ] as const)('%s の HTTP %s・コード %s は %s', (api, httpStatus, errorCode, expected) => {
    expect(classifyApiError(api, { httpStatus, errorCode })).toBe(expected)
  })
})

async function seedOrganization() {
  const [org] = await db
    .insert(organization)
    .values({ name: 'Health', slug: `health-${crypto.randomUUID()}`, createdAt: new Date() })
    .returning()
  return org!.id
}

describe('getApiHealth（直近 24 時間の外部 API の状態）', () => {
  it('呼び出しの記録から、24 時間の中の呼んだ数・エラーの数・待っても直らないエラーの数・最後のエラーを出す', async () => {
    // ほかのテストの行と混ざらないよう、遠い未来の時刻を「今」にする
    const now = new Date('2032-03-10T12:00:00Z')
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000)
    const organizationId = await seedOrganization()
    const call = (
      api: 'openai' | 'dataforseo',
      at: Date,
      failure?: { httpStatus?: number; errorCode?: string; error: string },
    ) => ({
      api,
      organizationId,
      calledAt: at,
      succeeded: failure === undefined,
      httpStatus: failure?.httpStatus ?? null,
      errorCode: failure?.errorCode ?? null,
      error: failure?.error ?? null,
    })
    await db.insert(externalApiCall).values([
      call('openai', hoursAgo(1)),
      call('openai', hoursAgo(2), {
        httpStatus: 429,
        errorCode: 'insufficient_quota',
        error: 'HTTP 429 insufficient_quota: quota',
      }),
      call('openai', hoursAgo(3), { httpStatus: 500, error: 'HTTP 500: server error' }),
      // 24 時間より前は数えない
      call('openai', hoursAgo(25), { httpStatus: 401, error: 'HTTP 401: old' }),
      call('dataforseo', hoursAgo(1), {
        errorCode: '40210',
        error: '検索を頼めませんでした：DataForSEO: insufficient funds.（コード 40210）',
      }),
    ])

    const health = await getApiHealth(db, now)
    const openai = health.find((h) => h.api === 'openai')
    const dataforseo = health.find((h) => h.api === 'dataforseo')
    const gemini = health.find((h) => h.api === 'gemini')

    expect(openai).toMatchObject({ total: 3, errors: 2, permanentErrors: 1 })
    expect(openai?.errorRate).toBeCloseTo(2 / 3)
    expect(openai?.lastError).toMatchObject({ kind: 'permanent', at: hoursAgo(2) })
    expect(dataforseo).toMatchObject({ total: 1, errors: 1, permanentErrors: 1, errorRate: 1 })
    expect(dataforseo?.lastError?.message).toContain('40210')
    expect(gemini).toMatchObject({ total: 0, errors: 0, errorRate: null, lastError: null })
  })
})

describe('pruneExternalApiCalls（古い記録を消す）', () => {
  it('30 日より前の記録だけを消す', async () => {
    const now = new Date('2032-06-30T00:00:00Z')
    const organizationId = await seedOrganization()
    const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000)
    await db.insert(externalApiCall).values(
      [31, 29].map((d) => ({
        api: 'gemini' as const,
        organizationId,
        calledAt: daysAgo(d),
        succeeded: true,
      })),
    )

    await pruneExternalApiCalls(db, now)

    const rows = await db
      .select({ calledAt: externalApiCall.calledAt })
      .from(externalApiCall)
      .where(eq(externalApiCall.organizationId, organizationId))
    expect(rows).toEqual([{ calledAt: daysAgo(29) }])
  })
})

/** その組織の呼び出しの記録 */
const callsOf = (organizationId: string) =>
  db
    .select()
    .from(externalApiCall)
    .where(eq(externalApiCall.organizationId, organizationId))
    .orderBy(externalApiCall.calledAt)

describe('外部 API を呼ぶたびに、結果を記録する', () => {
  it('本物の AI の回答：失敗はステータスとコード付きで残り、あとで回答を聞き直して上書きしても消えない', async () => {
    const { brand } = await seedBrand({ prompts: ['質問'], samplesPerPrompt: 1 })
    const quota = new APICallError({
      message: 'You exceeded your current quota',
      url: 'https://api.openai.com',
      requestBodyValues: {},
      statusCode: 429,
      responseBody: JSON.stringify({ error: { code: 'insufficient_quota' } }),
      isRetryable: false,
    })
    const failing: AnswerProvider = {
      ...createFakeProvider('openai'),
      model: DEFAULT_OPENAI_MODEL,
      ask: async () => {
        throw quota
      },
    }
    const { providers } = countingProviders({ openai: failing })
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual' })
      .returning()
    await executeRun({ db, providers, extractor, mode: 'live' }, created!.id)
    // 聞き直して成功したのと同じように、失敗した回答を上書きする
    await db
      .update(response)
      .set({ status: 'succeeded', answerText: '回答', error: null })
      .where(eq(response.runId, created!.id))

    const calls = await callsOf(brand.organizationId)
    expect(calls).toHaveLength(2)
    expect(calls.find((c) => c.api === 'openai')).toMatchObject({
      succeeded: false,
      httpStatus: 429,
      errorCode: 'insufficient_quota',
    })
    expect(calls.find((c) => c.api === 'gemini')).toMatchObject({ succeeded: true })
  })

  it('フェイクの AI の回答は記録しない', async () => {
    const { brand } = await seedBrand({ prompts: ['質問'], samplesPerPrompt: 1 })
    const { providers } = countingProviders()
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual' })
      .returning()
    await executeRun({ db, providers, extractor, mode: 'fake' }, created!.id)
    expect(await callsOf(brand.organizationId)).toEqual([])
  })

  it('本物の DataForSEO：頼むのに失敗したらコード付きで、結果を取りに行ったら成功として残す', async () => {
    const { brand, prompts } = await seedBrand({
      prompts: [],
      keywords: ['検索語 記録1', '検索語 記録2'],
    })
    const promptIds = prompts.map((p) => p.id)
    const [failKeyword] = prompts.map((p) => p.text)
    const fake = createFakeSerpProvider()
    const provider: SerpProvider = {
      ...fake,
      mode: 'live',
      postTask: async (input) => {
        if (input.keyword === failKeyword) {
          throw new SerpApiError('DataForSEO: insufficient funds.', 40210, 'request')
        }
        return { taskId: `live-${input.keyword}`, costUsd: 0.0012 }
      },
      fetchTask: (input) => fake.fetchTask({ ...input, taskId: 'fake' }),
    }
    const deps = {
      db,
      serp: { modeFor: () => 'live' as const, providerFor: () => provider },
      extractorFor: () => extractor,
    }
    const date = '2031-08-01'
    await claimSerpTasks(
      db,
      date,
      promptIds.map((promptId) => ({ promptId, mode: 'live' as const })),
    )
    await postSerpTasks(deps, date, { budgetMs: Number.POSITIVE_INFINITY, promptIds })
    await collectSerpResults(deps, date, { budgetMs: Number.POSITIVE_INFINITY, promptIds })

    const calls = await callsOf(brand.organizationId)
    expect(calls.map((c) => [c.api, c.succeeded, c.errorCode])).toEqual(
      expect.arrayContaining([
        ['dataforseo', false, '40210'],
        ['dataforseo', true, null],
        ['dataforseo', true, null],
      ]),
    )
    expect(calls).toHaveLength(3)
    const [saved] = await db
      .select()
      .from(serpResult)
      .where(and(eq(serpResult.searchedOn, date), eq(serpResult.promptId, promptIds[0]!)))
    expect(saved?.status).toBe('failed')
  })
})
