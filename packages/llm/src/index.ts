import { createOpenAI } from '@ai-sdk/openai'
import { createLlmExtractor } from './extract/llm'
import { createRuleBasedExtractor } from './extract/rule-based'
import type { Extractor } from './extract/types'
import { createLlmPolicyWith, type LiveGrants, type LlmPolicy } from './policy'
import { createFakeProvider } from './providers/fake'
import { createGeminiProvider } from './providers/gemini'
import { createOpenAIProvider } from './providers/openai'
import type { AnswerProvider, ProviderId } from './types'

export {
  buildExtractionPrompt,
  buildLlmExtractionResult,
  createLlmExtractor,
  type LlmExtraction,
  llmExtractionSchema,
  reconcile,
} from './extract/llm'
export { createRuleBasedExtractor, extractByRules, normalize } from './extract/rule-based'
export {
  EXTRACTION_SCHEMA_VERSION,
  type ExtractedMention,
  type ExtractInput,
  type ExtractionLlmCall,
  type ExtractionResult,
  type Extractor,
} from './extract/types'
export {
  createLlmPolicyWith,
  isLiveOrganizationAllowed,
  type LiveGrants,
  type LlmMode,
  type LlmPolicy,
  liveModeBySwitch,
  liveModeFor,
} from './policy'
export {
  estimateCostUsd,
  extractionCostUsd,
  GEMINI_FREE_SEARCHES_PER_MONTH,
  hasFreeSearchTier,
  pricingModelName,
  typicalAnswerCostUsd,
  typicalExtractionCostUsd,
} from './pricing'
export {
  describeProviderError,
  type ProviderErrorDetails,
  providerErrorDetails,
} from './provider-error'
export {
  createFakeProvider,
  DEMO_MODEL_PREFIX,
  FAKE_MODEL_PREFIX,
  isFakeModel,
} from './providers/fake'
export { createGeminiProvider, DEFAULT_GEMINI_MODEL } from './providers/gemini'
export { createOpenAIProvider, DEFAULT_OPENAI_MODEL } from './providers/openai'
export type { AnswerProvider, AskInput, AskResult, ProviderId, Source } from './types'

export type Providers = Record<ProviderId, AnswerProvider>

/**
 * 環境変数からプロバイダーをそろえる。
 * LLM_MODE=live のときだけ本物の API を叩く（それ以外はフェイク。うっかり課金されないように）。
 */
export function createProvidersFromEnv(env: Record<string, string | undefined>): Providers {
  if (env.LLM_MODE !== 'live') {
    return { openai: createFakeProvider('openai'), gemini: createFakeProvider('gemini') }
  }
  const openaiKey = env.OPENAI_API_KEY
  const geminiKey = env.GOOGLE_GENERATIVE_AI_API_KEY
  if (!openaiKey || !geminiKey) {
    throw new Error(
      'LLM_MODE=live には OPENAI_API_KEY と GOOGLE_GENERATIVE_AI_API_KEY の両方が必要です',
    )
  }
  return {
    openai: createOpenAIProvider({ apiKey: openaiKey, model: env.OPENAI_MODEL || undefined }),
    gemini: createGeminiProvider({ apiKey: geminiKey, model: env.GEMINI_MODEL || undefined }),
  }
}

export const DEFAULT_EXTRACTOR_MODEL = 'gpt-5.4-mini'

/** 抽出に使うモデル。EXTRACTOR_MODEL がなければ既定値（本番と評価 CLI で同じにする） */
export function extractorModelFromEnv(env: Record<string, string | undefined>): string {
  return env.EXTRACTOR_MODEL || DEFAULT_EXTRACTOR_MODEL
}

/** 抽出器。LLM_MODE=live なら LLM、それ以外はルールベース（費用ゼロ） */
export function createExtractorFromEnv(env: Record<string, string | undefined>): Extractor {
  if (env.LLM_MODE !== 'live') return createRuleBasedExtractor()
  const apiKey = env.OPENAI_API_KEY
  if (!apiKey) throw new Error('LLM_MODE=live には OPENAI_API_KEY が必要です')
  const modelId = extractorModelFromEnv(env)
  const openai = createOpenAI({ apiKey })
  return createLlmExtractor({ model: openai.responses(modelId), modelId })
}

/**
 * 組織ごとに本物の AI とフェイクを使い分ける（runner / jobs / web から使う）。
 * LLM_MODE=live でも、管理者の画面で本物にしていない（grants にない）、かつ LIVE_ORGANIZATION_IDS にもない組織は
 * フェイクで計測する。grants はその時点の DB の許可（呼ぶ側がステップ・リクエストの最初に読んで渡す）
 */
export function createLlmPolicy(
  env: Record<string, string | undefined>,
  grants?: LiveGrants,
): LlmPolicy<Providers> {
  return createLlmPolicyWith(
    env,
    (mode) => {
      const modeEnv = { ...env, LLM_MODE: mode }
      return {
        providers: createProvidersFromEnv(modeEnv),
        extractor: createExtractorFromEnv(modeEnv),
      }
    },
    grants,
  )
}
