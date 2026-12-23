import { describe, expect, it } from 'vitest'
import { peopleAlsoAskQuestions } from '@/lib/people-also-ask'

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
