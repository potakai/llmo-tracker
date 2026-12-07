import { APICallError, RetryError } from 'ai'
import { describe, expect, it } from 'vitest'
import { describeProviderError, providerErrorDetails } from '../src'

const apiError = (statusCode: number, body: unknown, message: string) =>
  new APICallError({
    message,
    url: 'https://api.example.com',
    requestBodyValues: {},
    statusCode,
    responseBody: JSON.stringify(body),
    isRetryable: statusCode === 429,
  })

describe('describeProviderError（保存するエラーの文言）', () => {
  it('OpenAI の残高切れは、ステータスとコード（insufficient_quota）を頭に付ける', () => {
    const error = apiError(
      429,
      {
        error: {
          message: 'You exceeded your current quota',
          type: 'insufficient_quota',
          code: 'insufficient_quota',
        },
      },
      'You exceeded your current quota',
    )
    expect(describeProviderError(error)).toBe(
      'HTTP 429 insufficient_quota: You exceeded your current quota',
    )
  })

  it('リトライを使い切ったエラーは、最後のエラーで決める', () => {
    const last = apiError(429, { error: { code: 'insufficient_quota' } }, 'quota')
    const error = new RetryError({
      message: 'Failed after 3 attempts',
      reason: 'maxRetriesExceeded',
      errors: [last, last, last],
    })
    expect(describeProviderError(error)).toBe('HTTP 429 insufficient_quota: quota')
  })

  it('Gemini は status（PERMISSION_DENIED など）をコードとして使う', () => {
    const error = apiError(403, { error: { code: 403, status: 'PERMISSION_DENIED' } }, 'denied')
    expect(describeProviderError(error)).toBe('HTTP 403 PERMISSION_DENIED: denied')
  })

  it('API のエラーでなければ、message をそのまま使う', () => {
    expect(describeProviderError(new Error('The operation was aborted'))).toBe(
      'The operation was aborted',
    )
    expect(describeProviderError('x'.repeat(2000))).toHaveLength(1000)
  })
})

describe('providerErrorDetails（呼び出しの記録に残す、ステータスとコード）', () => {
  it('HTTP のステータスと API のエラーコードを分けて返す。リトライを使い切ったエラーは最後のエラーで決める', () => {
    const last = apiError(429, { error: { code: 'insufficient_quota' } }, 'quota')
    const error = new RetryError({
      message: 'Failed after 3 attempts',
      reason: 'maxRetriesExceeded',
      errors: [last],
    })
    expect(providerErrorDetails(error)).toEqual({
      httpStatus: 429,
      errorCode: 'insufficient_quota',
      message: 'HTTP 429 insufficient_quota: quota',
    })
  })

  it('API のエラーでなければ、ステータスとコードは null', () => {
    expect(providerErrorDetails(new Error('aborted'))).toEqual({
      httpStatus: null,
      errorCode: null,
      message: 'aborted',
    })
  })
})
