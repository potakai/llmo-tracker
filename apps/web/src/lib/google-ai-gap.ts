import type { RankState } from './serp-rank'

/**
 * Google と AI のずれ：キーワードを「Google で上位か」「AI の回答で言及されたか」で 4 つに分ける。
 * 画面（Google との比較）と改善のヒント（#39）で同じ判定を使う（二重に書かない）
 */

/** Google の「上位」とみなす順位（この順位まで。DataForSEO で取っている上位 10 件と同じ） */
export const GOOGLE_TOP_RANK = 10

export type GoogleAiQuadrant =
  /** Google 上位・AI でも言及 */
  | 'googleAndAi'
  /** Google 上位・AI では言及なし */
  | 'googleOnly'
  /** Google 圏外・AI では言及 */
  | 'aiOnly'
  /** どちらもなし */
  | 'neither'

export type GoogleAiGapInput = {
  /** 直近の Google の結果での自社の順位の状態（結果がなければ null） */
  google: RankState | null
  /** 直近の AI の回答の数と、自社の名前が出た回答の数（AI をまたいだ合計） */
  ai: { n: number; mentioned: number }
}

/**
 * Google で上位か。ドメイン未設定・未計測・結果がなければ null（判定できない）。
 * 取れた自然検索が 10 件より少ない日（AI による概要などが枠を使った日）に見つからなければ、圏外とする。
 * 取れた件数が、その日の検索結果の 1 ページ目の自然検索のすべてなので、1 ページ目には出ていない
 */
function isGoogleTop(state: RankState | null): boolean | null {
  if (!state) return null
  if (state.kind === 'ranked') return state.rank <= GOOGLE_TOP_RANK
  if (state.kind === 'notFound') return false
  return null
}

/** AI の回答で言及されたか（1 件でも名前が出たら言及あり）。回答がなければ null */
function isMentionedInAi(ai: GoogleAiGapInput['ai']): boolean | null {
  if (ai.n === 0) return null
  return ai.mentioned > 0
}

/** キーワードを 4 つのどれかに分ける。Google か AI のどちらかが判定できなければ null */
export function classifyGoogleAiGap(input: GoogleAiGapInput): GoogleAiQuadrant | null {
  const top = isGoogleTop(input.google)
  const mentioned = isMentionedInAi(input.ai)
  if (top === null || mentioned === null) return null
  if (top) return mentioned ? 'googleAndAi' : 'googleOnly'
  return mentioned ? 'aiOnly' : 'neither'
}

/** 「Google 上位なのに AI に出ない」キーワードか（改善のヒントで、狙い目として使う） */
export function isGoogleTopButMissingInAi(input: GoogleAiGapInput): boolean {
  return classifyGoogleAiGap(input) === 'googleOnly'
}

export const GOOGLE_AI_QUADRANTS: GoogleAiQuadrant[] = [
  'googleAndAi',
  'googleOnly',
  'aiOnly',
  'neither',
]

/** キーワードを 4 つに分ける。判定できないもの（結果がない・ドメイン未設定など）は unclassified に入れる */
export function groupByGoogleAiGap<T extends GoogleAiGapInput>(
  items: readonly T[],
): Record<GoogleAiQuadrant | 'unclassified', T[]> {
  const groups: Record<GoogleAiQuadrant | 'unclassified', T[]> = {
    googleAndAi: [],
    googleOnly: [],
    aiOnly: [],
    neither: [],
    unclassified: [],
  }
  for (const item of items) {
    const key = classifyGoogleAiGap(item) ?? 'unclassified'
    groups[key] = [...groups[key], item]
  }
  return groups
}
