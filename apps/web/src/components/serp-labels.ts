import type { SerpFeatureKind } from '@llmo/serp'

/** 検索結果のほかの枠の名前と、クライアント向けの短い説明 */
export const SERP_FEATURE_LABEL: Record<SerpFeatureKind, { name: string; description: string }> = {
  featured_snippet: {
    name: '強調スニペット',
    description: '検索結果のいちばん上に、質問への答えとしてページの一部を抜き出して大きく出す枠',
  },
  people_also_ask: {
    name: '他の人はこちらも質問',
    description: '検索した言葉に関連する質問と、その答えのページを折りたたんで並べる枠',
  },
  local_pack: {
    name: '地図とお店の一覧',
    description: '地図と一緒に、近くのお店・事務所を並べる枠（ローカルパック）',
  },
  video: { name: '動画', description: 'YouTube などの動画を並べる枠' },
  images: { name: '画像', description: '画像を並べる枠。画像を押すと載っているページが開く' },
  top_stories: { name: 'トップニュース', description: 'ニュースの記事を並べる枠' },
}

/** 一覧に列として出す枠の順番 */
export const SERP_FEATURE_ORDER: SerpFeatureKind[] = [
  'featured_snippet',
  'people_also_ask',
  'local_pack',
  'video',
  'images',
  'top_stories',
]

/** 自社・競合の ID から、画面に出す名前を並べる（御社が先） */
export function ownerNames(
  owners: { brand: boolean; competitorIds: readonly string[] },
  competitors: readonly { id: string; name: string }[],
): string[] {
  return [
    ...(owners.brand ? ['御社'] : []),
    ...competitors.filter((c) => owners.competitorIds.includes(c.id)).map((c) => c.name),
  ]
}

/** 枠・引用元に入った自社・競合の文言（text）と、照合していない自社・競合の補足（note） */
export type SiteMatchText = { text: string; note?: string }

/**
 * 枠や引用元に、御社・競合のサイトが入ったかの文言。
 * ドメインが未設定の御社・競合は照合していないので、「入らなかった」に含めず、補足で伝える
 */
export function siteMatchText(
  owners: { brand: boolean; competitorIds: readonly string[] },
  sites: {
    brandDomain: string | null
    competitors: readonly { id: string; name: string; domain: string | null }[]
  },
  /** 中のサイトを何件読み取れたか。0 なら照合できないので、unreadable の文言を出す */
  readable: { siteCount: number; unreadable: string } = { siteCount: 1, unreadable: '' },
): SiteMatchText {
  if (readable.siteCount === 0) return { text: readable.unreadable }
  const unchecked = [
    ...(sites.brandDomain ? [] : ['御社']),
    ...sites.competitors.filter((c) => !c.domain).map((c) => c.name),
  ]
  const note =
    unchecked.length > 0
      ? `${unchecked.join('、')}はドメインが未設定のため、照合していません`
      : undefined
  const names = ownerNames(owners, sites.competitors)
  if (names.length > 0) return withNote(`${names.join('、')}が入った`, note)
  const checked = [
    ...(sites.brandDomain ? ['御社'] : []),
    ...(sites.competitors.some((c) => c.domain) ? ['競合'] : []),
  ]
  if (checked.length === 0) return { text: 'ドメイン未設定のため照合していません' }
  return withNote(`${checked.join('・')}は入らなかった`, note)
}

const withNote = (text: string, note: string | undefined): SiteMatchText =>
  note ? { text, note } : { text }
