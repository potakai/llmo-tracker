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
