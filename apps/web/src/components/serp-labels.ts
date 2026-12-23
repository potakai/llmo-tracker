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
