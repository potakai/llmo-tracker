/** 保存済みの検索結果での、自社・競合 1 つ分の順位 */
export type SavedRank = {
  /** 自然検索の順位。取れた自然検索の中になければ null */
  rank: number | null
  /** 照合に使ったドメイン。ドメインが未設定で照合しなかったら null */
  matchedDomain: string | null
}

/** Google の順位のセルに出す状態 */
export type RankState =
  /** ドメインが未設定 */
  | { kind: 'noDomain' }
  /**
   * 結果を保存したあとに追加した競合や、あとからドメインを入れた・変えたもの。その結果では今のドメインで照合していない。
   * 照合したドメイン・自然検索の件数を保存する前の結果も、ここに入れる（次の検索で埋まる）
   */
  | { kind: 'notMeasured' }
  /**
   * 今のドメインで照合したが、取れた自然検索（organicCount 件）の中にない。
   * 件数は、AI による概要などが枠を使うと 10 件より少ない
   */
  | { kind: 'notFound'; organicCount: number }
  | { kind: 'ranked'; rank: number }

/** 保存済みの順位と今のドメインから、セルに出す状態を決める */
function rankState(
  saved: SavedRank | undefined,
  currentDomain: string | null,
  organicCount: number | null,
): RankState {
  if (!currentDomain) return { kind: 'noDomain' }
  // 照合したときのドメインが今と違えば（未設定だった・変えた）、その結果では照合していない
  if (!saved || saved.matchedDomain !== currentDomain) return { kind: 'notMeasured' }
  // 件数を保存する前の結果では、見つからないときに何位までを見たか言えない
  if (organicCount === null) return { kind: 'notMeasured' }
  return saved.rank === null
    ? { kind: 'notFound', organicCount }
    : { kind: 'ranked', rank: saved.rank }
}

/**
 * 保存済みの検索結果の競合の順位（competitorRanks）から、セルに出す状態を決める。
 * キーがない（結果のあとに追加した競合）・照合したドメインが今と違う＝未計測、と区別する
 */
export function competitorRankState(
  serp: { organicCount: number | null; competitorRanks: Readonly<Record<string, SavedRank>> },
  competitor: { id: string; domain: string | null },
): RankState {
  const saved = Object.hasOwn(serp.competitorRanks, competitor.id)
    ? serp.competitorRanks[competitor.id]
    : undefined
  return rankState(saved, competitor.domain, serp.organicCount)
}

/** 保存済みの検索結果の自社の順位から、セルに出す状態を決める */
export function brandRankState(
  serp: { organicCount: number | null; brandRank: SavedRank | null },
  brandDomain: string | null,
): RankState {
  return rankState(serp.brandRank ?? undefined, brandDomain, serp.organicCount)
}

/** 順位のセルの文言（text）と、その下に小さく出す補足（note） */
export type RankLabel = { text: string; note?: string }

export function rankLabel(state: RankState): RankLabel {
  switch (state.kind) {
    case 'noDomain':
      return { text: 'ドメイン未設定' }
    case 'notMeasured':
      return { text: '未計測', note: '次の検索から順位が出ます' }
    case 'notFound':
      return notFoundLabel(state.organicCount)
    case 'ranked':
      return { text: `${state.rank}位` }
  }
}

/** 見つからないときは、その日に取れた自然検索の件数に合わせて出す（10 件より少ない日がある） */
function notFoundLabel(organicCount: number): RankLabel {
  if (organicCount === 0) return { text: '検索結果なし', note: '自然検索の結果が出なかった' }
  return { text: `上位${organicCount}位までに入っていない` }
}
