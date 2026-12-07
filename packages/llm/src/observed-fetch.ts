import { apiErrorCode } from './provider-error'

/** 記録する AI の API */
export type ObservedApi = 'openai' | 'gemini'

/** AI の API への、実際のリクエスト 1 回の結果 */
export type ObservedApiCall = {
  api: ObservedApi
  succeeded: boolean
  /** 応答の HTTP のステータス（応答が返らなければ null） */
  httpStatus: number | null
  /** 失敗の応答の本文にあった API のエラーコード（OpenAI の insufficient_quota など） */
  errorCode: string | null
  /** 失敗したときの文言（「HTTP 429 insufficient_quota: ...」の形。describeProviderError とそろえる） */
  error: string | null
}

export type ApiCallObserver = (call: ObservedApiCall) => void | Promise<void>

const MAX_ERROR_LENGTH = 1000

/**
 * AI の SDK に渡す fetch。実際のリクエストを 1 回送るたびに、結果を observe に渡す。
 * SDK の再試行（429 のあとの成功など）も 1 回ずつ見える（SDK の外側で記録すると、最後の結果しか残らない）。
 * 失敗の応答の本文は複製して読むので、SDK の処理は変えない。応答が返らない（通信のエラー・中断）ときも記録して投げ直す
 */
export function createObservedFetch(
  api: ObservedApi,
  observe: ApiCallObserver,
  base: typeof fetch = globalThis.fetch,
): typeof fetch {
  return async (input, init) => {
    let res: Response
    try {
      res = await base(input, init)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await observe({
        api,
        succeeded: false,
        httpStatus: null,
        errorCode: null,
        error: message.slice(0, MAX_ERROR_LENGTH),
      })
      throw error
    }
    if (res.ok) {
      await observe({ api, succeeded: true, httpStatus: res.status, errorCode: null, error: null })
      return res
    }
    await observe({ api, succeeded: false, httpStatus: res.status, ...(await failureOf(res)) })
    return res
  }
}

/** 失敗の応答から、エラーコードと文言を取り出す（本文は複製して読む） */
async function failureOf(res: Response): Promise<{ errorCode: string | null; error: string }> {
  const text = await res
    .clone()
    .text()
    .catch(() => '')
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {
    // JSON でなければ、本文をそのまま文言にする
  }
  const errorCode = apiErrorCode(body)
  const detail = errorMessageOf(body) ?? (text || res.statusText)
  const prefix = [`HTTP ${res.status}`, errorCode].filter(Boolean).join(' ')
  return { errorCode, error: `${prefix}: ${detail}`.slice(0, MAX_ERROR_LENGTH) }
}

function errorMessageOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('error' in body)) return null
  const inner = (body as { error: unknown }).error
  if (typeof inner !== 'object' || inner === null) return null
  const { message } = inner as { message?: unknown }
  return typeof message === 'string' ? message : null
}
