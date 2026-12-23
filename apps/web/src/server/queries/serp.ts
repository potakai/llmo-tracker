import { analysis, prompt, response, run, type SerpMode, serpEntity, serpResult } from '@llmo/db'
import type { LlmMode } from '@llmo/llm'
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import type { SavedRank } from '@/lib/serp-rank'
import {
  type AiOverviewStats,
  type BrandSites,
  type CitedDomain,
  featureOwners,
  type OwnedSerpFeature,
  ownersOfDomains,
  type SiteOwners,
} from '@/lib/serp-sites'
import { addDays, todayInTokyo, wilsonInterval } from '@/lib/stats'
import { promptOfResponse, runDate } from './metrics'
import { countedResponses } from './sample-responses'
import { brandSitesOf, featuresOf, getSerpRecentInsights } from './serp-insights'
import { inOrganization } from './tenant'

/** Google の結果と AI の言及率を、直近何日分から出すか */
export const SERP_WINDOW_DAYS = 7

type Provider = 'openai' | 'gemini'

/** 日本時間の日付の範囲（両端を含む） */
type DateRange = { since: string; until: string }

/** キーワード 1 つ分の、Google の検索の結果（直近でいちばん新しい日のもの） */
export type SerpRow = {
  searchedOn: string
  /** 取れた自然検索の件数（件数を保存する前の結果では null。画面では「未計測」） */
  organicCount: number | null
  /** 自社の順位と、照合に使ったドメイン（自社の行がなければ null） */
  brandRank: SavedRank | null
  /** 競合 ID ごとの順位と、照合に使ったドメイン。キーがない競合は、その結果では照合していない */
  competitorRanks: Record<string, SavedRank>
  aiOverviewPresent: boolean
  aiOverviewAsynchronous: boolean | null
  /** AI による概要に自社の名前が出たか（AI による概要が出なければ null） */
  brandInAiOverview: boolean | null
  /** AI による概要に名前が出た競合の ID */
  competitorsInAiOverview: string[]
  /**
   * AI による概要の引用元に、自社・競合のサイトが入ったかと、引用元の数（0 なら照合できていない）。
   * AI による概要が出なければ null
   */
  citedInAiOverview: (SiteOwners & { referenceCount: number }) | null
  /** 生の結果を結果として読めたか（false なら、ほかの枠は「出なかった」ではなく「読み取れなかった」） */
  featuresReadable: boolean
  /** 生の結果から取り出した、ほかの枠（強調スニペットなど）と、その中の自社・競合 */
  features: OwnedSerpFeature[]
  /** 「他の人はこちらも質問」の質問文 */
  peopleAlsoAsk: string[]
}

export type SerpComparisonRow = {
  promptId: string
  text: string
  serp: SerpRow | null
  /** 直近 recentDays 日の、AI による概要が出た日と、御社が引用された日 */
  recent: AiOverviewStats
  /** 直近の AI の回答の数・自社の名前が出た数・その割合（回答がなければ割合は null） */
  ai: Record<Provider, { n: number; mentioned: number; rate: number | null }>
}

/** ブランドのキーワードの質問（その組織のもの）。今も計測しているものだけ、登録順 */
async function keywordPromptsOf(organizationId: string, brandId: string) {
  return db
    .select({ id: prompt.id, text: prompt.text })
    .from(prompt)
    .where(
      and(
        eq(prompt.brandId, brandId),
        inOrganization(prompt.brandId, organizationId),
        eq(prompt.kind, 'keyword'),
        isNull(prompt.archivedAt),
      ),
    )
    .orderBy(asc(prompt.createdAt))
}

/**
 * キーワードごとの、直近でいちばん新しい日の検索の結果（取れたものだけ）。
 * serpMode が live なら、フェイクで作った結果は使わない
 */
async function latestSerpResults(
  organizationId: string,
  brandId: string,
  promptIds: string[],
  serpMode: SerpMode,
  range: DateRange,
) {
  if (promptIds.length === 0) return []
  return db
    .selectDistinctOn([serpResult.promptId], {
      id: serpResult.id,
      promptId: serpResult.promptId,
      searchedOn: serpResult.searchedOn,
      organicCount: serpResult.organicCount,
      aiOverviewPresent: serpResult.aiOverviewPresent,
      aiOverviewAsynchronous: serpResult.aiOverviewAsynchronous,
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
    .orderBy(serpResult.promptId, desc(serpResult.searchedOn))
}

/** 検索の結果ごとの、自社・競合の扱い（その組織のブランドのものだけ） */
export async function entitiesOf(organizationId: string, brandId: string, serpResultIds: string[]) {
  if (serpResultIds.length === 0) return []
  return db
    .select({
      serpResultId: serpEntity.serpResultId,
      entityType: serpEntity.entityType,
      competitorId: serpEntity.competitorId,
      organicRank: serpEntity.organicRank,
      matchedDomain: serpEntity.matchedDomain,
      aiOverviewMentioned: serpEntity.aiOverviewMentioned,
    })
    .from(serpEntity)
    .innerJoin(serpResult, eq(serpResult.id, serpEntity.serpResultId))
    .innerJoin(prompt, eq(prompt.id, serpResult.promptId))
    .where(
      and(
        inArray(serpEntity.serpResultId, serpResultIds),
        eq(prompt.brandId, brandId),
        inOrganization(prompt.brandId, organizationId),
      ),
    )
}

/** キーワードごと・AI ごとの、直近の回答の数と、自社の名前が出た数 */
async function aiMentionCounts(
  organizationId: string,
  brandId: string,
  promptIds: string[],
  llmMode: LlmMode,
  range: DateRange,
) {
  if (promptIds.length === 0) return []
  return db
    .select({
      promptId: response.promptId,
      provider: response.provider,
      n: sql<number>`count(*)::int`,
      mentioned: sql<number>`count(*) filter (where ${analysis.brandMentioned})::int`,
    })
    .from(response)
    .innerJoin(run, eq(run.id, response.runId))
    .innerJoin(analysis, eq(analysis.responseId, response.id))
    .innerJoin(prompt, promptOfResponse)
    .where(
      and(
        eq(run.brandId, brandId),
        inOrganization(run.brandId, organizationId),
        inArray(response.promptId, promptIds),
        eq(response.status, 'succeeded'),
        gte(runDate, range.since),
        lte(runDate, range.until),
        countedResponses(llmMode),
      ),
    )
    .groupBy(response.promptId, response.provider)
}

export type EntityRow = Awaited<ReturnType<typeof entitiesOf>>[number]

export const savedRank = (e: EntityRow): SavedRank => ({
  rank: e.organicRank,
  matchedDomain: e.matchedDomain,
})

type SerpExtras = Pick<
  SerpRow,
  'citedInAiOverview' | 'featuresReadable' | 'features' | 'peopleAlsoAsk'
>

function toSerpRow(
  result: Awaited<ReturnType<typeof latestSerpResults>>[number],
  entities: EntityRow[],
  extras: SerpExtras,
): SerpRow {
  const brand = entities.find((e) => e.entityType === 'brand')
  const competitors = entities.filter((e) => e.competitorId !== null)
  return {
    searchedOn: result.searchedOn,
    organicCount: result.organicCount,
    brandRank: brand ? savedRank(brand) : null,
    competitorRanks: Object.fromEntries(competitors.map((c) => [c.competitorId, savedRank(c)])),
    aiOverviewPresent: result.aiOverviewPresent ?? false,
    aiOverviewAsynchronous: result.aiOverviewAsynchronous,
    brandInAiOverview: result.aiOverviewPresent ? (brand?.aiOverviewMentioned ?? false) : null,
    competitorsInAiOverview: competitors
      .filter((c) => c.aiOverviewMentioned)
      .map((c) => c.competitorId as string),
    ...extras,
  }
}

/** 直近の結果の、引用元に入った自社・競合と、生の結果から取り出したほかの枠 */
function serpExtras(
  result: { id: string; aiOverviewPresent: boolean | null },
  referenceDomains: ReadonlyMap<string, string[]>,
  features: ReadonlyMap<
    string,
    { readable: boolean; features: OwnedSerpFeature[]; peopleAlsoAsk: string[] }
  >,
  sites: BrandSites,
): SerpExtras {
  const parsed = features.get(result.id)
  return {
    citedInAiOverview: result.aiOverviewPresent
      ? {
          ...ownersOfDomains(referenceDomains.get(result.id) ?? [], sites),
          referenceCount: referenceDomains.get(result.id)?.length ?? 0,
        }
      : null,
    featuresReadable: parsed?.readable ?? false,
    features: parsed?.features ?? [],
    peopleAlsoAsk: parsed?.peopleAlsoAsk ?? [],
  }
}

/**
 * キーワードの質問ごとに、Google の検索順位・AI による概要・ChatGPT / Gemini の言及率を並べる。
 * ブランドが organizationId の組織のものでなければ空。
 * serpMode / llmMode が live なら、それぞれフェイクの結果は使わない
 */
export async function getSerpComparison(
  organizationId: string,
  brandId: string,
  modes: { serpMode: SerpMode; llmMode: LlmMode },
  options: { today?: string } = {},
): Promise<SerpComparison> {
  const today = options.today ?? todayInTokyo()
  const since = addDays(today, -(SERP_WINDOW_DAYS - 1))
  const [prompts, sites] = await Promise.all([
    keywordPromptsOf(organizationId, brandId),
    brandSitesOf(organizationId, brandId),
  ])
  const promptIds = sites ? prompts.map((p) => p.id) : []
  const brandSites = sites ?? { brandDomain: null, competitors: [] }
  const [results, counts, insights] = await Promise.all([
    latestSerpResults(organizationId, brandId, promptIds, modes.serpMode, { since, until: today }),
    aiMentionCounts(organizationId, brandId, promptIds, modes.llmMode, { since, until: today }),
    getSerpRecentInsights(organizationId, brandId, {
      promptIds,
      sites: brandSites,
      serpMode: modes.serpMode,
      today,
    }),
  ])
  const resultIds = results.map((r) => r.id)
  const [entities, rawFeatures] = await Promise.all([
    entitiesOf(organizationId, brandId, resultIds),
    featuresOf(organizationId, brandId, resultIds),
  ])
  const features = new Map(
    [...rawFeatures].map(([id, f]) => [
      id,
      {
        readable: f.readable,
        features: featureOwners(f.features, brandSites),
        peopleAlsoAsk: f.peopleAlsoAsk,
      },
    ]),
  )
  const noStats: AiOverviewStats = {
    days: 0,
    aiOverviewDays: 0,
    citableDays: 0,
    brandCitedDays: 0,
  }

  const rows = prompts
    .filter((p) => promptIds.includes(p.id))
    .map((p): SerpComparisonRow => {
      const result = results.find((r) => r.promptId === p.id)
      const ai = (provider: Provider) => {
        const row = counts.find((c) => c.promptId === p.id && c.provider === provider)
        const n = row?.n ?? 0
        const mentioned = row?.mentioned ?? 0
        return { n, mentioned, rate: wilsonInterval(mentioned, n).rate }
      }
      return {
        promptId: p.id,
        text: p.text,
        serp: result
          ? toSerpRow(
              result,
              entities.filter((e) => e.serpResultId === result.id),
              serpExtras(result, insights.referenceDomains, features, brandSites),
            )
          : null,
        recent: insights.byPrompt.get(p.id) ?? noStats,
        ai: { openai: ai('openai'), gemini: ai('gemini') },
      }
    })
  return {
    windowDays: SERP_WINDOW_DAYS,
    recentDays: insights.windowDays,
    rows,
    citedDomains: insights.citedDomains,
  }
}

export type SerpComparison = {
  /** 一覧の順位・AI の言及率を、直近何日分から出したか */
  windowDays: number
  /** AI による概要の割合・引用元のランキングを、直近何日分から出したか */
  recentDays: number
  rows: SerpComparisonRow[]
  /** AI による概要でよく引用されているドメイン（直近 recentDays 日、キーワードをまたいで） */
  citedDomains: CitedDomain[]
}
