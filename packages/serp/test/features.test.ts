import { describe, expect, it } from 'vitest'
import { buildFakeSerpResult, parseSerpFeatures } from '../src'

/**
 * DataForSEO の task_get/advanced の result[0] に似せた、ほかの枠の項目（ドキュメントの項目名どおり）。
 * https://docs.dataforseo.com/v3/serp/google/organic/task_get/advanced/
 */
const featuredSnippet = {
  type: 'featured_snippet',
  rank_group: 1,
  rank_absolute: 1,
  domain: 'www.Maru.Example.com',
  title: '会計ソフトの選び方',
  featured_title: '会計ソフトとは',
  description: '会計ソフトは…',
  url: 'https://www.maru.example.com/guide',
}

const peopleAlsoAsk = {
  type: 'people_also_ask',
  rank_group: 1,
  rank_absolute: 3,
  items: [
    {
      type: 'people_also_ask_element',
      title: '会計ソフトはどれがいい？',
      seed_question: null,
      expanded_element: [
        {
          type: 'people_also_ask_expanded_element',
          featured_title: null,
          url: 'https://blog.kyougou-a.example/best',
          domain: 'blog.kyougou-a.example',
          title: 'おすすめ 10 選',
          description: '…',
        },
      ],
    },
    {
      type: 'people_also_ask_element',
      title: '無料の会計ソフトはある？',
      expanded_element: [
        {
          type: 'people_also_ask_ai_overview_expanded_element',
          items: [{ type: 'ai_overview_element', references: [] }],
        },
      ],
    },
    // 同じ質問は 1 つにまとめる
    { type: 'people_also_ask_element', title: '会計ソフトはどれがいい？', expanded_element: null },
  ],
}

/** ローカルパックは、お店 1 件ごとに 1 項目 */
const localPack = (domain: string | null, url: string | null) => ({
  type: 'local_pack',
  rank_group: 1,
  rank_absolute: 5,
  title: '会計事務所',
  domain,
  url,
  is_paid: false,
})

const video = {
  type: 'video',
  rank_group: 1,
  rank_absolute: 6,
  items: [
    {
      type: 'video_element',
      source: 'YouTube',
      title: '会計ソフトの使い方',
      url: 'https://www.youtube.com/watch?v=x',
    },
  ],
}

const images = {
  type: 'images',
  rank_group: 1,
  rank_absolute: 7,
  items: [
    {
      type: 'images_element',
      alt: '画面',
      url: 'https://hikaku.example/a',
      image_url: 'https://cdn.example/a.png',
    },
  ],
}

const organic = { type: 'organic', rank_group: 1, rank_absolute: 2, domain: 'a.example', url: 'x' }

describe('parseSerpFeatures', () => {
  it('強調スニペット・他の人はこちらも質問・ローカルパック・動画・画像を、枠の中のドメインと一緒に取り出す', () => {
    const parsed = parseSerpFeatures({
      items: [
        featuredSnippet,
        organic,
        peopleAlsoAsk,
        localPack('zeirishi.example', 'https://zeirishi.example/'),
        localPack(null, 'https://www.tax-office.example/map'),
        video,
        images,
      ],
    })
    expect(parsed.features).toEqual([
      { kind: 'featured_snippet', domains: ['www.maru.example.com'] },
      { kind: 'people_also_ask', domains: ['blog.kyougou-a.example'] },
      // ドメインがなければ URL のホスト名を使う。同じ種類の項目は 1 つの枠にまとめる
      { kind: 'local_pack', domains: ['zeirishi.example', 'www.tax-office.example'] },
      { kind: 'video', domains: ['www.youtube.com'] },
      { kind: 'images', domains: ['hikaku.example'] },
    ])
    expect(parsed.peopleAlsoAsk).toEqual(['会計ソフトはどれがいい？', '無料の会計ソフトはある？'])
  })

  it('ほかの枠がない結果では、どちらも空', () => {
    expect(parseSerpFeatures({ items: [organic] })).toEqual({
      readable: true,
      features: [],
      peopleAlsoAsk: [],
    })
  })

  it('形の違う結果（null・入れ物が違う・配列でない）では落ちずに空にし、読めなかったと分かる', () => {
    // 結果として読めない形は、「枠が出なかった」と区別する
    const unreadable = { readable: false, features: [], peopleAlsoAsk: [] }
    expect(parseSerpFeatures(null)).toEqual(unreadable)
    expect(parseSerpFeatures(undefined)).toEqual(unreadable)
    expect(parseSerpFeatures('oops')).toEqual(unreadable)
    expect(parseSerpFeatures({ items: { type: 'featured_snippet' } })).toEqual(unreadable)
    expect(parseSerpFeatures({ items: 'unexpected' })).toEqual(unreadable)
    // 件数があるのに items がない、項目がどれも項目の形でない（種類がない）結果も、読めないとする
    expect(parseSerpFeatures({ items_count: 10, items: null })).toEqual(unreadable)
    expect(parseSerpFeatures({ items: [null, 123, { unexpected: true }] })).toEqual(unreadable)
    expect(parseSerpFeatures({ items_count: '3', items: null })).toEqual(unreadable)
    expect(parseSerpFeatures({ items: [{ type: '' }] })).toEqual(unreadable)
    // items も件数も、0 件の印（status_code 40102）もない結果（入れ物の形が違う）
    expect(parseSerpFeatures({ result: [{ items: [] }] })).toEqual(unreadable)
    expect(parseSerpFeatures({})).toEqual(unreadable)
    // 検索結果が 0 件の結果（items がない・null）は、読めたうえで枠なし
    const empty = { readable: true, features: [], peopleAlsoAsk: [] }
    // 検索結果 0 件（40102）のときに保存するタスクそのもの
    expect(parseSerpFeatures({ id: 't', status_code: 40102, result: null })).toEqual(empty)
    expect(parseSerpFeatures({ items: null })).toEqual(empty)
    expect(parseSerpFeatures({ items_count: 0, items: null })).toEqual(empty)
    expect(parseSerpFeatures({ items: [] })).toEqual(empty)
  })

  it('枠の中の形の合わない要素は読み飛ばし、枠が出たことは残す', () => {
    const parsed = parseSerpFeatures({
      items: [
        null,
        42,
        { type: 'featured_snippet', domain: 12, url: 'not a url' },
        { type: 'people_also_ask', items: [null, { type: 'people_also_ask_element', title: 3 }] },
        { type: 'video', items: 'x' },
        { type: 'images', items: [{ type: 'images_element', url: null }] },
        { type: 123 },
      ],
    })
    expect(parsed.features).toEqual([
      { kind: 'featured_snippet', domains: [] },
      { kind: 'people_also_ask', domains: [] },
      { kind: 'video', domains: [] },
      { kind: 'images', domains: [] },
    ])
    expect(parsed.peopleAlsoAsk).toEqual([])
  })

  it('とても多い要素（15 万件）の結果でも落ちない', () => {
    const many = Array.from({ length: 150_000 }, (_, i) => ({
      type: 'people_also_ask_element',
      title: `質問${i % 3}`,
      expanded_element: [{ type: 'people_also_ask_expanded_element', domain: `s${i % 2}.example` }],
    }))
    const parsed = parseSerpFeatures({ items: [{ type: 'people_also_ask', items: many }] })
    expect(parsed.peopleAlsoAsk).toEqual(['質問0', '質問1', '質問2'])
    expect(parsed.features).toEqual([
      { kind: 'people_also_ask', domains: ['s0.example', 's1.example'] },
    ])
  })

  it('ホスト名として読めない domain は使わず、url のホスト名を使う', () => {
    const parsed = parseSerpFeatures({
      items: [
        {
          type: 'video',
          items: [
            { type: 'video_element', domain: 'garbage /.example.com' },
            {
              type: 'video_element',
              domain: 'evil.test/maru.example.com',
              url: 'https://ok.example/v',
            },
            { type: 'video_element', domain: 'user@maru.example.com' },
            { type: 'video_element', domain: 'WWW.Good.Example.' },
          ],
        },
      ],
    })
    expect(parsed.features).toEqual([
      { kind: 'video', domains: ['ok.example', 'www.good.example'] },
    ])
  })

  it('枠ごとに決まった種類の要素だけを読み、知らない種類の要素のサイトは数えない', () => {
    const parsed = parseSerpFeatures({
      items: [
        {
          type: 'images',
          items: [
            { type: 'unknown', url: 'https://maru.example.com/' },
            { type: 'images_element', url: 'https://hikaku.example/a' },
          ],
        },
        {
          type: 'people_also_ask',
          items: [
            {
              type: 'people_also_ask_element',
              title: 'どれがいい？',
              expanded_element: [
                { type: 'related_link', url: 'https://maru.example.com/' },
                { type: 'people_also_ask_expanded_element', url: 'https://a.example/' },
              ],
            },
          ],
        },
        // 子要素を持つ枠の、項目そのものの domain は数えない
        { type: 'video', domain: 'maru.example.com', items: [] },
        // 子要素を持たない枠では、items の中は種類が null でも数えない
        {
          type: 'local_pack',
          domain: 'zeirishi.example',
          items: [{ type: null, domain: 'maru.example.com' }],
        },
      ],
    })
    expect(parsed.features).toEqual([
      { kind: 'images', domains: ['hikaku.example'] },
      { kind: 'people_also_ask', domains: ['a.example'] },
      { kind: 'video', domains: [] },
      { kind: 'local_pack', domains: ['zeirishi.example'] },
    ])
  })

  it('空白だけの質問は出さず、前後の空白は取る', () => {
    const parsed = parseSerpFeatures({
      items: [
        {
          type: 'people_also_ask',
          items: [
            { type: 'people_also_ask_element', title: '   ' },
            { type: 'people_also_ask_element', title: '  確定申告は自分でできる？ ' },
          ],
        },
      ],
    })
    expect(parsed.peopleAlsoAsk).toEqual(['確定申告は自分でできる？'])
  })
})

describe('フェイクの検索結果のほかの枠', () => {
  const hints = {
    brand: { name: '◯◯会計', domain: 'maru.example.com' },
    competitors: [{ name: '競合A', domain: 'kyougou-a.example' }],
  }

  it('いろいろな検索語で、ほかの枠が出る結果・出ない結果がそろい、他の人はこちらも質問の質問文も出る', () => {
    const parsed = Array.from({ length: 40 }, (_, i) =>
      parseSerpFeatures(buildFakeSerpResult(`検索語${i}`, hints, `seed-${i}`)),
    )
    for (const kind of ['featured_snippet', 'people_also_ask', 'local_pack', 'video', 'images']) {
      expect(parsed.some((p) => p.features.some((f) => f.kind === kind))).toBe(true)
      expect(parsed.some((p) => !p.features.some((f) => f.kind === kind))).toBe(true)
    }
    expect(parsed.some((p) => p.peopleAlsoAsk.length > 0)).toBe(true)
    // 枠の中に自社のサイトが入る結果もある
    expect(
      parsed.some((p) => p.features.some((f) => f.domains.includes('www.maru.example.com'))),
    ).toBe(true)
  })
})
