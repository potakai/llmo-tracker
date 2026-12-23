import {
  brand,
  competitor,
  prompt,
  type SerpMode,
  serpAiOverviewReference,
  serpResult,
} from '@llmo/db'
import { type ParsedSerpFeatures, parseSerpFeatures } from '@llmo/serp'
import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm'
import { db } from '@/lib/db'
import {
  type AiOverviewStats,
  type BrandSites,
  type CitedDomain,
  citedDomainRanking,
  recentAiOverviewStats,
} from '@/lib/serp-sites'
import { addDays } from '@/lib/stats'
import { inOrganization } from './tenant'

/** AI による概要の出た割合・引用された割合・よく引用されるドメインを、直近何日分から出すか */
export const SERP_RECENT_DAYS = 30

/** 照合に使う、自社と競合の今のドメイン（その組織のブランドでなければ null） */
export async function brandSitesOf(
  organizationId: string,
  brandId: string,
): Promise<BrandSites | null> {
  const [found] = await db
    .select({ domain: brand.domain })
    .from(brand)
    .where(and(eq(brand.id, brandId), eq(brand.organizationId, organizationId)))
  if (!found) return null
  const competitors = await db
    .select({ id: competitor.id, name: competitor.name, domain: competitor.domain })
    .from(competitor)
    .where(and(eq(competitor.brandId, brandId), inOrganization(competitor.brandId, organizationId)))
    .orderBy(asc(competitor.createdAt))
  return { brandDomain: found.domain, competitors }
}

/** 範囲の日の、取れた検索結果（キーワード×日）。serpMode が live なら、フェイクの結果は使わない */
export async function serpResultsInRange(
  organizationId: string,
  brandId: string,
  promptIds: string[],
  serpMode: SerpMode,
  range: { since: string; until: string },
) {
  if (promptIds.length === 0) return []
  return db
    .select({
      id: serpResult.id,
      promptId: serpResult.promptId,
      searchedOn: serpResult.searchedOn,
      organicCount: serpResult.organicCount,
      aiOverviewPresent: serpResult.aiOverviewPresent,
    })
    .from(serpResult)
    .innerJoin(prompt, eq(prompt.id, serpResult.promptId))
    .where(
      and(
        inArray(serpResult.promptId, promptIds),
        eq(prompt.brandId, brandId),
        inOrganization(prompt.brandId, organizationId),
        eq(serpResult.status, 'succeeded'),
        gte(serpResult.searchedOn, range.since),
        lte(serpResult.searchedOn, range.until),
        serpMode === 'live' ? eq(serpResult.mode, 'live') : undefined,
      ),
    )
    .orderBy(asc(serpResult.searchedOn))
}

/** 検索結果の、AI による概要の引用元（その組織のブランドのものだけ。順番どおり） */
export async function referencesOf(organizationId: string, brandId: string, resultIds: string[]) {
  if (resultIds.length === 0) return []
  return db
    .select({
      serpResultId: serpAiOverviewReference.serpResultId,
      url: serpAiOverviewReference.url,
      title: serpAiOverviewReference.title,
      domain: serpAiOverviewReference.domain,
    })
    .from(serpAiOverviewReference)
    .innerJoin(serpResult, eq(serpResult.id, serpAiOverviewReference.serpResultId))
    .innerJoin(prompt, eq(prompt.id, serpResult.promptId))
    .where(
      and(
        inArray(serpAiOverviewReference.serpResultId, resultIds),
        eq(prompt.brandId, brandId),
        inOrganization(prompt.brandId, organizationId),
      ),
    )
    .orderBy(asc(serpAiOverviewReference.position))
}

/** 検索結果ごとの、AI による概要の引用元のドメイン */
export async function referenceDomainsOf(
  organizationId: string,
  brandId: string,
  resultIds: string[],
): Promise<Map<string, string[]>> {
  const rows = await referencesOf(organizationId, brandId, resultIds)
  const byResult = new Map<string, string[]>()
  for (const row of rows) {
    byResult.set(row.serpResultId, [...(byResult.get(row.serpResultId) ?? []), row.domain])
  }
  return byResult
}

/** 検索結果ごとの、生の JSON から取り出したほかの枠（その組織のブランドのものだけ） */
export async function featuresOf(
  organizationId: string,
  brandId: string,
  resultIds: string[],
): Promise<Map<string, ParsedSerpFeatures>> {
  if (resultIds.length === 0) return new Map()
  const rows = await db
    .select({ id: serpResult.id, raw: serpResult.raw })
    .from(serpResult)
    .innerJoin(prompt, eq(prompt.id, serpResult.promptId))
    .where(
      and(
        inArray(serpResult.id, resultIds),
        eq(prompt.brandId, brandId),
        inOrganization(prompt.brandId, organizationId),
      ),
    )
  return new Map(rows.map((r) => [r.id, parseSerpFeatures(r.raw)]))
}

export type SerpRecentInsights = {
  windowDays: number
  /** キーワード（質問 ID）ごとの、AI による概要が出た日と、自社が引用された日 */
  byPrompt: Map<string, AiOverviewStats>
  /** AI による概要でよく引用されているドメイン */
  citedDomains: CitedDomain[]
  /** 検索結果ごとの引用元のドメイン（直近の結果の引用元を出すのに使う） */
  referenceDomains: Map<string, string[]>
}

/**
 * 直近 SERP_RECENT_DAYS 日の検索結果から、キーワードごとの AI による概要の割合と、
 * キーワードをまたいだ引用元のランキングを出す
 */
export async function getSerpRecentInsights(
  organizationId: string,
  brandId: string,
  input: { promptIds: string[]; sites: BrandSites; serpMode: SerpMode; today: string },
): Promise<SerpRecentInsights> {
  const since = addDays(input.today, -(SERP_RECENT_DAYS - 1))
  const results = await serpResultsInRange(
    organizationId,
    brandId,
    input.promptIds,
    input.serpMode,
    {
      since,
      until: input.today,
    },
  )
  const referenceDomains = await referenceDomainsOf(
    organizationId,
    brandId,
    results.map((r) => r.id),
  )
  const withDomains = results.map((r) => ({
    promptId: r.promptId,
    aiOverviewPresent: r.aiOverviewPresent ?? false,
    referenceDomains: referenceDomains.get(r.id) ?? [],
  }))
  const byPrompt = new Map(
    input.promptIds.map((id) => [
      id,
      recentAiOverviewStats(
        withDomains.filter((r) => r.promptId === id),
        input.sites.brandDomain,
      ),
    ]),
  )
  return {
    windowDays: SERP_RECENT_DAYS,
    byPrompt,
    citedDomains: citedDomainRanking(withDomains, input.sites),
    referenceDomains,
  }
}
