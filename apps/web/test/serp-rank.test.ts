import { describe, expect, it } from 'vitest'
import { brandRankState, competitorRankState, rankLabel } from '@/lib/serp-rank'

describe('competitorRankState（Google の順位のセルに何を出すか）', () => {
  const serp = {
    organicCount: 10,
    competitorRanks: {
      ranked: { rank: 3, matchedDomain: 'ranked.example' },
      outside: { rank: null, matchedDomain: 'outside.example' },
      noDomainAtSearch: { rank: null, matchedDomain: null },
    },
  }

  it('競合のドメインが未設定なら、結果があっても「ドメイン未設定」になる', () => {
    expect(competitorRankState(serp, { id: 'ranked', domain: null })).toEqual({
      kind: 'noDomain',
    })
  })

  it('保存済みの結果にその競合のキーがなければ（結果のあとに追加した競合）、「未計測」になる', () => {
    expect(competitorRankState(serp, { id: 'added-later', domain: 'later.example' })).toEqual({
      kind: 'notMeasured',
    })
  })

  it('検索したときにドメインが未設定で、あとからドメインを入れた競合は、「圏外」ではなく「未計測」になる', () => {
    expect(competitorRankState(serp, { id: 'noDomainAtSearch', domain: 'later.example' })).toEqual({
      kind: 'notMeasured',
    })
  })

  it('検索したあとにドメインを変えた競合は、前のドメインの順位を出さず「未計測」になる', () => {
    expect(competitorRankState(serp, { id: 'ranked', domain: 'changed.example' })).toEqual({
      kind: 'notMeasured',
    })
  })

  it('今のドメインで照合して見つからなければ、取れた自然検索の件数と一緒に「見つからない」になる', () => {
    expect(competitorRankState(serp, { id: 'outside', domain: 'outside.example' })).toEqual({
      kind: 'notFound',
      organicCount: 10,
    })
  })

  it('自然検索の件数が空（件数を保存する前の結果）なら、「未計測」になる', () => {
    const before = { ...serp, organicCount: null }

    expect(competitorRankState(before, { id: 'outside', domain: 'outside.example' })).toEqual({
      kind: 'notMeasured',
    })
  })

  it('順位があれば、その順位になる', () => {
    expect(competitorRankState(serp, { id: 'ranked', domain: 'ranked.example' })).toEqual({
      kind: 'ranked',
      rank: 3,
    })
  })
})

describe('brandRankState（自社の順位のセルに何を出すか）', () => {
  it('自然検索が 9 件の結果で見つからなければ、件数 9 の「見つからない」になる', () => {
    const serp = { organicCount: 9, brandRank: { rank: null, matchedDomain: 'maru.example' } }

    expect(brandRankState(serp, 'maru.example')).toEqual({ kind: 'notFound', organicCount: 9 })
  })

  it('自然検索が 0 件（結果なし）なら、件数 0 の「見つからない」になる', () => {
    const serp = { organicCount: 0, brandRank: { rank: null, matchedDomain: 'maru.example' } }

    expect(brandRankState(serp, 'maru.example')).toEqual({ kind: 'notFound', organicCount: 0 })
  })

  it('自然検索の件数が空（件数を保存する前の結果）なら、「未計測」になる', () => {
    const serp = { organicCount: null, brandRank: { rank: null, matchedDomain: 'maru.example' } }

    expect(brandRankState(serp, 'maru.example')).toEqual({ kind: 'notMeasured' })
  })

  it('自社のドメインが未設定なら、「ドメイン未設定」になる', () => {
    const serp = { organicCount: 10, brandRank: { rank: 2, matchedDomain: 'maru.example' } }

    expect(brandRankState(serp, null)).toEqual({ kind: 'noDomain' })
  })

  it('検索したあとに自社のドメインを入れたなら、「未計測」になる', () => {
    const serp = { organicCount: 10, brandRank: { rank: null, matchedDomain: null } }

    expect(brandRankState(serp, 'maru.example')).toEqual({ kind: 'notMeasured' })
  })

  it('順位があれば、その順位になる', () => {
    const serp = { organicCount: 10, brandRank: { rank: 2, matchedDomain: 'maru.example' } }

    expect(brandRankState(serp, 'maru.example')).toEqual({ kind: 'ranked', rank: 2 })
  })
})

describe('rankLabel（順位のセルの文言）', () => {
  it('自然検索が 9 件の結果で見つからないと、「上位9位までに入っていない」と出る', () => {
    expect(rankLabel({ kind: 'notFound', organicCount: 9 })).toEqual({
      text: '上位9位までに入っていない',
    })
  })

  it('自然検索が 0 件（結果なし）なら、「検索結果なし」と出る', () => {
    expect(rankLabel({ kind: 'notFound', organicCount: 0 })).toEqual({
      text: '検索結果なし',
      note: '自然検索の結果が出なかった',
    })
  })

  it('未計測・ドメイン未設定・順位ありは、それぞれの文言になる', () => {
    expect(rankLabel({ kind: 'notMeasured' })).toEqual({
      text: '未計測',
      note: '次の検索から順位が出ます',
    })
    expect(rankLabel({ kind: 'noDomain' })).toEqual({ text: 'ドメイン未設定' })
    expect(rankLabel({ kind: 'ranked', rank: 3 })).toEqual({ text: '3位' })
  })
})
