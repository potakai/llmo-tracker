import { generateText, type LanguageModel, Output } from 'ai'
import { z } from 'zod'
import { providerErrorDetails } from '../provider-error'
import {
  extractByRules,
  normalize,
  type RegisteredEntity,
  registeredEntities,
  summarize,
} from './rule-based'
import {
  EXTRACTION_SCHEMA_VERSION,
  type ExtractedMention,
  type ExtractInput,
  type ExtractionResult,
  type Extractor,
} from './types'

/**
 * LLM に返させる形。AI SDK がこのスキーマを JSON Schema にしてモデルに渡し、
 * 返ってきた JSON をこのスキーマで検証する（形が違えばエラーになり、ルールベースにフォールバック）。
 */
export const llmExtractionSchema = z.object({
  entities: z
    .array(
      z.object({
        name: z.string().min(1).describe('回答に書かれている表記のまま'),
      }),
    )
    .max(30)
    .describe(
      [
        '本文で言及された会社名・サービス名・製品名を、対象ブランド・競合・それ以外の会社の区別なくすべて、本文に出てくる順に。',
        '本文に対象ブランド以外の会社・サービス・製品も登場する場合は、それらもすべて返す。',
        'URL・出典の欄・記事タイトルの中だけに出てくる名前と、一般名詞は含めない',
      ].join(''),
    ),
  brandSentiment: z
    .enum(['positive', 'neutral', 'negative', 'not_mentioned'])
    .describe(
      '対象ブランドが本文でどう書かれているか（基準はシステムの指示の「感情の基準」）。本文に出てこなければ not_mentioned',
    ),
})

export type LlmExtraction = z.infer<typeof llmExtractionSchema>

const SYSTEM = [
  'あなたは、AI アシスタントの回答を分析するアナリストです。',
  '与えられた回答から、言及されている会社・サービス・製品を登場順に抜き出し、',
  '対象ブランドがどのように書かれているかを判定してください。',
  '回答に書かれていないことは推測で足さないでください。',
  '',
  '# 抜き出すもの',
  '- 本文で言及された会社・サービス・製品をすべて。対象ブランドだけでなく、競合も、それ以外の会社（登録されていない会社）も含める',
  '- 本文に対象ブランド以外の会社・サービス・製品も登場する場合は、それらもすべて返す。対象ブランドが出てこない回答でも、ほかの会社は抜き出す',
  '',
  '# 抜き出さないもの',
  '- URL、出典・参考文献の欄、記事タイトルの中だけに出てくる名前（本文で紹介されていなければ言及ではない）',
  '- 一般名詞（「かんたん」「バランス」「他社」など）。登録済みの名前と同じ文字列でも、その会社・製品を指していなければ含めない',
  '',
  '# 対象ブランドの見分け方',
  '- ひらがな・カタカナ・英字など、表記が違っても対象ブランドを指していれば対象ブランドとして扱う',
  '- 対象ブランドの名前を含むだけの別の会社・製品（前後に別の語が付いたもの）は、対象ブランドではない',
  '',
  '# 感情の基準（対象ブランドについて）',
  '- positive：勧めている。または、長所だけを書いて好意的に紹介している（「評判がいい」「使いやすい」など）',
  '- negative：短所だけを書いている。勧めない、他社を勧める（遠回しな言い方を含む）',
  '- neutral：次のどれかのときだけ。長所と短所の両方を書いている。事実や機能を並べているだけ（評価の言葉がない）。「比較から外した」など、推薦ではない言及',
  '- 何位に出てくるか（順位）は、感情の根拠にしない',
].join('\n')

export function buildExtractionPrompt(input: ExtractInput): string {
  const brandNames = [input.brand.name, ...input.brand.aliases].join(' / ')
  return [`対象ブランド: ${brandNames}`, '', '--- 回答 ---', input.answerText].join('\n')
}

/**
 * LLM の結果を、登録済みの名前と突き合わせる。
 * - 順番は LLM の並び（箇条書きや文脈を理解しているので信頼できる）
 * - LLM の名前は、登録済みの名前・別名と照らして brand / competitor / unknown に振り分ける
 * - LLM が拾わなかった名前は足さない（URL・出典・一般名詞を拾ってしまうため）
 */
export function reconcile(input: ExtractInput, llm: LlmExtraction): ExtractedMention[] {
  const entities = registeredEntities(input)
  const used = new Set<RegisteredEntity>()
  const seenUnknown = new Set<string>()
  const ordered: Omit<ExtractedMention, 'rank'>[] = []

  for (const { name } of llm.entities) {
    const matched = matchEntity(name, entities)
    if (matched) {
      if (used.has(matched)) continue
      used.add(matched)
      ordered.push({ entityType: matched.entityType, competitorId: matched.competitorId, name })
      continue
    }
    const key = normalize(name)
    if (!key || seenUnknown.has(key)) continue
    seenUnknown.add(key)
    ordered.push({ entityType: 'unknown', competitorId: null, name })
  }

  return ordered.map((m, i) => ({ ...m, rank: i + 1 }))
}

/** 括弧書きの付記（「（クラウド版）」など）。normalize で全角の括弧は半角になっている */
const PARENTHETICAL = /\([^()]*\)/g

/** 括弧書きの付記を取り除いた表記（normalize 済みの値に使う） */
function stripParenthetical(normalized: string): string {
  return normalized.replace(PARENTHETICAL, '')
}

/** 登録名のどれかが、key 関数で表記をそろえたときに target と一致する登録済みの会社 */
function findByKey(
  target: string,
  entities: RegisteredEntity[],
  key: (normalized: string) => string,
): RegisteredEntity | undefined {
  if (!target) return undefined
  return entities.find((e) => e.names.some((n) => key(normalize(n)) === target))
}

/**
 * 登録済みの名前・別名と、表記をそろえたうえでの完全一致だけで照らす。
 * 含んでいるかどうかでは一致とみなさない（「ミソラハタ会計」は「ソラハタ会計」ではない）。
 * まず全登録名に normalize 後の完全一致を探し、どれにも一致しなければ括弧書きを除いて比べる
 * （自社「コヨミタイム」と競合「コヨミタイム（給与版）」があっても、競合の名前は競合に当てる）
 */
function matchEntity(name: string, entities: RegisteredEntity[]): RegisteredEntity | undefined {
  const normalized = normalize(name)
  return (
    findByKey(normalized, entities, (n) => n) ??
    findByKey(stripParenthetical(normalized), entities, stripParenthetical)
  )
}

/** LLM の出力から抽出結果を作る。本番の抽出と、評価の replay で同じものを使う */
export function buildLlmExtractionResult(
  input: ExtractInput,
  llm: LlmExtraction,
  modelId: string,
): ExtractionResult {
  const mentions = reconcile(input, llm)
  const summary = summarize(mentions)
  return {
    ...summary,
    sentiment:
      summary.brandMentioned && llm.brandSentiment !== 'not_mentioned' ? llm.brandSentiment : null,
    mentions,
    extractorModel: modelId,
    schemaVersion: EXTRACTION_SCHEMA_VERSION,
    raw: llm,
  }
}

/** LLM で抽出する。失敗したらルールベースの結果を返す（どちらで抽出したかは extractorModel に残る） */
export function createLlmExtractor(options: { model: LanguageModel; modelId: string }): Extractor {
  return {
    model: options.modelId,
    async extract(input): Promise<ExtractionResult> {
      try {
        const { output, usage } = await generateText({
          model: options.model,
          system: SYSTEM,
          prompt: buildExtractionPrompt(input),
          output: Output.object({ schema: llmExtractionSchema, name: 'answer_analysis' }),
          maxRetries: 2,
          abortSignal: input.abortSignal,
        })
        return {
          ...buildLlmExtractionResult(input, llmExtractionSchema.parse(output), options.modelId),
          llmCall: {
            inputTokens: usage.inputTokens ?? null,
            outputTokens: usage.outputTokens ?? null,
            failure: null,
          },
        }
      } catch (error) {
        const mentions = extractByRules(input)
        return {
          ...summarize(mentions),
          sentiment: null,
          mentions,
          extractorModel: 'rule-based',
          schemaVersion: EXTRACTION_SCHEMA_VERSION,
          raw: { fallbackFrom: options.modelId, error: String(error).slice(0, 500) },
          llmCall: { inputTokens: null, outputTokens: null, failure: providerErrorDetails(error) },
        }
      }
    },
  }
}
