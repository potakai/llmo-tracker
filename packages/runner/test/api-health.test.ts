import { response, run, serpResult } from '@llmo/db'
import { describe, expect, it } from 'vitest'
import { classifyApiError, getApiHealth } from '../src'
import { db, seedBrand } from './fixtures'

describe('classifyApiError（待っても直らないエラーか）', () => {
  it.each([
    ['openai', 'HTTP 429 insufficient_quota: You exceeded your current quota', 'permanent'],
    ['openai', 'HTTP 401 invalid_api_key: Incorrect API key provided', 'permanent'],
    ['openai', 'HTTP 429 rate_limit_exceeded: Rate limit reached', 'transient'],
    ['openai', 'HTTP 500: The server had an error', 'transient'],
    ['openai', 'The operation was aborted due to timeout', 'transient'],
    ['gemini', 'HTTP 403 PERMISSION_DENIED: API key not valid', 'permanent'],
    ['gemini', 'HTTP 429 RESOURCE_EXHAUSTED: Resource has been exhausted', 'transient'],
    ['dataforseo', '検索を頼めませんでした：DataForSEO が HTTP 402 を返しました', 'permanent'],
    [
      'dataforseo',
      '検索を頼めませんでした：DataForSEO: insufficient funds.（コード 40210）',
      'permanent',
    ],
    [
      'dataforseo',
      '検索を頼めませんでした：DataForSEO: payment required.（コード 40200）',
      'permanent',
    ],
    [
      'dataforseo',
      '検索を頼めませんでした：DataForSEO: the rate-limit per minute has been exceeded.（コード 40202）',
      'transient',
    ],
    [
      'dataforseo',
      '検索の結果を取得できませんでした：DataForSEO が HTTP 500 を返しました',
      'transient',
    ],
  ] as const)('%s「%s」は %s', (api, message, expected) => {
    expect(classifyApiError(api, message)).toBe(expected)
  })
})

describe('getApiHealth（直近 24 時間の外部 API の状態）', () => {
  it('本物の呼び出しだけを、24 時間の中で数え、最後のエラーと待っても直らないエラーの数を出す', async () => {
    // ほかのテストの行と混ざらないよう、遠い未来の時刻を「今」にする
    const now = new Date('2032-03-10T12:00:00Z')
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000)
    const { brand, prompts } = await seedBrand({ prompts: ['質問'], keywords: ['検索語 状態'] })
    const promptId = prompts[0]!.id
    const keywordId = prompts.find((p) => p.kind === 'keyword')!.id
    const [r] = await db.insert(run).values({ brandId: brand.id, trigger: 'manual' }).returning()
    const answer = (
      sampleIndex: number,
      at: Date,
      error: string | null,
      model = 'gpt-5.4-mini',
    ) => ({
      runId: r!.id,
      promptId,
      provider: 'openai' as const,
      model,
      sampleIndex,
      status: error ? ('failed' as const) : ('succeeded' as const),
      answerText: error ? null : '回答',
      error,
      createdAt: at,
    })
    await db.insert(response).values([
      answer(0, hoursAgo(1), null),
      answer(1, hoursAgo(2), 'HTTP 429 insufficient_quota: You exceeded your current quota'),
      answer(2, hoursAgo(3), 'HTTP 500: server error'),
      // 24 時間より前は数えない
      answer(3, hoursAgo(25), 'HTTP 429 insufficient_quota: old'),
      // フェイクの回答は数えない
      answer(4, hoursAgo(1), 'fake failure', 'fake-openai'),
    ])
    await db.insert(serpResult).values([
      {
        promptId: keywordId,
        searchedOn: '2032-03-10',
        mode: 'live',
        status: 'failed',
        error: '検索を頼めませんでした：DataForSEO: insufficient funds.（コード 40210）',
        postAttemptedAt: hoursAgo(1),
        updatedAt: hoursAgo(1),
      },
      // 上限で頼まなかった行は、API のエラーではない
      {
        promptId: keywordId,
        searchedOn: '2032-03-09',
        mode: 'live',
        status: 'failed',
        error: '月の費用の上限に達したため、今日の計測をしませんでした',
        updatedAt: hoursAgo(2),
      },
    ])

    const health = await getApiHealth(db, now)
    const openai = health.find((h) => h.api === 'openai')
    const dataforseo = health.find((h) => h.api === 'dataforseo')

    expect(openai).toMatchObject({ total: 3, errors: 2, permanentErrors: 1 })
    expect(openai?.errorRate).toBeCloseTo(2 / 3)
    expect(openai?.lastError).toMatchObject({ kind: 'permanent', at: hoursAgo(2) })
    expect(dataforseo).toMatchObject({ total: 1, errors: 1, permanentErrors: 1, errorRate: 1 })
    expect(dataforseo?.lastError?.message).toContain('40210')
  })
})
