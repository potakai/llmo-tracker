import Link from 'next/link'
import {
  GOOGLE_AI_QUADRANTS,
  GOOGLE_TOP_RANK,
  type GoogleAiQuadrant,
  groupByGoogleAiGap,
} from '@/lib/google-ai-gap'
import { brandRankState } from '@/lib/serp-rank'
import type { SerpComparisonRow } from '@/server/queries/serp'

const QUADRANT_LABEL: Record<GoogleAiQuadrant, { title: string; description: string }> = {
  googleAndAi: {
    title: 'Google 上位・AI でも言及',
    description: 'どちらでも見つけてもらえています。今の状態を保ちましょう。',
  },
  googleOnly: {
    title: 'Google 上位・AI では言及なし',
    description:
      'Google では上位なのに、AI の回答には名前が出ていません。AI が参考にするサイトに載る・ページに会社名と特徴をはっきり書くなどで、伸ばしやすいキーワードです。',
  },
  aiOnly: {
    title: 'Google 圏外・AI では言及',
    description: 'AI には名前が出ていますが、Google では上位に入っていません。',
  },
  neither: {
    title: 'どちらもなし',
    description: 'Google でも AI でも見つけてもらえていません。',
  },
}

/** キーワードを「Google で上位か」「AI の回答で言及されたか」で 4 つに分けて見せる */
export function GoogleAiGap(props: {
  brandId: string
  rows: SerpComparisonRow[]
  brandDomain: string | null
  windowDays: number
}) {
  const items = props.rows.map((row) => ({
    ...row,
    google: row.serp ? brandRankState(row.serp, props.brandDomain) : null,
    ai: {
      n: row.ai.openai.n + row.ai.gemini.n,
      mentioned: row.ai.openai.mentioned + row.ai.gemini.mentioned,
    },
  }))
  const groups = groupByGoogleAiGap(items)
  return (
    <section aria-labelledby="google-ai-gap-heading" className="flex flex-col gap-2">
      <h3 id="google-ai-gap-heading" className="text-lg font-bold">
        Google と AI のずれ
      </h3>
      <p className="max-w-3xl text-sm leading-relaxed text-ink-soft">
        キーワードを、直近の Google の検索順位と、直近{props.windowDays}日の ChatGPT・Gemini
        の回答で御社の名前が出たか（1 件でも出たら言及あり）で、4 つに分けました。「Google
        上位」は、毎朝取っている上位（{GOOGLE_TOP_RANK}
        位まで）に入ったことです。AI による概要などが枠を使って自然検索が {GOOGLE_TOP_RANK}
        件より少ない日は、取れた件数（＝検索結果の 1 ページ目）に入っていなければ「圏外」とします。
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {GOOGLE_AI_QUADRANTS.map((quadrant) => (
          <section
            key={quadrant}
            aria-label={QUADRANT_LABEL[quadrant].title}
            className={`panel p-4 ${quadrant === 'googleOnly' ? 'border-own' : ''}`}
          >
            <h4 className="font-bold">
              {QUADRANT_LABEL[quadrant].title}
              <span className="num ml-2 text-sm font-normal text-ink-soft">
                {groups[quadrant].length} 件
              </span>
            </h4>
            <p className="mt-1 text-xs leading-relaxed text-ink-soft">
              {QUADRANT_LABEL[quadrant].description}
            </p>
            {groups[quadrant].length > 0 && (
              <ul className="mt-2 flex flex-col gap-1 text-sm">
                {groups[quadrant].map((row) => (
                  <li key={row.promptId}>
                    <Link
                      href={`/app/brands/${props.brandId}/google/${row.promptId}`}
                      className="underline underline-offset-4"
                    >
                      {row.text}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>
      {groups.unclassified.length > 0 && (
        <p className="text-xs text-ink-soft">
          分けられなかったキーワード（Google の結果がない・ドメイン未設定・AI の回答がないなど）：
          {groups.unclassified.map((r) => r.text).join('、')}
        </p>
      )}
    </section>
  )
}
