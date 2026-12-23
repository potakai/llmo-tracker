import { MAX_PROMPT_TEXT_LENGTH } from '@/server/schemas/brand'

export type PeopleAlsoAskQuestion = {
  text: string
  /** その質問が出たキーワード */
  keywords: string[]
  /** 同じ文面の質問を、もう計測している */
  added: boolean
  /** 質問の文面の上限より長い（追加できない） */
  tooLong: boolean
}

/** 各キーワードの直近の結果の「他の人はこちらも質問」を、同じ質問はまとめて出た順に並べる */
export function peopleAlsoAskQuestions(
  rows: readonly { text: string; serp: { peopleAlsoAsk: readonly string[] } | null }[],
  activePromptTexts: readonly string[],
): PeopleAlsoAskQuestion[] {
  const keywordsOf = new Map<string, string[]>()
  for (const row of rows) {
    for (const text of row.serp?.peopleAlsoAsk ?? []) {
      keywordsOf.set(text, [...(keywordsOf.get(text) ?? []), row.text])
    }
  }
  return [...keywordsOf].map(([text, keywords]) => ({
    text,
    keywords,
    added: activePromptTexts.includes(text),
    tooLong: text.length > MAX_PROMPT_TEXT_LENGTH,
  }))
}

/**
 * 「他の人はこちらも質問」の出方。
 * - listed：質問文がある
 * - noQuestions：枠は出たのに、質問文を読み取れなかった
 * - unreadable：検索結果がどれも、形が想定と違って読み取れなかった
 * - noResults：検索結果がまだ 1 つもない
 * - none：読めた結果に、枠が出なかった
 */
export type PeopleAlsoAskStatus = 'listed' | 'noQuestions' | 'unreadable' | 'noResults' | 'none'

export function peopleAlsoAskStatus(
  rows: readonly {
    serp: {
      featuresReadable: boolean
      features: readonly { kind: string }[]
      peopleAlsoAsk: readonly string[]
    } | null
  }[],
): PeopleAlsoAskStatus {
  const serps = rows.flatMap((r) => (r.serp ? [r.serp] : []))
  if (serps.length === 0) return 'noResults'
  if (serps.some((s) => s.peopleAlsoAsk.length > 0)) return 'listed'
  if (serps.some((s) => s.features.some((f) => f.kind === 'people_also_ask'))) {
    return 'noQuestions'
  }
  if (serps.every((s) => !s.featuresReadable)) return 'unreadable'
  return 'none'
}
