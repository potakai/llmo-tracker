import { serpResult } from '@llmo/db'
import type { ParsedSerp } from '@llmo/serp'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { addDays, todayInTokyo } from '@/lib/stats'
import { getSerpKeywordDetail } from '@/server/queries/serp-keyword'
import { TestClient } from './helpers'
import { SERP, saveSerp, setupBrandWithSerp } from './serp-helpers'

const FAKE = { serpMode: 'fake', llmMode: 'fake', days: 30 } as const

/** 生の結果：上位 3 件（御社は www. 付きで 2 位） */
const RAW = {
  items: [
    {
      type: 'organic',
      rank_group: 1,
      rank_absolute: 2,
      domain: 'hikaku.example',
      url: 'https://hikaku.example/',
      title: '比較ナビ',
    },
    {
      type: 'organic',
      rank_group: 2,
      rank_absolute: 3,
      domain: 'www.maru.example.com',
      url: 'https://www.maru.example.com/',
      title: '◯◯会計 公式',
    },
    {
      type: 'organic',
      rank_group: 5,
      rank_absolute: 6,
      domain: 'a.example',
      url: 'https://a.example/',
      title: null,
    },
  ],
}

/** 御社が 7 位で、AI による概要が出ない日 */
const RANK_7: ParsedSerp = {
  organic: [
    {
      rank: 7,
      rankAbsolute: 8,
      domain: 'maru.example.com',
      url: 'https://maru.example.com/',
      title: null,
    },
  ],
  aiOverview: null,
}

describe('getSerpKeywordDetail', () => {
  it('日ごとの順位と言及率、AI による概要の割合、直近の上位 10 件と AI による概要を返す', async () => {
    const today = todayInTokyo()
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('kw-detail')
    const competitorA = brand.competitors.find((c) => c.name === '競合A')!
    await db.delete(serpResult).where(eq(serpResult.promptId, keywordId))
    await saveSerp(keywordId, 'fake', addDays(today, -2), RANK_7)
    await saveSerp(keywordId, 'fake', today, SERP, RAW)

    const detail = await getSerpKeywordDetail(organizationId, brand.id, keywordId, FAKE)

    expect(detail?.prompt).toEqual({ id: keywordId, text: '会計ソフト おすすめ', archived: false })
    expect(detail?.trend).toHaveLength(30)
    const [twoDaysAgo, yesterday, latest] = detail!.trend.slice(-3)
    expect(twoDaysAgo).toMatchObject({ brand: 7, competitors: { [competitorA.id]: null } })
    expect(yesterday).toMatchObject({ brand: null, labels: { brand: '結果なし' } })
    expect(latest).toMatchObject({ brand: 2, competitors: { [competitorA.id]: 5 } })
    // 今日の計測（ChatGPT・Gemini 1 回答ずつ）の言及率が、同じ行に入る
    expect(latest?.openai).not.toBeNull()
    expect(latest?.gemini).not.toBeNull()

    expect(detail?.summary).toEqual({
      days: 2,
      aiOverviewDays: 1,
      judgedDays: 1,
      namedDays: 1,
      citableDays: 1,
      brandCitedDays: 1,
    })
    expect(detail?.latest).toMatchObject({
      searchedOn: today,
      organic: [
        { rank: 1, domain: 'hikaku.example', title: '比較ナビ', owner: null },
        { rank: 2, domain: 'www.maru.example.com', title: '◯◯会計 公式', owner: { kind: 'brand' } },
        { rank: 5, domain: 'a.example', owner: { kind: 'competitor', id: competitorA.id } },
      ],
      aiOverview: {
        text: '会計ソフトなら◯◯会計が人気です。',
        references: [{ domain: 'maru.example.com', owner: { kind: 'brand' } }],
      },
    })
  })

  it('上位 10 件には、順位が 10 位までのものだけを出す（生の結果に 11 位以下が混ざっていても）', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('kw-detail-top10')
    const tomorrow = addDays(todayInTokyo(), 1)
    const organic = (rank: number) => ({
      type: 'organic',
      rank_group: rank,
      rank_absolute: rank + 1,
      domain: `r${rank}.example`,
      url: `https://r${rank}.example/`,
    })
    await saveSerp(keywordId, 'fake', tomorrow, SERP, {
      items: [organic(12), organic(3), organic(11), organic(1)],
    })

    const detail = await getSerpKeywordDetail(organizationId, brand.id, keywordId, {
      ...FAKE,
      today: tomorrow,
    })

    expect(detail?.latest?.organic.map((o) => o.rank)).toEqual([1, 3])
  })

  it('90 日を選ぶと 90 日分の行を返す', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('kw-detail-90')
    const detail = await getSerpKeywordDetail(organizationId, brand.id, keywordId, {
      ...FAKE,
      days: 90,
    })
    expect(detail?.trend).toHaveLength(90)
    expect(detail?.trend.at(-1)?.date).toBe(todayInTokyo())
  })

  it.each([
    ['null', null],
    ['文字列', 'broken'],
    ['items が配列でない', { items: 'x' }],
  ])('生の結果の形が違っても（%s）落ちず、上位 10 件は空になる', async (_, raw) => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('kw-detail-raw')
    const tomorrow = addDays(todayInTokyo(), 1)
    await saveSerp(keywordId, 'fake', tomorrow, SERP, raw)

    const detail = await getSerpKeywordDetail(organizationId, brand.id, keywordId, {
      ...FAKE,
      today: tomorrow,
    })

    expect(detail?.latest?.organic).toEqual([])
    expect(detail?.latest?.aiOverview?.text).toBe('会計ソフトなら◯◯会計が人気です。')
  })

  it('本物で検索している組織では、フェイクの結果を推移にも直近の結果にも出さない', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('kw-detail-live')

    const detail = await getSerpKeywordDetail(organizationId, brand.id, keywordId, {
      ...FAKE,
      serpMode: 'live',
    })

    expect(detail?.latest).toBeNull()
    expect(detail?.trend.every((r) => r.brand === null)).toBe(true)
    expect(detail?.summary.days).toBe(0)
  })

  it('質問文の質問・他の組織の ID では null（テナントの境界）', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('kw-detail-tenant')
    const question = brand.prompts.find((p) => p.kind === 'question')!
    const other = new TestClient()
    await other.signUp('kw-detail-tenant-other')
    const otherOrg = await other.createOrganization('Keyword Other Inc')

    expect(await getSerpKeywordDetail(organizationId, brand.id, question.id, FAKE)).toBeNull()
    expect(await getSerpKeywordDetail(otherOrg.json.id, brand.id, keywordId, FAKE)).toBeNull()
  })
})

describe('GET /api/brands/:brandId/serp/:promptId（キーワードの詳細）', () => {
  it('自分のブランドのキーワードなら 200。期間は 30・90 日だけ', async () => {
    const { client, brand, keywordId } = await setupBrandWithSerp('kw-api')

    const res = await client.get(`/api/brands/${brand.id}/serp/${keywordId}?days=90`)
    expect(res.status).toBe(200)
    expect(res.json.trend).toHaveLength(90)

    expect((await client.get(`/api/brands/${brand.id}/serp/${keywordId}?days=7`)).status).toBe(400)
  })

  it('他の組織のブランドのキーワードの詳細は 404', async () => {
    const { brand, keywordId } = await setupBrandWithSerp('kw-api-victim')
    const other = new TestClient()
    await other.signUp('kw-api-other')
    await other.createOrganization('Kw Other Inc')

    const res = await other.get(`/api/brands/${brand.id}/serp/${keywordId}`)

    expect(res.status).toBe(404)
    expect(res.json.error.code).toBe('NOT_FOUND')
  })

  it('自分のブランドの URL でも、他の組織のキーワードの ID なら 404', async () => {
    const victim = await setupBrandWithSerp('kw-api-victim2')
    const mine = await setupBrandWithSerp('kw-api-mine')

    const res = await mine.client.get(`/api/brands/${mine.brand.id}/serp/${victim.keywordId}`)

    expect(res.status).toBe(404)
  })
})
