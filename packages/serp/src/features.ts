import { z } from 'zod'
import { STATUS } from './dataforseo-constants'

/**
 * 検索結果の、自然検索と AI による概要以外の枠（SERP features）。
 * 形は https://docs.dataforseo.com/v3/serp/google/organic/task_get/advanced/ の各項目に合わせている
 */
export const SERP_FEATURE_KINDS = [
  'featured_snippet',
  'people_also_ask',
  'local_pack',
  'video',
  'images',
  'top_stories',
] as const

export type SerpFeatureKind = (typeof SERP_FEATURE_KINDS)[number]

/** その結果に出た枠 1 種類分 */
export type SerpFeature = {
  kind: SerpFeatureKind
  /** 枠の中に出たサイトのホスト名（小文字。www. は付いたまま。出た順で重複なし） */
  domains: string[]
}

export type ParsedSerpFeatures = {
  /**
   * 結果として読めたか。結果がオブジェクトでない・items が配列でないときは false
   * （「枠が出なかった」と区別する。検索結果が 0 件で items がない・null の結果は true）
   */
  readable: boolean
  /** 出た枠（出た順。同じ種類の項目は 1 つにまとめる） */
  features: SerpFeature[]
  /** 「他の人はこちらも質問」の質問文（出た順で重複なし） */
  peopleAlsoAsk: string[]
}

const resultSchema = z.object({
  items: z.array(z.unknown()).nullish(),
  items_count: z.unknown().optional(),
  status_code: z.unknown().optional(),
})

const featureItemSchema = z.object({
  type: z.enum(SERP_FEATURE_KINDS),
  domain: z.unknown().optional(),
  url: z.unknown().optional(),
  items: z.unknown().optional(),
})

/** 枠の中の 1 件（サイトの場所だけ見る） */
const siteSchema = z.object({ domain: z.unknown().optional(), url: z.unknown().optional() })

const peopleAlsoAskElementSchema = z.object({
  type: z.literal('people_also_ask_element'),
  title: z.unknown().optional(),
  expanded_element: z.unknown().optional(),
})

/**
 * task_get/advanced の結果（tasks[].result[0]）から、ほかの枠と「他の人はこちらも質問」の質問文を取り出す。
 * 外から来たデータなので、形の合わない項目・要素は読み飛ばす（枠が出たことは残す）
 */
export function parseSerpFeatures(result: unknown): ParsedSerpFeatures {
  const parsed = resultSchema.safeParse(result)
  if (!parsed.success || !isReadableShape(parsed.data)) {
    return { readable: false, features: [], peopleAlsoAsk: [] }
  }
  const items = parsed.data.items ?? []
  // 外のデータは件数が分からないので、引数への展開（push(...list)）は使わず 1 件ずつ足す
  const byKind = new Map<SerpFeatureKind, Set<string>>()
  const questions = new Set<string>()
  for (const raw of items) {
    const item = featureItemSchema.safeParse(raw)
    if (!item.success) continue
    const { type } = item.data
    const domains = byKind.get(type) ?? new Set<string>()
    for (const domain of domainsOf(item.data)) domains.add(domain)
    byKind.set(type, domains)
    if (type === 'people_also_ask') {
      for (const question of questionsOf(item.data.items)) questions.add(question)
    }
  }
  return {
    readable: true,
    features: [...byKind].map(([kind, domains]) => ({ kind, domains: [...domains] })),
    peopleAlsoAsk: [...questions],
  }
}

/**
 * 結果として読める形か（形が変わったら、「枠が出なかった」と言わないため）。
 * - items に項目があれば、種類（type）のある項目が 1 つでもあること
 * - items が空なら、0 件だと分かること：件数（items_count）が 0、items が明示されている（null・空の配列）、
 *   または検索結果 0 件（40102）のときに保存するタスクそのもの
 */
function isReadableShape(result: z.infer<typeof resultSchema>): boolean {
  const items = result.items ?? []
  if (items.length > 0) {
    return items.some((item) => {
      const type = typeOf(item)
      return typeof type === 'string' && type !== ''
    })
  }
  if (result.items_count !== undefined) return result.items_count === 0
  if (result.items !== undefined) return true
  return result.status_code === STATUS.NO_SEARCH_RESULTS
}

/**
 * 枠の中のサイトをどこから読むか。
 * - own：項目そのものの domain / url（お店 1 件ごと・強調スニペットのように、項目が 1 つのサイトのもの）
 * - children：items の中の、決まった種類の要素だけ（知らない種類の要素は、別の意味のリンクかもしれないので数えない）
 */
const SITE_SOURCE: Record<SerpFeatureKind, { own: boolean; childType: string | null }> = {
  featured_snippet: { own: true, childType: null },
  local_pack: { own: true, childType: null },
  people_also_ask: { own: false, childType: 'people_also_ask_element' },
  video: { own: false, childType: 'video_element' },
  images: { own: false, childType: 'images_element' },
  top_stories: { own: false, childType: 'top_stories_element' },
}

/** 「他の人はこちらも質問」の答えの、ページの要素（AI による概要の答えなど、ほかの種類は数えない） */
const PAA_EXPANDED_TYPE = 'people_also_ask_expanded_element'

function domainsOf(item: z.infer<typeof featureItemSchema>): string[] {
  const source = SITE_SOURCE[item.type]
  const own = source.own ? [siteHost(item)] : []
  const { childType } = source
  // 子要素を持たない枠は、items の中を見ない（種類が null・ない要素を数えないため）
  if (childType === null) return own.filter((d): d is string => d !== null)
  const children = arrayOf(item.items)
    .filter((child) => typeOf(child) === childType)
    .flatMap((child) => {
      if (item.type !== 'people_also_ask') return [siteHost(child)]
      const paa = peopleAlsoAskElementSchema.safeParse(child)
      if (!paa.success) return []
      return arrayOf(paa.data.expanded_element)
        .filter((e) => typeOf(e) === PAA_EXPANDED_TYPE)
        .map(siteHost)
    })
  return [...own, ...children].filter((d): d is string => d !== null)
}

const typeOf = (value: unknown): unknown =>
  typeof value === 'object' && value !== null ? (value as { type?: unknown }).type : undefined

function questionsOf(items: unknown): string[] {
  return arrayOf(items).flatMap((child) => {
    const paa = peopleAlsoAskElementSchema.safeParse(child)
    if (!paa.success || typeof paa.data.title !== 'string') return []
    const title = paa.data.title.trim()
    return title ? [title] : []
  })
}

/**
 * 要素のサイトのホスト名。domain がホスト名として読めればそれ、読めなければ url のホスト名。
 * どちらもなければ null
 */
function siteHost(value: unknown): string | null {
  const site = siteSchema.safeParse(value)
  if (!site.success) return null
  const { domain, url } = site.data
  return (typeof domain === 'string' ? hostOfDomain(domain) : null) ?? hostOfUrl(url)
}

/** ホスト名だけの文字列なら、小文字・末尾の . なしにそろえて返す（パスや @ などが混ざっていれば null） */
function hostOfDomain(domain: string): string | null {
  const host = domain.trim().toLowerCase().replace(/\.$/, '')
  if (!HOST_PATTERN.test(host)) return null
  return host
}

function hostOfUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null
  try {
    return hostOfDomain(new URL(url).hostname)
  } catch {
    return null
  }
}

/** ホスト名に使える文字（国際化ドメインは URL のホスト名と同じく punycode のもの） */
const HOST_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/

const arrayOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
