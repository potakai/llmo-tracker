import { describe, expect, it } from 'vitest'
import { keywordOverviewSummary, toKeywordTrendRows } from '@/lib/keyword-trend'

const SITES = {
  brandDomain: 'maru.example.com',
  competitors: [
    { id: 'a', name: '競合A', domain: 'a.example' },
    { id: 'b', name: '競合B', domain: null },
  ],
}

const point = (date: string, rate: number | null) => ({ date, n: 5, rate, low: null, high: null })

describe('toKeywordTrendRows', () => {
  it('日ごとに、Google の順位（自社・競合）と、AI の言及率（%）を 1 行にまとめる', () => {
    const rows = toKeywordTrendRows(
      ['2026-12-01', '2026-12-02', '2026-12-03'],
      new Map([
        [
          '2026-12-01',
          {
            organicCount: 10,
            brandRank: { rank: 3, matchedDomain: 'maru.example.com' },
            competitorRanks: { a: { rank: null, matchedDomain: 'a.example' } },
          },
        ],
        [
          '2026-12-03',
          {
            organicCount: 9,
            // 照合したときのドメインが今と違う → 未計測
            brandRank: { rank: 1, matchedDomain: 'old.example.com' },
            competitorRanks: { a: { rank: 2, matchedDomain: 'a.example' } },
          },
        ],
      ]),
      {
        openai: [point('2026-12-01', 0.4), point('2026-12-02', null), point('2026-12-03', 0.6)],
        gemini: [point('2026-12-01', 0.2), point('2026-12-02', 0.25), point('2026-12-03', 0)],
      },
      SITES,
    )
    expect(rows).toEqual([
      {
        date: '2026-12-01',
        brand: 3,
        competitors: { a: null, b: null },
        labels: {
          brand: '3位',
          competitors: { a: '上位10位までに入っていない', b: 'ドメイン未設定' },
        },
        openai: 40,
        gemini: 20,
      },
      {
        date: '2026-12-02',
        brand: null,
        competitors: { a: null, b: null },
        labels: { brand: '結果なし', competitors: { a: '結果なし', b: '結果なし' } },
        openai: null,
        gemini: 25,
      },
      {
        date: '2026-12-03',
        brand: null,
        competitors: { a: 2, b: null },
        labels: { brand: '未計測', competitors: { a: '2位', b: 'ドメイン未設定' } },
        openai: 60,
        gemini: 0,
      },
    ])
  })
})

describe('keywordOverviewSummary', () => {
  it('検索した日のうち、AI による概要が出た日・名前が出た日・引用元が取れた日・引用された日を数える', () => {
    const summary = keywordOverviewSummary(
      [
        { aiOverviewPresent: true, brandNamed: true, referenceDomains: ['www.maru.example.com'] },
        { aiOverviewPresent: true, brandNamed: false, referenceDomains: ['hikaku.example'] },
        { aiOverviewPresent: true, brandNamed: true, referenceDomains: [] },
        // 本文を読めず、名前が出たか判定していない日は、名前の分母に入れない
        { aiOverviewPresent: true, brandNamed: null, referenceDomains: [] },
        { aiOverviewPresent: false, brandNamed: null, referenceDomains: [] },
      ],
      'maru.example.com',
    )
    expect(summary).toEqual({
      days: 5,
      aiOverviewDays: 4,
      judgedDays: 3,
      namedDays: 2,
      citableDays: 2,
      brandCitedDays: 1,
    })
  })
})
