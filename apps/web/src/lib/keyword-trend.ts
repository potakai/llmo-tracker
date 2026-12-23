import { brandRankState, competitorRankState, rankLabel, type SavedRank } from './serp-rank'
import { type AiOverviewStats, recentAiOverviewStats } from './serp-sites'

/** キーワードの詳細の、1 日分の Google の検索結果（順位の照合に使う分だけ） */
export type KeywordSerpDay = {
  organicCount: number | null
  brandRank: SavedRank | null
  competitorRanks: Readonly<Record<string, SavedRank>>
}

type Sites = {
  brandDomain: string | null
  competitors: readonly { id: string; domain: string | null }[]
}

type RatePoint = { date: string; rate: number | null }

/** 推移のグラフの 1 行（1 日分） */
export type KeywordTrendRow = {
  date: string
  /** 自社の順位。上位に入っていない・未計測・結果がない日は null（線を切る） */
  brand: number | null
  /** 競合 ID ごとの順位 */
  competitors: Record<string, number | null>
  /** ツールチップに出す順位の文言（「3位」「上位9位までに入っていない」など） */
  labels: { brand: string; competitors: Record<string, string> }
  /** その日までの直近 7 日の言及率（%）。回答がなければ null */
  openai: number | null
  gemini: number | null
}

const NO_RESULT_LABEL = '結果なし'

const toPercent = (rate: number | null | undefined) =>
  rate === null || rate === undefined ? null : Math.round(rate * 1000) / 10

/**
 * 日ごとの Google の順位（自社・競合）と、ChatGPT・Gemini の言及率を、グラフの行にする。
 * 順位は一覧と同じく、今のドメインで照合した結果だけを出す（ドメインを変えた前の日は「未計測」）
 */
export function toKeywordTrendRows(
  dates: readonly string[],
  serpByDate: ReadonlyMap<string, KeywordSerpDay>,
  mention: { openai: readonly RatePoint[]; gemini: readonly RatePoint[] },
  sites: Sites,
): KeywordTrendRow[] {
  const rateOn = (points: readonly RatePoint[], date: string) =>
    toPercent(points.find((p) => p.date === date)?.rate)
  return dates.map((date) => {
    const serp = serpByDate.get(date)
    const brand = serp ? brandRankState(serp, sites.brandDomain) : null
    const competitors = sites.competitors.map((c) => ({
      id: c.id,
      state: serp ? competitorRankState(serp, c) : null,
    }))
    return {
      date,
      brand: brand?.kind === 'ranked' ? brand.rank : null,
      competitors: Object.fromEntries(
        competitors.map((c) => [c.id, c.state?.kind === 'ranked' ? c.state.rank : null]),
      ),
      labels: {
        brand: brand ? rankLabel(brand).text : NO_RESULT_LABEL,
        competitors: Object.fromEntries(
          competitors.map((c) => [c.id, c.state ? rankLabel(c.state).text : NO_RESULT_LABEL]),
        ),
      },
      openai: rateOn(mention.openai, date),
      gemini: rateOn(mention.gemini, date),
    }
  })
}

export type KeywordOverviewSummary = AiOverviewStats & {
  /**
   * AI による概要が出て、名前が出たかを判定できた日数（名前が出た割合の分母）。
   * 本文を読めずに判定していない日は入れない
   */
  judgedDays: number
  /** AI による概要の本文に、自社の名前が出た日数 */
  namedDays: number
}

/** 期間の検索結果（1 日 1 件）から、AI による概要が出た日・名前が出た日・引用された日を数える */
export function keywordOverviewSummary(
  days: readonly {
    aiOverviewPresent: boolean
    brandNamed: boolean | null
    referenceDomains: readonly string[]
  }[],
  brandDomain: string | null,
): KeywordOverviewSummary {
  const stats = recentAiOverviewStats(days, brandDomain)
  return {
    days: stats.days,
    aiOverviewDays: stats.aiOverviewDays,
    judgedDays: days.filter((d) => d.aiOverviewPresent && d.brandNamed !== null).length,
    namedDays: days.filter((d) => d.aiOverviewPresent && d.brandNamed === true).length,
    citableDays: stats.citableDays,
    brandCitedDays: stats.brandCitedDays,
  }
}
