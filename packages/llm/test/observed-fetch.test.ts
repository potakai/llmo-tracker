import { describe, expect, it } from 'vitest'
import {
  createGeminiProvider,
  createLlmPolicy,
  createObservedFetch,
  createOpenAIProvider,
  type ObservedApiCall,
} from '../src'

const ORG = '01900000-0000-7000-8000-00000000000a'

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
        content: [{ type: 'output_text', text: '回答', annotations: [] }],
      },
    ],
    usage: { input_tokens: 10, output_tokens: 5 },
  })

/** Gemini の応答 */
const geminiOk = () =>
  Response.json({
    candidates: [{ content: { role: 'model', parts: [{ text: '回答' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  })

/** 残高切れの 429（待ち時間 0 で、SDK がすぐ再試行する） */
const quota429 = () =>
  Response.json(
    {
      error: {
        message: 'You exceeded your current quota',
        type: 'insufficient_quota',
        code: 'insufficient_quota',
      },
    },
    { status: 429, headers: { 'retry-after-ms': '0' } },
  )

/** 決めた順に応答を返す fetch */
function scriptedFetch(responses: (() => Response)[]): typeof fetch {
  let index = 0
  return async () => {
    const next = responses[Math.min(index, responses.length - 1)]
    index += 1
    if (!next) throw new Error('応答がありません')
    return next()
  }
}

describe('createObservedFetch（実際のリクエストの 1 回ごとの記録）', () => {
  it('OpenAI：SDK の再試行の 1 回ごとに記録する（429 → 成功で 2 件）', async () => {
    const calls: ObservedApiCall[] = []
    const provider = createOpenAIProvider({
      apiKey: 'test',
      fetch: createObservedFetch(
        'openai',
        (call) => {
          calls.push(call)
        },
        scriptedFetch([quota429, openaiOk]),
      ),
    })

    const result = await provider.ask({ prompt: '質問' })

    expect(result.text).toBe('回答')
    expect(calls).toEqual([
      {
        api: 'openai',
        succeeded: false,
        httpStatus: 429,
        errorCode: 'insufficient_quota',
        error: 'HTTP 429 insufficient_quota: You exceeded your current quota',
      },
      { api: 'openai', succeeded: true, httpStatus: 200, errorCode: null, error: null },
    ])
  })

  it('Gemini：成功も記録する', async () => {
    const calls: ObservedApiCall[] = []
    const provider = createGeminiProvider({
      apiKey: 'test',
      fetch: createObservedFetch(
        'gemini',
        (call) => {
          calls.push(call)
        },
        scriptedFetch([geminiOk]),
      ),
    })
    await provider.ask({ prompt: '質問' })
    expect(calls).toEqual([
      { api: 'gemini', succeeded: true, httpStatus: 200, errorCode: null, error: null },
    ])
  })

  it('通信のエラー（応答が返らない）も、失敗として記録して投げ直す', async () => {
    const calls: ObservedApiCall[] = []
    const observed = createObservedFetch(
      'openai',
      (call) => {
        calls.push(call)
      },
      async () => {
        throw new Error('接続できません')
      },
    )
    await expect(observed('https://api.openai.com/v1/responses')).rejects.toThrow('接続できません')
    expect(calls).toEqual([
      {
        api: 'openai',
        succeeded: false,
        httpStatus: null,
        errorCode: null,
        error: '接続できません',
      },
    ])
  })
})

describe('createLlmPolicy の記録（組織ごと）', () => {
  it('本物の組織の回答と抽出のリクエストを、その組織の ID を付けて記録する。フェイクの組織は記録しない', async () => {
    const calls: (ObservedApiCall & { organizationId: string })[] = []
    const policy = createLlmPolicy(
      {
        LLM_MODE: 'live',
        OPENAI_API_KEY: 'test',
        GOOGLE_GENERATIVE_AI_API_KEY: 'test',
        LIVE_ORGANIZATION_IDS: ORG,
      },
      undefined,
      {
        onApiCall: (call) => {
          calls.push(call)
        },
        fetch: async (input) =>
          String(input instanceof Request ? input.url : input).includes('openai')
            ? openaiOk()
            : geminiOk(),
      },
    )

    const live = policy.llmFor(ORG)
    await live.providers.openai.ask({ prompt: '質問' })
    await live.providers.gemini.ask({ prompt: '質問' })
    await live.extractor.extract({
      answerText: '回答',
      brand: { name: '◯◯会計', aliases: [] },
      competitors: [],
    })
    await policy.llmFor('another-org').providers.openai.ask({ prompt: '質問' })

    expect(calls.map((c) => [c.api, c.organizationId, c.succeeded])).toEqual([
      ['openai', ORG, true],
      ['gemini', ORG, true],
      ['openai', ORG, true],
    ])
  })
})
