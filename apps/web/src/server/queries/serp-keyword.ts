import { prompt, type SerpMode, serpResult } from '@llmo/db'
import type { LlmMode } from '@llmo/llm'
import { parseSerpResult } from '@llmo/serp'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@/lib/db'
import {
  type KeywordOverviewSummary,
  type KeywordSerpDay,
  type KeywordTrendRow,
  keywordOverviewSummary,
  toKeywordTrendRows,
} from '@/lib/keyword-trend'
import { type BrandSites, ownerOfDomain, type SiteOwner } from '@/lib/serp-sites'
import { addDays, todayInTokyo } from '@/lib/stats'
import { getBrandMetrics } from './metrics'
import { entitiesOf, savedRank } from './serp'
import { brandSitesOf, referencesOf, serpResultsInRange } from './serp-insights'
import { inOrganization } from './tenant'

/** キーワードの詳細で選べる期間（日） */
export const KEYWORD_DETAIL_DAYS = [30, 90] as const
export type KeywordDetailDays = (typeof KEYWORD_DETAIL_DAYS)[number]

/** 上位何件まで出すか（DataForSEO で取っている件数と同じ） */
const TOP_ORGANIC_COUNT = 10

type Site = { domain: string; owner: SiteOwner }

export type KeywordLatestSerp = {
  searchedOn: string
  /** 取れた自然検索の件数（件数を保存する前の結果では null） */
  organicCount: number | null
  /** 生の結果から読んだ上位 10 件（読めなければ空） */
  organic: (Site & { rank: number; title: string | null; url: string })[]
  /** AI による概要（出なかったら null） */
  aiOverview: { text: string; references: (Site & { url: string; title: string | null })[] } | null
}

export type KeywordDetail = {
  prompt: { id: string; text: string; archived: boolean }
  days: KeywordDetailDays
  sites: BrandSites
  /** 日ごとの Google の順位と、ChatGPT・Gemini の言及率（直近 7 日の割合） */
  trend: KeywordTrendRow[]
  /** 期間の、AI による概要が出た日・名前が出た日・引用された日 */
  summary: KeywordOverviewSummary
  /** 期間でいちばん新しい日の検索結果（なければ null） */
  latest: KeywordLatestSerp | null
}

/** ブランドのキーワードの質問（その組織のもの）。アーカイブ済みも開ける */
async function findKeywordPrompt(organizationId: string, brandId: string, promptId: string) {
  const [found] = await db
    .select({ id: prompt.id, text: prompt.text, archivedAt: prompt.archivedAt })
    .from(prompt)
    .where(
      and(
        eq(prompt.id, promptId),
        eq(prompt.brandId, brandId),
        inOrganization(prompt.brandId, organizationId),
        eq(prompt.kind, 'keyword'),
      ),
    )
  return found ?? null
}

/** 検索結果の生の結果と、AI による概要の本文（その組織のブランドのものだけ） */
async function serpBodyOf(organizationId: string, brandId: string, resultId: string) {
  const [row] = await db
    .select({ raw: serpResult.raw, aiOverviewText: serpResult.aiOverviewText })
    .from(serpResult)
    .innerJoin(prompt, eq(prompt.id, serpResult.promptId))
    .where(
      and(
        inArray(serpResult.id, [resultId]),
        eq(prompt.brandId, brandId),
        inOrganization(prompt.brandId, organizationId),
      ),
    )
  return row ?? null
}

/**
 * キーワード 1 つの詳細：Google の順位（自社・競合）と AI の言及率の推移、AI による概要の割合、
 * 直近の上位 10 件と AI による概要。キーワードがその組織のブランドのものでなければ null。
 * serpMode / llmMode が live なら、それぞれフェイクの結果は使わない
 */
export async function getSerpKeywordDetail(
  organizationId: string,
  brandId: string,
  promptId: string,
  input: { serpMode: SerpMode; llmMode: LlmMode; days: KeywordDetailDays; today?: string },
): Promise<KeywordDetail | null> {
  const [found, sites] = await Promise.all([
    findKeywordPrompt(organizationId, brandId, promptId),
    brandSitesOf(organizationId, brandId),
  ])
  if (!found || !sites) return null
  const today = input.today ?? todayInTokyo()
  const since = addDays(today, -(input.days - 1))

  const [results, metrics] = await Promise.all([
    serpResultsInRange(organizationId, brandId, [found.id], input.serpMode, {
      since,
      until: today,
    }),
    getBrandMetrics(organizationId, brandId, input.llmMode, {
      days: input.days,
      promptId: found.id,
      today,
    }),
  ])
  const resultIds = results.map((r) => r.id)
  const [entities, references] = await Promise.all([
    entitiesOf(organizationId, brandId, resultIds),
    referencesOf(organizationId, brandId, resultIds),
  ])

  const serpByDate = new Map<string, KeywordSerpDay>(
    results.map((r) => {
      const own = entities.filter((e) => e.serpResultId === r.id)
      const brand = own.find((e) => e.entityType === 'brand')
      const competitors = own.filter((e) => e.competitorId !== null)
      return [
        r.searchedOn,
        {
          organicCount: r.organicCount,
          brandRank: brand ? savedRank(brand) : null,
          competitorRanks: Object.fromEntries(
            competitors.map((c) => [c.competitorId, savedRank(c)]),
          ),
        },
      ]
    }),
  )
  const dates = Array.from({ length: input.days }, (_, i) => addDays(since, i))
  const summary = keywordOverviewSummary(
    results.map((r) => ({
      aiOverviewPresent: r.aiOverviewPresent ?? false,
      brandNamed:
        entities.find((e) => e.serpResultId === r.id && e.entityType === 'brand')
          ?.aiOverviewMentioned ?? null,
      referenceDomains: references.filter((x) => x.serpResultId === r.id).map((x) => x.domain),
    })),
    sites.brandDomain,
  )

  const newest = results.at(-1)
  const latest = newest
    ? await latestSerp(organizationId, brandId, newest, references, sites)
    : null

  return {
    prompt: { id: found.id, text: found.text, archived: found.archivedAt !== null },
    days: input.days,
    sites,
    trend: toKeywordTrendRows(dates, serpByDate, metrics.trend, sites),
    summary,
    latest,
  }
}

async function latestSerp(
  organizationId: string,
  brandId: string,
  result: {
    id: string
    searchedOn: string
    organicCount: number | null
    aiOverviewPresent: boolean | null
  },
  references: Awaited<ReturnType<typeof referencesOf>>,
  sites: BrandSites,
): Promise<KeywordLatestSerp> {
  const body = await serpBodyOf(organizationId, brandId, result.id)
  // 順位で絞る（生の結果に 11 位以下が混ざっていても、上位 10 件だけを出す）
  const organic = parseSerpResult(body?.raw)
    .organic.filter((o) => o.rank <= TOP_ORGANIC_COUNT)
    .sort((a, b) => a.rank - b.rank)
  return {
    searchedOn: result.searchedOn,
    organicCount: result.organicCount,
    organic: organic.map((o) => ({
      rank: o.rank,
      domain: o.domain,
      title: o.title,
      url: o.url,
      owner: ownerOfDomain(o.domain, sites),
    })),
    aiOverview: result.aiOverviewPresent
      ? {
          text: body?.aiOverviewText ?? '',
          references: references
            .filter((r) => r.serpResultId === result.id)
            .map((r) => ({
              url: r.url,
              title: r.title,
              domain: r.domain,
              owner: ownerOfDomain(r.domain, sites),
            })),
        }
      : null,
  }
}
