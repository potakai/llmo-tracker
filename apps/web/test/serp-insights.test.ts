import { organization, serpResult } from '@llmo/db'
import type { ParsedSerp } from '@llmo/serp'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { addDays, todayInTokyo } from '@/lib/stats'
import { DEMO_METADATA } from '@/server/demo'
import { getSerpComparison } from '@/server/queries/serp'
import { TestClient } from './helpers'
import { SERP, saveSerp, setupBrandWithSerp } from './serp-helpers'

const FAKE_MODES = { serpMode: 'fake', llmMode: 'fake' } as const

/** AI による概要が出ない日の結果 */
const NO_OVERVIEW: ParsedSerp = { organic: SERP.organic, aiOverview: null }

/** 引用元に競合A（サブドメイン）と比較サイトだけが入る日の結果 */
const COMPETITOR_CITED: ParsedSerp = {
  organic: SERP.organic,
  aiOverview: {
    asynchronous: false,
    text: '会計ソフトなら競合Aが人気です。',
    references: [
      { url: 'https://blog.a.example/best', title: null },
      { url: 'https://hikaku.example/', title: null },
    ],
  },
}

/** 生の結果：強調スニペットに御社、他の人はこちらも質問に競合A、動画は御社・競合とも入らない */
const RAW_WITH_FEATURES = {
  keyword: '会計ソフト おすすめ',
  items: [
    {
      type: 'featured_snippet',
      domain: 'www.maru.example.com',
      url: 'https://www.maru.example.com/guide',
    },
    {
      type: 'people_also_ask',
      items: [
        {
          type: 'people_also_ask_element',
          title: '会計ソフトはどれがいい？',
          expanded_element: [
            {
              type: 'people_also_ask_expanded_element',
              domain: 'blog.a.example',
              url: 'https://blog.a.example/',
            },
          ],
        },
        { type: 'people_also_ask_element', title: '無料の会計ソフトはある？' },
      ],
    },
    { type: 'video', items: [{ type: 'video_element', url: 'https://www.youtube.com/watch?v=1' }] },
  ],
}

const rowOf = <T extends { promptId: string }>(rows: T[], promptId: string) =>
  rows.find((r) => r.promptId === promptId)

describe('Google との比較：AI による概要の引用元', () => {
  it('引用元に、www. やサブドメインのサイトも自社・競合として数える', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-cited')
    const competitorA = brand.competitors.find((c) => c.name === '競合A')!
    const tomorrow = addDays(todayInTokyo(), 1)

    // 今日：引用元は www.maru.example.com（御社）
    const today = await getSerpComparison(organizationId, brand.id, FAKE_MODES)
    expect(rowOf(today.rows, keywordId)).toMatchObject({
      serp: { citedInAiOverview: { brand: true, competitorIds: [], referenceCount: 1 } },
    })

    // 明日：引用元は blog.a.example（競合A）
    await saveSerp(keywordId, 'fake', tomorrow, COMPETITOR_CITED)
    const next = await getSerpComparison(organizationId, brand.id, FAKE_MODES, { today: tomorrow })
    expect(rowOf(next.rows, keywordId)).toMatchObject({
      serp: {
        citedInAiOverview: { brand: false, competitorIds: [competitorA.id], referenceCount: 2 },
      },
    })
  })

  it('AI による概要が出たのに引用元が 1 つもない結果では、引用元の数が 0 と分かる', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-cited-empty')
    const tomorrow = addDays(todayInTokyo(), 1)
    await saveSerp(keywordId, 'fake', tomorrow, {
      organic: SERP.organic,
      aiOverview: { asynchronous: false, text: '会計ソフトは比べて選びましょう。', references: [] },
    })

    const result = await getSerpComparison(organizationId, brand.id, FAKE_MODES, {
      today: tomorrow,
    })

    expect(rowOf(result.rows, keywordId)?.serp?.citedInAiOverview).toEqual({
      brand: false,
      competitorIds: [],
      referenceCount: 0,
    })
  })

  it('指定した日より後の結果は、直近の結果にも 30 日の割合にも入れない', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-future')
    const today = todayInTokyo()
    await saveSerp(keywordId, 'fake', addDays(today, 1), NO_OVERVIEW)
    await saveSerp(keywordId, 'fake', addDays(today, 2), COMPETITOR_CITED)

    const result = await getSerpComparison(organizationId, brand.id, FAKE_MODES, { today })

    const row = rowOf(result.rows, keywordId)
    expect(row?.serp?.searchedOn).toBe(today)
    expect(row?.recent).toEqual({ days: 1, aiOverviewDays: 1, citableDays: 1, brandCitedDays: 1 })
    expect(result.citedDomains.map((d) => d.domain)).toEqual(['maru.example.com'])
  })

  it('AI による概要が出なかった結果では、引用元の判定は null', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-cited-none')
    const tomorrow = addDays(todayInTokyo(), 1)
    await saveSerp(keywordId, 'fake', tomorrow, NO_OVERVIEW)

    const result = await getSerpComparison(organizationId, brand.id, FAKE_MODES, {
      today: tomorrow,
    })

    expect(rowOf(result.rows, keywordId)?.serp?.citedInAiOverview).toBeNull()
  })

  it('直近 30 日の、AI による概要が出た日数と、御社が引用された日数を出す（30 日より前は数えない）', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-recent')
    const today = todayInTokyo()
    // 今日（御社が引用）に加えて、3 日前（競合だけ）、5 日前（出ない）、40 日前（範囲外。御社が引用）
    await saveSerp(keywordId, 'fake', addDays(today, -3), COMPETITOR_CITED)
    await saveSerp(keywordId, 'fake', addDays(today, -5), NO_OVERVIEW)
    await saveSerp(keywordId, 'fake', addDays(today, -40))

    const result = await getSerpComparison(organizationId, brand.id, FAKE_MODES)

    expect(result.recentDays).toBe(30)
    expect(rowOf(result.rows, keywordId)?.recent).toEqual({
      days: 3,
      aiOverviewDays: 2,
      citableDays: 2,
      brandCitedDays: 1,
    })
    // 結果のないキーワードは 0 日
    const other = result.rows.find((r) => r.promptId !== keywordId)
    expect(other?.recent).toEqual({
      days: 0,
      aiOverviewDays: 0,
      citableDays: 0,
      brandCitedDays: 0,
    })
  })

  it('よく引用されるドメインを多い順に並べ、自社・競合に印を付ける', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-ranking')
    const competitorA = brand.competitors.find((c) => c.name === '競合A')!
    const today = todayInTokyo()
    await saveSerp(keywordId, 'fake', addDays(today, -1), COMPETITOR_CITED)
    await saveSerp(keywordId, 'fake', addDays(today, -2), COMPETITOR_CITED)

    const { citedDomains } = await getSerpComparison(organizationId, brand.id, FAKE_MODES)

    // 同じ回数なら、ドメインの名前順
    expect(citedDomains.map((d) => [d.domain, d.count, d.owner])).toEqual([
      ['blog.a.example', 2, { kind: 'competitor', id: competitorA.id }],
      ['hikaku.example', 2, null],
      ['maru.example.com', 1, { kind: 'brand' }],
    ])
  })
})

describe('Google との比較：検索結果のほかの枠', () => {
  it('生の結果から、枠と、枠の中の自社・競合、他の人はこちらも質問の質問文を出す', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-features')
    const competitorA = brand.competitors.find((c) => c.name === '競合A')!
    const tomorrow = addDays(todayInTokyo(), 1)
    await saveSerp(keywordId, 'fake', tomorrow, SERP, RAW_WITH_FEATURES)

    const result = await getSerpComparison(organizationId, brand.id, FAKE_MODES, {
      today: tomorrow,
    })

    const serp = rowOf(result.rows, keywordId)?.serp
    expect(serp?.features).toEqual([
      {
        kind: 'featured_snippet',
        domains: ['www.maru.example.com'],
        brand: true,
        competitorIds: [],
      },
      {
        kind: 'people_also_ask',
        domains: ['blog.a.example'],
        brand: false,
        competitorIds: [competitorA.id],
      },
      { kind: 'video', domains: ['www.youtube.com'], brand: false, competitorIds: [] },
    ])
    expect(serp?.peopleAlsoAsk).toEqual(['会計ソフトはどれがいい？', '無料の会計ソフトはある？'])
    expect(serp?.featuresReadable).toBe(true)
  })

  it.each([
    ['null', null],
    ['文字列', 'broken'],
    ['items が配列でない', { items: { type: 'featured_snippet' } }],
    ['形の合わない項目だけ', { items: [null, 1, { type: 'people_also_ask', items: 'x' }] }],
  ])('生の結果の形が違っても（%s）落ちずに、枠なしとして出す', async (_, raw) => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-raw-shape')
    const tomorrow = addDays(todayInTokyo(), 1)
    await saveSerp(keywordId, 'fake', tomorrow, SERP, raw)

    const result = await getSerpComparison(organizationId, brand.id, FAKE_MODES, {
      today: tomorrow,
    })

    const serp = rowOf(result.rows, keywordId)?.serp
    expect(serp?.peopleAlsoAsk).toEqual([])
    expect(serp?.features.every((f) => f.domains.length === 0)).toBe(true)
  })

  it('生の結果が結果として読めない形なら、「枠が出なかった」と区別できる', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-raw-unreadable')
    const tomorrow = addDays(todayInTokyo(), 1)
    await saveSerp(keywordId, 'fake', tomorrow, SERP, { items: 'unexpected' })

    const result = await getSerpComparison(organizationId, brand.id, FAKE_MODES, {
      today: tomorrow,
    })

    expect(rowOf(result.rows, keywordId)?.serp?.featuresReadable).toBe(false)
  })
})

describe('Google との比較：テナントの境界と、本物の組織', () => {
  it('他の組織の ID を渡すと、引用元のランキングも空になる', async () => {
    const { brand } = await setupBrandWithSerp('serp-insights-tenant')
    const other = new TestClient()
    await other.signUp('serp-insights-tenant-other')
    const otherOrg = await other.createOrganization('Insights Other Inc')

    const result = await getSerpComparison(otherOrg.json.id, brand.id, FAKE_MODES)

    expect(result.rows).toEqual([])
    expect(result.citedDomains).toEqual([])
  })

  it('本物で検索している組織では、フェイクの結果を割合にもランキングにも入れない', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-insights-live')
    const live = { serpMode: 'live', llmMode: 'fake' } as const

    const before = await getSerpComparison(organizationId, brand.id, live)
    expect(rowOf(before.rows, keywordId)?.recent.days).toBe(0)
    expect(before.citedDomains).toEqual([])

    await db.delete(serpResult).where(eq(serpResult.promptId, keywordId))
    await saveSerp(keywordId, 'live', todayInTokyo())
    const after = await getSerpComparison(organizationId, brand.id, live)
    expect(rowOf(after.rows, keywordId)?.recent).toEqual({
      days: 1,
      aiOverviewDays: 1,
      citableDays: 1,
      brandCitedDays: 1,
    })
    expect(after.citedDomains.map((d) => d.domain)).toEqual(['maru.example.com'])
  })
})

describe('他の人はこちらも質問から、質問を追加する', () => {
  it('今の質問の追加 API で、質問文として追加できる', async () => {
    const { client, brand } = await setupBrandWithSerp('serp-paa-add')

    const res = await client.post(`/api/brands/${brand.id}/prompts`, {
      text: '会計ソフトはどれがいい？',
      kind: 'question',
    })

    expect(res.status).toBe(201)
    expect(res.json.prompt).toMatchObject({ text: '会計ソフトはどれがいい？', kind: 'question' })
  })

  it('デモの組織では 403', async () => {
    const { client, brand, organizationId } = await setupBrandWithSerp('serp-paa-demo')
    await db
      .update(organization)
      .set({ metadata: DEMO_METADATA })
      .where(eq(organization.id, organizationId))

    const res = await client.post(`/api/brands/${brand.id}/prompts`, {
      text: '会計ソフトはどれがいい？',
      kind: 'question',
    })

    expect(res.status).toBe(403)
    expect(res.json.error.code).toBe('DEMO_READ_ONLY')
    // 見ることはできる
    expect((await client.get(`/api/brands/${brand.id}/serp`)).status).toBe(200)
  })
})
