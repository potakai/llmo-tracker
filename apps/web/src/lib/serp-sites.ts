import type { SerpFeature } from '@llmo/serp'
import { isSameSite, normalizeHost } from '@llmo/site'

/**
 * Google の検索結果に出たサイトを、自社・競合のサイトと照らし合わせる。
 * 照合は順位と同じ isSameSite（www. やサブドメインも同じサイトとみなす）
 */

/** 照合に使う、自社と競合のドメイン */
export type BrandSites = {
  brandDomain: string | null
  competitors: readonly { id: string; name: string; domain: string | null }[]
}

/** ドメインの中に入っていた自社・競合 */
export type SiteOwners = { brand: boolean; competitorIds: string[] }

/** 1 つのドメインが、自社か、どの競合のサイトか（どちらでもなければ null） */
export type SiteOwner = { kind: 'brand' } | { kind: 'competitor'; id: string } | null

export function ownerOfDomain(domain: string, sites: BrandSites): SiteOwner {
  if (isSameSite(domain, sites.brandDomain)) return { kind: 'brand' }
  const competitor = sites.competitors.find((c) => isSameSite(domain, c.domain))
  return competitor ? { kind: 'competitor', id: competitor.id } : null
}

export function ownersOfDomains(domains: readonly string[], sites: BrandSites): SiteOwners {
  return {
    brand: domains.some((d) => isSameSite(d, sites.brandDomain)),
    competitorIds: sites.competitors
      .filter((c) => domains.some((d) => isSameSite(d, c.domain)))
      .map((c) => c.id),
  }
}

export type OwnedSerpFeature = SerpFeature & SiteOwners

/** 枠ごとに、中に入った自社・競合を付ける */
export function featureOwners(
  features: readonly SerpFeature[],
  sites: BrandSites,
): OwnedSerpFeature[] {
  return features.map((f) => ({ ...f, ...ownersOfDomains(f.domains, sites) }))
}

/** 直近の、AI による概要が出た日と、そのうち自社が引用された日 */
export type AiOverviewStats = {
  /** 検索の結果が取れた日数 */
  days: number
  aiOverviewDays: number
  /** AI による概要が出て、引用元のサイトを 1 つ以上読み取れた日数（引用されたかどうかの分母） */
  citableDays: number
  /** AI による概要の引用元に、自社のサイトが入った日数 */
  brandCitedDays: number
}

/** 1 キーワードの、日ごとの検索結果（1 日 1 件）から数える */
export function recentAiOverviewStats(
  results: readonly { aiOverviewPresent: boolean; referenceDomains: readonly string[] }[],
  brandDomain: string | null,
): AiOverviewStats {
  const withOverview = results.filter((r) => r.aiOverviewPresent)
  // 引用元を読み取れなかった日は、引用されたかどうか分からないので分母に入れない
  const citable = withOverview.filter((r) => r.referenceDomains.length > 0)
  return {
    days: results.length,
    aiOverviewDays: withOverview.length,
    citableDays: citable.length,
    brandCitedDays: citable.filter((r) =>
      r.referenceDomains.some((d) => isSameSite(d, brandDomain)),
    ).length,
  }
}

export type CitedDomain = {
  /** 引用された回数の順位（1 始まり） */
  rank: number
  /** そろえたホスト名（www. は取る） */
  domain: string
  /** 引用された回数（キーワード×日。同じ結果の中の重複は 1 回） */
  count: number
  /** 引用されたキーワードの数 */
  keywordCount: number
  owner: SiteOwner
}

const DEFAULT_RANKING_LIMIT = 10

/**
 * AI による概要でよく引用されているドメイン（キーワードをまたいで、多い順に limit 件）。
 * 御社のサイトが limit 件の外でも、引用されていれば順位を付けて最後に足す
 */
export function citedDomainRanking(
  results: readonly { promptId: string; referenceDomains: readonly string[] }[],
  sites: BrandSites,
  options: { limit?: number } = {},
): CitedDomain[] {
  const counts = new Map<string, { count: number; keywords: Set<string> }>()
  for (const result of results) {
    for (const domain of new Set(result.referenceDomains.map(normalizeHost))) {
      const entry = counts.get(domain) ?? { count: 0, keywords: new Set<string>() }
      counts.set(domain, {
        count: entry.count + 1,
        keywords: new Set([...entry.keywords, result.promptId]),
      })
    }
  }
  const ranked = [...counts]
    .map(([domain, { count, keywords }]) => ({
      domain,
      count,
      keywordCount: keywords.size,
      owner: ownerOfDomain(domain, sites),
    }))
    .sort(
      (a, b) =>
        b.count - a.count || b.keywordCount - a.keywordCount || a.domain.localeCompare(b.domain),
    )
    .map((d, i) => ({ rank: i + 1, ...d }))
  const limit = options.limit ?? DEFAULT_RANKING_LIMIT
  const top = ranked.slice(0, limit)
  const ownBeyond = ranked.slice(limit).filter((d) => d.owner?.kind === 'brand')
  return [...top, ...ownBeyond]
}
