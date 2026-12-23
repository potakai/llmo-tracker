import { describe, expect, it } from 'vitest'
import {
  classifyGoogleAiGap,
  GOOGLE_TOP_RANK,
  groupByGoogleAiGap,
  isGoogleTopButMissingInAi,
} from '@/lib/google-ai-gap'
import type { RankState } from '@/lib/serp-rank'

const ranked = (rank: number): RankState => ({ kind: 'ranked', rank })
const notFound: RankState = { kind: 'notFound', organicCount: 9 }
const ai = (n: number, mentioned: number) => ({ n, mentioned })

describe('classifyGoogleAiGap', () => {
  it('Google 上位は 10 位まで。11 位は上位に入れない', () => {
    expect(GOOGLE_TOP_RANK).toBe(10)
    expect(classifyGoogleAiGap({ google: ranked(10), ai: ai(5, 1) })).toBe('googleAndAi')
    expect(classifyGoogleAiGap({ google: ranked(11), ai: ai(5, 1) })).toBe('aiOnly')
  })

  it('AI で言及は、言及した回答が 1 件でもあること。0 件なら言及なし', () => {
    expect(classifyGoogleAiGap({ google: ranked(1), ai: ai(5, 0) })).toBe('googleOnly')
    expect(classifyGoogleAiGap({ google: ranked(1), ai: ai(5, 1) })).toBe('googleAndAi')
  })

  it('取れた検索結果に入っていなければ圏外として分ける', () => {
    expect(classifyGoogleAiGap({ google: notFound, ai: ai(5, 2) })).toBe('aiOnly')
    expect(classifyGoogleAiGap({ google: notFound, ai: ai(5, 0) })).toBe('neither')
    expect(
      classifyGoogleAiGap({ google: { kind: 'notFound', organicCount: 0 }, ai: ai(5, 0) }),
    ).toBe('neither')
  })

  it('Google の結果がない・ドメイン未設定・未計測、または AI の回答がなければ、分けない（null）', () => {
    expect(classifyGoogleAiGap({ google: null, ai: ai(5, 1) })).toBeNull()
    expect(classifyGoogleAiGap({ google: { kind: 'noDomain' }, ai: ai(5, 1) })).toBeNull()
    expect(classifyGoogleAiGap({ google: { kind: 'notMeasured' }, ai: ai(5, 1) })).toBeNull()
    expect(classifyGoogleAiGap({ google: ranked(1), ai: ai(0, 0) })).toBeNull()
  })
})

describe('isGoogleTopButMissingInAi（改善のヒントでも使う）', () => {
  it('Google 上位（10 位まで）なのに、AI の回答で一度も言及されないときだけ true', () => {
    expect(isGoogleTopButMissingInAi({ google: ranked(10), ai: ai(5, 0) })).toBe(true)
    expect(isGoogleTopButMissingInAi({ google: ranked(11), ai: ai(5, 0) })).toBe(false)
    expect(isGoogleTopButMissingInAi({ google: ranked(3), ai: ai(5, 1) })).toBe(false)
    expect(isGoogleTopButMissingInAi({ google: ranked(3), ai: ai(0, 0) })).toBe(false)
    expect(isGoogleTopButMissingInAi({ google: { kind: 'notMeasured' }, ai: ai(5, 0) })).toBe(false)
  })
})

describe('groupByGoogleAiGap', () => {
  it('キーワードを 4 つに分け、分けられないものは別にする（順番は保つ）', () => {
    const groups = groupByGoogleAiGap([
      { id: 'k1', google: ranked(1), ai: ai(4, 2) },
      { id: 'k2', google: ranked(4), ai: ai(4, 0) },
      { id: 'k3', google: notFound, ai: ai(4, 1) },
      { id: 'k4', google: notFound, ai: ai(4, 0) },
      { id: 'k5', google: null, ai: ai(4, 0) },
      { id: 'k6', google: ranked(2), ai: ai(2, 0) },
    ])
    expect(groups).toEqual({
      googleAndAi: [expect.objectContaining({ id: 'k1' })],
      googleOnly: [expect.objectContaining({ id: 'k2' }), expect.objectContaining({ id: 'k6' })],
      aiOnly: [expect.objectContaining({ id: 'k3' })],
      neither: [expect.objectContaining({ id: 'k4' })],
      unclassified: [expect.objectContaining({ id: 'k5' })],
    })
  })
})
