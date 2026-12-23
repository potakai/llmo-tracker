import { describe, expect, it } from 'vitest'
import { peopleAlsoAskQuestions, peopleAlsoAskStatus } from '@/lib/people-also-ask'

describe('peopleAlsoAskQuestions', () => {
  it('同じ質問はまとめて、出たキーワードを並べ、計測中の質問と長すぎる質問に印を付ける', () => {
    const long = 'あ'.repeat(501)
    const questions = peopleAlsoAskQuestions(
      [
        { text: '会計ソフト おすすめ', serp: { peopleAlsoAsk: ['どれがいい？', long] } },
        { text: 'クラウド会計 安い', serp: { peopleAlsoAsk: ['どれがいい？', '無料はある？'] } },
        { text: '結果なし', serp: null },
      ],
      ['無料はある？'],
    )
    expect(questions).toEqual([
      {
        text: 'どれがいい？',
        keywords: ['会計ソフト おすすめ', 'クラウド会計 安い'],
        added: false,
        tooLong: false,
      },
      { text: long, keywords: ['会計ソフト おすすめ'], added: false, tooLong: true },
      { text: '無料はある？', keywords: ['クラウド会計 安い'], added: true, tooLong: false },
    ])
  })
})

describe('peopleAlsoAskStatus', () => {
  const row = (serp: { featuresReadable: boolean; features: { kind: string }[] } | null) => ({
    serp: serp && { ...serp, peopleAlsoAsk: [] as string[] },
  })

  it('質問文があれば listed', () => {
    expect(
      peopleAlsoAskStatus([
        { serp: { featuresReadable: true, features: [], peopleAlsoAsk: ['どれがいい？'] } },
      ]),
    ).toBe('listed')
  })

  it('枠は出たのに質問文を読み取れなければ noQuestions、結果をどれも読めなければ unreadable、どちらでもなければ none', () => {
    expect(
      peopleAlsoAskStatus([
        row({ featuresReadable: true, features: [{ kind: 'people_also_ask' }] }),
      ]),
    ).toBe('noQuestions')
    expect(peopleAlsoAskStatus([row({ featuresReadable: false, features: [] }), row(null)])).toBe(
      'unreadable',
    )
    expect(
      peopleAlsoAskStatus([
        row({ featuresReadable: false, features: [] }),
        row({ featuresReadable: true, features: [{ kind: 'video' }] }),
      ]),
    ).toBe('none')
    // 検索結果がまだ 1 つもなければ noResults（「出なかった」とは言わない）
    expect(peopleAlsoAskStatus([row(null)])).toBe('noResults')
    expect(peopleAlsoAskStatus([])).toBe('noResults')
  })
})
