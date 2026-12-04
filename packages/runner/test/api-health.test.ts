import { externalApiCall, organization, response, run, serpResult } from '@llmo/db'
import { createLlmPolicy } from '@llmo/llm'
import { createFakeSerpProvider, SerpApiError, type SerpProvider } from '@llmo/serp'
import { type FetchedResource, SiteFetchError, type SiteFetcher } from '@llmo/site'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import {
  claimSerpTasks,
  classifyApiError,
  collectSerpResults,
  createManualSiteAudit,
  executeRun,
  executeSiteAudit,
  getApiHealth,
  postSerpTasks,
  pruneExternalApiCalls,
  recordExternalApiCall,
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
    ['site', 403, null, 'permanent'],
    ['site', 503, null, 'transient'],
    ['site', null, 'timeout', 'transient'],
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

/** OpenAI の Responses API の、テキストだけの応答 */
const openaiOk = () =>
  Response.json({
    id: 'resp_1',
    created_at: 1_790_000_000,
    model: 'gpt-5.4-mini',
    output: [
      {
        type: 'message',
        role: 'assistant',
        id: 'msg_1',
        content: [{ type: 'output_text', text: '◯◯会計がおすすめです', annotations: [] }],
      },
    ],
    usage: { input_tokens: 10, output_tokens: 5 },
  })

const geminiOk = () =>
  Response.json({
    candidates: [{ content: { role: 'model', parts: [{ text: '回答' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  })

/** 残高切れの 429（待ち時間 0 で、SDK がすぐ再試行する） */
const quota429 = () =>
  Response.json(
    { error: { message: 'quota', type: 'insufficient_quota', code: 'insufficient_quota' } },
    { status: 429, headers: { 'retry-after-ms': '0' } },
  )

describe('外部 API を呼ぶたびに、結果を記録する', () => {
  it('本物の AI：SDK の再試行の 1 回ごとに記録し（429 → 成功で 2 件）、あとで回答を上書きしても消えない', async () => {
    const { brand } = await seedBrand({ prompts: ['質問'], samplesPerPrompt: 1 })
    const organizationId = brand.organizationId
    let openaiAnswers = 0
    // 本物のプロバイダー（AI SDK）に、作り物の応答を返す fetch を渡す
    const policy = createLlmPolicy(
      {
        LLM_MODE: 'live',
        OPENAI_API_KEY: 'test',
        GOOGLE_GENERATIVE_AI_API_KEY: 'test',
        LIVE_ORGANIZATION_IDS: organizationId,
      },
      undefined,
      {
        onApiCall: (call) => recordExternalApiCall(db, call),
        fetch: async (input, init) => {
          const url = String(input instanceof Request ? input.url : input)
          if (!url.includes('openai')) return geminiOk()
          // 回答（web_search のツール付き）の 1 回目だけ、残高切れの 429 を返す
          const isAnswer = String(init?.body ?? '').includes('web_search')
          if (isAnswer && openaiAnswers++ === 0) return quota429()
          return openaiOk()
        },
      },
    )
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual' })
      .returning()

    await executeRun({ db, llmFor: policy.llmFor }, created!.id)
    // 失敗した回答があったとしても、聞き直して成功したのと同じように上書きする
    await db
      .update(response)
      .set({ status: 'succeeded', answerText: '回答', error: null })
      .where(eq(response.runId, created!.id))

    const calls = await callsOf(organizationId)
    const answerCalls = calls.filter((c) => c.api === 'openai')
    // OpenAI：回答の 429 と成功、抽出 2 回（回答 2 件の分析）
    expect(answerCalls.map((c) => [c.succeeded, c.httpStatus, c.errorCode])).toEqual([
      [false, 429, 'insufficient_quota'],
      [true, 200, null],
      [true, 200, null],
      [true, 200, null],
    ])
    expect(calls.filter((c) => c.api === 'gemini')).toHaveLength(1)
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

describe('DataForSEO：頼んだ結果と、保存の結果を分けて記録する', () => {
  it('頼むのに成功して保存に失敗したときは、API の成功として記録し、失敗としては記録しない', async () => {
    const { brand, prompts } = await seedBrand({ prompts: [], keywords: ['検索語 保存の失敗'] })
    const promptIds = prompts.map((p) => p.id)
    const provider: SerpProvider = {
      ...createFakeSerpProvider(),
      mode: 'live',
      // numeric(10,6) に入らない費用：保存（UPDATE）だけが失敗する
      postTask: async (input) => ({ taskId: `live-${input.keyword}`, costUsd: 1e10 }),
    }
    const deps = {
      db,
      serp: { modeFor: () => 'live' as const, providerFor: () => provider },
      extractorFor: () => extractor,
    }
    const date = '2031-08-02'
    await claimSerpTasks(
      db,
      date,
      promptIds.map((promptId) => ({ promptId, mode: 'live' as const })),
    )

    await postSerpTasks(deps, date, { budgetMs: Number.POSITIVE_INFINITY, promptIds })

    const calls = await callsOf(brand.organizationId)
    expect(calls.map((c) => [c.api, c.succeeded])).toEqual([['dataforseo', true]])
    const [saved] = await db
      .select()
      .from(serpResult)
      .where(and(eq(serpResult.searchedOn, date), eq(serpResult.promptId, promptIds[0]!)))
    expect(saved?.status).toBe('failed')
    expect(saved?.error).toContain('保存')
  })
})

describe('getApiHealth は API ごとに集計する', () => {
  it('ほかの API の新しい失敗がたくさんあっても、API ごとの最後のエラーと、待っても直らないエラーの数が出る', async () => {
    const now = new Date('2033-01-10T12:00:00Z')
    const organizationId = await seedOrganization()
    const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000)
    // Gemini の待っても直らない失敗（古いほう）
    await db.insert(externalApiCall).values({
      api: 'gemini',
      organizationId,
      calledAt: minutesAgo(600),
      succeeded: false,
      httpStatus: 403,
      errorCode: 'PERMISSION_DENIED',
      error: 'HTTP 403 PERMISSION_DENIED: denied',
    })
    // それより新しい OpenAI の失敗を 5,001 件
    await db.insert(externalApiCall).values(
      Array.from({ length: 5_001 }, (_, i) => ({
        api: 'openai' as const,
        organizationId,
        calledAt: minutesAgo(1 + (i % 500)),
        succeeded: false,
        httpStatus: 401,
        error: 'HTTP 401: invalid',
      })),
    )

    const health = await getApiHealth(db, now)

    expect(health.find((h) => h.api === 'gemini')).toMatchObject({
      errors: 1,
      permanentErrors: 1,
      lastError: { kind: 'permanent', at: minutesAgo(600) },
    })
    expect(health.find((h) => h.api === 'openai')).toMatchObject({
      errors: 5_001,
      permanentErrors: 5_001,
    })
  })
})

describe('サイト診断の、サイトの取得も記録する', () => {
  it('robots.txt とページの取得を、成功も失敗も記録する。robots.txt で止めて送らなかったものは記録しない', async () => {
    const { brand } = await seedBrand()
    const origin = 'https://maru.example.com'
    const pages: Record<string, Partial<FetchedResource> | Error> = {
      [`${origin}/robots.txt`]: { body: 'User-agent: *\nDisallow: /private' },
      [`${origin}/llms.txt`]: { status: 404 },
      [`${origin}/sitemap.xml`]: {
        body: `<urlset><url><loc>${origin}/a</loc></url><url><loc>${origin}/slow</loc></url><url><loc>${origin}/private</loc></url></urlset>`,
        contentType: 'application/xml',
      },
      [`${origin}/a`]: { body: '<title>a</title>' },
      [`${origin}/slow`]: new SiteFetchError('timeout'),
    }
    const requested: string[] = []
    const live: SiteFetcher = {
      mode: 'live',
      async fetch(url, options) {
        await options?.beforeRequest?.(new URL(url))
        requested.push(url)
        const page = pages[url] ?? { status: 404 }
        if (page instanceof Error) throw page
        return {
          url,
          status: 200,
          contentType: 'text/html',
          xRobotsTag: null,
          body: '',
          ...page,
        }
      },
    }
    const audit = await createManualSiteAudit(db, {
      brandId: brand.id,
      domain: 'maru.example.com',
      mode: 'live',
      date: '2031-07-01',
    })

    await executeSiteAudit(
      { db, fetcherFor: () => live, modeFor: () => 'live', sleep: async () => {} },
      audit.id,
    )

    const calls = (await callsOf(brand.organizationId)).filter((c) => c.api === 'site')
    expect(requested).not.toContain(`${origin}/private`)
    expect(calls).toHaveLength(requested.length)
    expect(calls.filter((c) => !c.succeeded).map((c) => c.errorCode)).toEqual(['timeout'])
  })
})
