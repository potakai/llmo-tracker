import { describe, expect, it } from 'vitest'
import { siteMatchText } from '@/components/serp-labels'

const competitors = [
  { id: 'a', name: '競合A', domain: 'a.example' },
  { id: 'b', name: '競合B', domain: null },
]

describe('siteMatchText', () => {
  it('入った御社・競合の名前を並べる（御社が先）', () => {
    expect(
      siteMatchText(
        { brand: true, competitorIds: ['a'] },
        { brandDomain: 'm.example', competitors },
      ),
    ).toEqual({
      text: '御社、競合Aが入った',
      note: '競合Bはドメインが未設定のため、照合していません',
    })
  })

  it('どれも入らなければ、照合したものが入らなかったと出し、ドメイン未設定のものは照合していないと添える', () => {
    expect(
      siteMatchText({ brand: false, competitorIds: [] }, { brandDomain: 'm.example', competitors }),
    ).toEqual({
      text: '御社・競合は入らなかった',
      note: '競合Bはドメインが未設定のため、照合していません',
    })
  })

  it('御社のドメインが未設定なら、そのことを添える', () => {
    expect(
      siteMatchText(
        { brand: false, competitorIds: [] },
        { brandDomain: null, competitors: [competitors[0]!] },
      ),
    ).toEqual({
      text: '競合は入らなかった',
      note: '御社はドメインが未設定のため、照合していません',
    })
  })

  it('御社・競合ともドメインが未設定なら、「入らなかった」とは言わない', () => {
    expect(
      siteMatchText(
        { brand: false, competitorIds: [] },
        { brandDomain: null, competitors: [competitors[1]!] },
      ),
    ).toEqual({ text: 'ドメイン未設定のため照合していません' })
  })

  it('枠や引用元の中のサイトを 1 つも読み取れなければ、「入らなかった」とは言わない', () => {
    expect(
      siteMatchText(
        { brand: false, competitorIds: [] },
        { brandDomain: 'm.example', competitors },
        { siteCount: 0, unreadable: '引用元のサイトを読み取れなかった' },
      ),
    ).toEqual({ text: '引用元のサイトを読み取れなかった' })
  })
})
