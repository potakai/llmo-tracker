import type { ProviderErrorDetails } from '../provider-error'

/**
 * 抽出の仕様が変わったら上げる。analysis.schema_version に保存し、
 * 古い版で抽出した回答だけを再分析できるようにする。
 */
export const EXTRACTION_SCHEMA_VERSION = 2

export type ExtractInput = {
  answerText: string
  brand: { name: string; aliases: string[] }
  competitors: { id: string; name: string; aliases: string[] }[]
  /** これが中断されたら抽出を打ち切る（LLM の抽出器はルールベースに切り替える） */
  abortSignal?: AbortSignal
}

export type ExtractedMention = {
  entityType: 'brand' | 'competitor' | 'unknown'
  /** entityType が competitor のときだけ */
  competitorId: string | null
  /** 回答中の表記 */
  name: string
  /** 登場順（1始まり） */
  rank: number
}

export type ExtractionResult = {
  brandMentioned: boolean
  brandRank: number | null
  sentiment: 'positive' | 'neutral' | 'negative' | null
  mentions: ExtractedMention[]
  /** どの方法で抽出したか（モデル名、または rule-based） */
  extractorModel: string
  schemaVersion: number
  /** 抽出の生データ（LLM の出力やフォールバックの理由）。後から検証できるように残す */
  raw: unknown
  /**
   * 本物の AI を呼んだとき（LLM の抽出器）だけ入る。費用の見積もりと、外部 API の呼び出しの記録に使う。
   * 失敗してルールベースに切り替えたときは failure に中身が入る（トークン数は取れないので null）
   */
  llmCall?: ExtractionLlmCall
}

export type ExtractionLlmCall = {
  inputTokens: number | null
  outputTokens: number | null
  failure: ProviderErrorDetails | null
}

export interface Extractor {
  /**
   * 本物の AI で抽出するときのモデル（OpenAI）。月の費用の上限を確かめるときの見積もりに使う。
   * ルールベースなど、費用のかからない抽出器では undefined
   */
  readonly model?: string
  extract(input: ExtractInput): Promise<ExtractionResult>
}
