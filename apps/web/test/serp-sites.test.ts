import { describe, expect, it } from 'vitest'
import {
  type BrandSites,
  citedDomainRanking,
  featureOwners,
  ownersOfDomains,
  recentAiOverviewStats,
} from '@/lib/serp-sites'

const SITES: BrandSites = {
  brandDomain: 'maru.example.com',
  competitors: [
    { id: 'a', name: '競合A', domain: 'a.example' },
    { id: 'b', name: '競合B', domain: null },
  ],
}

describe('ownersOfDomains', () => {
  it('www. やサブドメインも、同じサイトとして自社・競合に数える（順位の照合と同じ）', () => {
    expect(ownersOfDomains(['www.maru.example.com'], SITES)).toEqual({
      brand: true,
      competitorIds: [],
    })
    expect(ownersOfDomains(['blog.a.example', 'hikaku.example'], SITES)).toEqual({
      brand: false,
      competitorIds: ['a'],
    })
  })

  it('似ているだけのドメイン（badmaru.example.com・a.example.evil.test）は数えない', () => {
    expect(ownersOfDomains(['badmaru.example.com', 'a.example.evil.test'], SITES)).toEqual({
      brand: false,
      competitorIds: [],
    })
  })

  it('ドメインが未設定の自社・競合は、どのドメインとも一致しない', () => {
    expect(ownersOfDomains(['maru.example.com'], { brandDomain: null, competitors: [] })).toEqual({
      brand: false,
      competitorIds: [],
    })
  })
})

describe('featureOwners', () => {
  it('枠ごとに、中に入った自社・競合を付ける', () => {
    expect(
      featureOwners(
        [
          { kind: 'featured_snippet', domains: ['www.maru.example.com'] },
          { kind: 'video', domains: ['www.youtube.com'] },
        ],
        SITES,
      ),
    ).toEqual([
      {
        kind: 'featured_snippet',
        domains: ['www.maru.example.com'],
        brand: true,
        competitorIds: [],
      },
      { kind: 'video', domains: ['www.youtube.com'], brand: false, competitorIds: [] },
    ])
  })
})

describe('recentAiOverviewStats', () => {
  it('検索した日数・AI による概要が出た日数・そのうち自社が引用された日数を数える', () => {
    const stats = recentAiOverviewStats(
      [
        { aiOverviewPresent: true, referenceDomains: ['maru.example.com', 'hikaku.example'] },
        { aiOverviewPresent: true, referenceDomains: ['hikaku.example'] },
        // 引用元が読み取れなかった日は、引用されたかどうかの分母に入れない
        { aiOverviewPresent: true, referenceDomains: [] },
        { aiOverviewPresent: false, referenceDomains: [] },
      ],
      SITES.brandDomain,
    )
    expect(stats).toEqual({ days: 4, aiOverviewDays: 3, citableDays: 2, brandCitedDays: 1 })
  })

  it('検索結果がなければ、すべて 0', () => {
    expect(recentAiOverviewStats([], 'maru.example.com')).toEqual({
      days: 0,
      aiOverviewDays: 0,
      citableDays: 0,
      brandCitedDays: 0,
    })
  })
})

describe('citedDomainRanking', () => {
  it('引用された回数（キーワード×日）の多い順に並べ、キーワードの数と、自社・競合の印を付ける', () => {
    const ranking = citedDomainRanking(
      [
        { promptId: 'k1', referenceDomains: ['hikaku.example', 'maru.example.com'] },
        { promptId: 'k1', referenceDomains: ['hikaku.example', 'blog.a.example'] },
        { promptId: 'k2', referenceDomains: ['hikaku.example', 'www.maru.example.com'] },
      ],
      SITES,
    )
    expect(ranking).toEqual([
      { rank: 1, domain: 'hikaku.example', count: 3, keywordCount: 2, owner: null },
      // www. の有無は同じサイトとしてまとめる
      { rank: 2, domain: 'maru.example.com', count: 2, keywordCount: 2, owner: { kind: 'brand' } },
      {
        rank: 3,
        domain: 'blog.a.example',
        count: 1,
        keywordCount: 1,
        owner: { kind: 'competitor', id: 'a' },
      },
    ])
  })

  it('同じ結果の中で同じドメインが何度引用されても、1 回と数える。件数で切る', () => {
    const ranking = citedDomainRanking(
      [{ promptId: 'k1', referenceDomains: ['x.example', 'x.example', 'y.example'] }],
      SITES,
      { limit: 1 },
    )
    expect(ranking).toEqual([
      { rank: 1, domain: 'x.example', count: 1, keywordCount: 1, owner: null },
    ])
  })

  it('御社のサイトが件数の外でも、引用されていれば順位を付けて最後に出す', () => {
    const ranking = citedDomainRanking(
      [
        { promptId: 'k1', referenceDomains: ['x.example', 'y.example'] },
        { promptId: 'k2', referenceDomains: ['x.example', 'y.example', 'maru.example.com'] },
      ],
      SITES,
      { limit: 1 },
    )
    expect(ranking.map((d) => [d.rank, d.domain])).toEqual([
      [1, 'x.example'],
      [3, 'maru.example.com'],
    ])
  })
})
