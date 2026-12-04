import { APICallError, RetryError } from 'ai'

const MAX_MESSAGE_LENGTH = 1000

/**
 * AI の呼び出しの失敗を、保存する文言にする。HTTP のステータスと API のエラーコードを先頭に付ける
 * （例：「HTTP 429 insufficient_quota: You exceeded your current quota...」）。
 *
 * AI SDK のエラーの message には、ステータスやコード（OpenAI の insufficient_quota など）が入らないので、
 * そのまま保存すると、あとから「待っても直らないエラー（残高切れ・認証の失敗）」を見分けられない。
 * リトライを使い切ったエラー（RetryError）は、最後のエラーを見る
 */
export function describeProviderError(error: unknown): string {
  return providerErrorDetails(error).message
}

/** AI の呼び出しの失敗の中身。外部 API の呼び出しの記録（external_api_call）に、ステータスとコードを分けて残す */
export type ProviderErrorDetails = {
  /** HTTP のステータス。API のエラーでなければ（タイムアウト・通信のエラーなど）null */
  httpStatus: number | null
  /** API のエラーコード（OpenAI の insufficient_quota、Gemini の PERMISSION_DENIED など）。取れなければ null */
  errorCode: string | null
  /** 保存する文言（describeProviderError と同じ） */
  message: string
}

/** AI の呼び出しの失敗から、HTTP のステータス・API のエラーコード・保存する文言を取り出す */
export function providerErrorDetails(error: unknown): ProviderErrorDetails {
  const last = RetryError.isInstance(error) ? error.lastError : error
  if (APICallError.isInstance(last)) {
    const errorCode = apiErrorCode(last.data) ?? apiErrorCode(parseJson(last.responseBody))
    const httpStatus = last.statusCode ?? null
    const prefix = [httpStatus ? `HTTP ${httpStatus}` : null, errorCode].filter(Boolean).join(' ')
    return {
      httpStatus,
      errorCode,
      message: truncate(prefix ? `${prefix}: ${last.message}` : last.message),
    }
  }
  return {
    httpStatus: null,
    errorCode: null,
    message: truncate(error instanceof Error ? error.message : String(error)),
  }
}

/**
 * API が返したエラーの本文から、エラーコードを取り出す。
 * - OpenAI：{ error: { code: 'insufficient_quota', type: ... } }
 * - Gemini：{ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }
 */
export function apiErrorCode(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('error' in body)) return null
  const inner = (body as { error: unknown }).error
  if (typeof inner !== 'object' || inner === null) return null
  const { code, status, type } = inner as Record<string, unknown>
  for (const value of [code, status, type]) {
    if (typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value)) return value
  }
  return null
}

function parseJson(text: string | undefined): unknown {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function truncate(message: string): string {
  return message.slice(0, MAX_MESSAGE_LENGTH)
}
