import { serpResult } from '@llmo/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { brandRankState, competitorRankState } from '@/lib/serp-rank'
import { addDays, todayInTokyo } from '@/lib/stats'
import { getSerpComparison } from '@/server/queries/serp'
import { TestClient } from './helpers'
import { saveSerp, setupBrandWithSerp } from './serp-helpers'

describe('GET /api/brands/:brandId/serp（Google との比較）', () => {
  it('キーワードの質問ごとに、検索順位・AI による概要・AI の言及率を並べる', async () => {
    const { client, brand, keywordId } = await setupBrandWithSerp('serp-owner')
    const competitorA = brand.competitors.find((c) => c.name === '競合A')!
    const competitorB = brand.competitors.find((c) => c.name === '競合B')!

    const res = await client.get(`/api/brands/${brand.id}/serp`)

    expect(res.status).toBe(200)
    // 質問文の質問は出さない。キーワードの質問だけを登録順に
    expect(res.json.rows.map((r: { text: string }) => r.text)).toEqual([
      '会計ソフト おすすめ',
      'クラウド会計 安い',
    ])
    const [withSerp, withoutSerp] = res.json.rows
    expect(withSerp).toMatchObject({
      promptId: keywordId,
      serp: {
        searchedOn: todayInTokyo(),
        organicCount: 3,
        brandRank: { rank: 2, matchedDomain: 'maru.example.com' },
        // 競合B はドメインが未設定なので、照合していない
        competitorRanks: {
          [competitorA.id]: { rank: 5, matchedDomain: 'a.example' },
          [competitorB.id]: { rank: null, matchedDomain: null },
        },
        aiOverviewPresent: true,
        aiOverviewAsynchronous: true,
        brandInAiOverview: true,
        competitorsInAiOverview: [],
      },
    })
    // 1 回の計測で、AI ごとに 1 回答ずつ
    expect(withSerp.ai.openai.n).toBe(1)
    expect(withSerp.ai.gemini.n).toBe(1)
    expect(withoutSerp.serp).toBeNull()
  })

  it('設定で競合のドメインを保存すると、次の検索結果からその競合の順位も照合される', async () => {
    // 昨日の結果を保存しておき、ドメインを入れたあとの今日の検索として保存する
    const today = todayInTokyo()
    const { client, brand, keywordId } = await setupBrandWithSerp(
      'serp-competitor-domain',
      'fake',
      addDays(today, -1),
    )
    const competitorB = brand.competitors.find((c) => c.name === '競合B')!

    // 1 位の hikaku.example を、競合B のサイトとして登録する（入力の形はそろえて保存される）
    const patched = await client.request(
      'PATCH',
      `/api/brands/${brand.id}/competitors/${competitorB.id}`,
      { domain: 'https://www.hikaku.example/' },
    )
    expect(patched.json.competitor.domain).toBe('hikaku.example')
    await saveSerp(keywordId, 'fake', today)

    const res = await client.get(`/api/brands/${brand.id}/serp`)
    const row = res.json.rows.find((r: { promptId: string }) => r.promptId === keywordId)
    expect(row.serp.searchedOn).toBe(today)
    expect(row.serp.competitorRanks[competitorB.id]).toEqual({
      rank: 1,
      matchedDomain: 'hikaku.example',
    })
  })

  it('設定済みの競合のドメインを別の順位のドメインに変えると、次の検索結果の順位が変わる', async () => {
    const today = todayInTokyo()
    const yesterday = addDays(today, -1)
    const { client, brand, keywordId } = await setupBrandWithSerp(
      'serp-domain-change',
      'fake',
      yesterday,
    )
    const competitorA = brand.competitors.find((c) => c.name === '競合A')!
    const rankOf = async () => {
      const res = await client.get(`/api/brands/${brand.id}/serp`)
      const row = res.json.rows.find((r: { promptId: string }) => r.promptId === keywordId)
      return {
        searchedOn: row.serp.searchedOn,
        rank: row.serp.competitorRanks[competitorA.id].rank,
      }
    }
    // 昨日の結果では a.example の 5 位
    expect(await rankOf()).toEqual({ searchedOn: yesterday, rank: 5 })

    await client.request('PATCH', `/api/brands/${brand.id}/competitors/${competitorA.id}`, {
      domain: 'hikaku.example',
    })
    await saveSerp(keywordId, 'fake', today)

    expect(await rankOf()).toEqual({ searchedOn: today, rank: 1 })
  })

  it('結果を保存したあとに追加した競合は、保存済みの結果に順位のキーがない（画面では「未計測」）', async () => {
    const { client, brand, keywordId } = await setupBrandWithSerp('serp-added-later')

    const added = await client.post(`/api/brands/${brand.id}/competitors`, {
      name: '競合C',
      domain: 'c.example',
    })
    const res = await client.get(`/api/brands/${brand.id}/serp`)

    const row = res.json.rows.find((r: { promptId: string }) => r.promptId === keywordId)
    expect(Object.keys(row.serp.competitorRanks)).not.toContain(added.json.competitor.id)
  })

  it('検索のあとに競合のドメインを入れても、保存済みの結果は照合していないまま（画面では「圏外」ではなく「未計測」）', async () => {
    const { client, brand, keywordId } = await setupBrandWithSerp('serp-domain-added-later')
    const competitorB = brand.competitors.find((c) => c.name === '競合B')!

    await client.request('PATCH', `/api/brands/${brand.id}/competitors/${competitorB.id}`, {
      domain: 'hikaku.example',
    })
    const res = await client.get(`/api/brands/${brand.id}/serp`)

    const row = res.json.rows.find((r: { promptId: string }) => r.promptId === keywordId)
    expect(row.serp.competitorRanks[competitorB.id]).toEqual({ rank: null, matchedDomain: null })
  })

  it('自然検索の件数は、その日の結果で取れた件数になる（0 件なら 0）', async () => {
    const today = todayInTokyo()
    const { client, brand, keywordId } = await setupBrandWithSerp(
      'serp-no-results',
      'fake',
      addDays(today, -1),
    )

    await saveSerp(keywordId, 'fake', today, { organic: [], aiOverview: null })
    const res = await client.get(`/api/brands/${brand.id}/serp`)

    const row = res.json.rows.find((r: { promptId: string }) => r.promptId === keywordId)
    expect(row.serp).toMatchObject({
      searchedOn: today,
      organicCount: 0,
      brandRank: { rank: null, matchedDomain: 'maru.example.com' },
    })
  })

  it('自社・競合とも https://WWW.Example.com/ の形で登録しても、照合したドメインは今のドメインと同じとみなされる', async () => {
    const client = new TestClient()
    await client.signUp('serp-domain-notation')
    await client.createOrganization('serp-domain-notation Inc')
    const { json } = await client.post('/api/brands', {
      name: '◯◯会計',
      domain: 'https://WWW.Maru.Example.com/',
      competitors: [{ name: '競合A', domain: 'https://WWW.A.Example/' }],
      prompts: [{ text: '会計ソフト おすすめ', kind: 'keyword' }],
      samplesPerPrompt: 1,
    })
    const brand = json.brand as {
      id: string
      domain: string
      prompts: { id: string }[]
      competitors: { id: string; domain: string }[]
    }
    const competitorA = brand.competitors[0]!
    await saveSerp(brand.prompts[0]!.id, 'fake', todayInTokyo())

    const res = await client.get(`/api/brands/${brand.id}/serp`)

    const { serp } = res.json.rows[0]
    expect(brandRankState(serp, brand.domain)).toEqual({ kind: 'ranked', rank: 2 })
    expect(competitorRankState(serp, competitorA)).toEqual({ kind: 'ranked', rank: 5 })
  })

  it('他の組織のブランドは 404', async () => {
    const { brand } = await setupBrandWithSerp('serp-victim')
    const other = new TestClient()
    await other.signUp('serp-other')
    await other.createOrganization('Other Inc')

    const res = await other.get(`/api/brands/${brand.id}/serp`)

    expect(res.status).toBe(404)
    expect(res.json.error.code).toBe('NOT_FOUND')
  })
})

describe('getSerpComparison', () => {
  it('他の組織の ID を渡すと、空になる（テナントの境界）', async () => {
    const { brand } = await setupBrandWithSerp('serp-tenant')
    const other = new TestClient()
    await other.signUp('serp-tenant-other')
    const otherOrg = await other.createOrganization('Tenant Other Inc')

    const result = await getSerpComparison(otherOrg.json.id, brand.id, {
      serpMode: 'fake',
      llmMode: 'fake',
    })

    expect(result.rows).toEqual([])
  })

  it('本物で検索している組織では、フェイクの結果を出さない。本物の結果は出す', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-live', 'fake')
    const live = { serpMode: 'live' as const, llmMode: 'fake' as const }

    const before = await getSerpComparison(organizationId, brand.id, live)
    expect(before.rows.find((r) => r.promptId === keywordId)?.serp).toBeNull()

    // 本物で取った結果なら出す
    await db.delete(serpResult).where(eq(serpResult.promptId, keywordId))
    await saveSerp(keywordId, 'live', todayInTokyo())
    const after = await getSerpComparison(organizationId, brand.id, live)
    expect(after.rows.find((r) => r.promptId === keywordId)?.serp?.brandRank?.rank).toBe(2)
  })

  it('いちばん新しい日の結果を出し、直近 7 日より前の結果は出さない', async () => {
    const { organizationId, brand, keywordId } = await setupBrandWithSerp('serp-dates')
    const modes = { serpMode: 'fake' as const, llmMode: 'fake' as const }
    const today = todayInTokyo()
    const plus = (days: number) => {
      const d = new Date(`${today}T00:00:00Z`)
      d.setUTCDate(d.getUTCDate() + days)
      return d.toISOString().slice(0, 10)
    }
    await saveSerp(keywordId, 'fake', plus(-3))

    const latest = await getSerpComparison(organizationId, brand.id, modes)
    expect(latest.rows.find((r) => r.promptId === keywordId)?.serp?.searchedOn).toBe(today)

    // 10 日後から見ると、どちらも 7 日より前
    const later = await getSerpComparison(organizationId, brand.id, modes, { today: plus(10) })
    expect(later.rows.find((r) => r.promptId === keywordId)?.serp).toBeNull()
  })
})
