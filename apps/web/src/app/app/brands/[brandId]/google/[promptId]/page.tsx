import Link from 'next/link'
import { notFound } from 'next/navigation'
import { KeywordTrendChart } from '@/components/keyword-trend-chart'
import { percent } from '@/components/labels'
import { SiteOwnerTag } from '@/components/site-owner-tag'
import { loadSerpPolicy } from '@/lib/live-policies'
import { loadBrandForPage } from '@/server/brand-page'
import {
  getSerpKeywordDetail,
  KEYWORD_DETAIL_DAYS,
  type KeywordDetail,
  type KeywordLatestSerp,
} from '@/server/queries/serp-keyword'
import { keywordDetailQuery, promptParams } from '@/server/schemas/brand'

type Competitor = { id: string; name: string }

/** Google との比較の、キーワード 1 つの詳細：順位と言及率の推移、AI による概要の割合、その日の検索結果 */
export default async function GoogleKeywordPage({
  params,
  searchParams,
}: {
  params: Promise<{ brandId: string; promptId: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const raw = await params
  const { organizationId, brand, isDemo, llmMode } = await loadBrandForPage(raw.brandId)
  const parsed = promptParams.safeParse(raw)
  if (!parsed.success) notFound()
  const query = keywordDetailQuery.safeParse(await searchParams)
  const days = query.success ? query.data.days : 30
  const serpMode = (await loadSerpPolicy(organizationId)).modeFor(organizationId)
  const detail = await getSerpKeywordDetail(organizationId, brand.id, parsed.data.promptId, {
    serpMode,
    llmMode,
    days,
  })
  if (!detail) notFound()
  const path = `/app/brands/${brand.id}/google/${detail.prompt.id}`

  return (
    <div className="flex flex-col gap-8">
      <section className="flex flex-col gap-3">
        <Link
          href={`/app/brands/${brand.id}/google`}
          className="self-start text-sm underline underline-offset-4"
        >
          Google との比較に戻る
        </Link>
        <div>
          <p className="text-sm text-ink-soft">
            キーワード{detail.prompt.archived && '（アーカイブ済み。今は計測していません）'}
          </p>
          <h2 className="text-xl font-bold">「{detail.prompt.text}」</h2>
        </div>
        {!isDemo && serpMode === 'fake' && (
          <p className="rounded-[var(--radius-box)] border border-rule bg-surface px-4 py-3 text-sm">
            この組織の Google の結果は<strong>サンプル</strong>
            です。実際には Google を検索しておらず、順位と AI による概要は動作確認用の作り物です。
          </p>
        )}
        <nav aria-label="グラフの期間" className="flex gap-2 text-sm">
          {KEYWORD_DETAIL_DAYS.map((d) => (
            <Link
              key={d}
              href={d === 30 ? path : `${path}?days=${d}`}
              aria-current={d === days ? 'true' : undefined}
              className={`rounded-full border px-3 py-1 ${d === days ? 'border-ink bg-ink text-white' : 'border-rule bg-surface'}`}
            >
              {d}日
            </Link>
          ))}
        </nav>
      </section>

      <section className="panel p-5" aria-labelledby="keyword-trend-heading">
        <h3 id="keyword-trend-heading" className="font-bold">
          Google の順位と、AI での言及率の推移（直近{detail.days}日）
        </h3>
        <p className="mt-1 text-sm text-ink-soft">
          左の目盛りが Google の検索順位（上ほど上位）、右の目盛りが ChatGPT・Gemini
          でこのキーワードに御社の名前が出た割合（その日までの 7
          日分）です。順位の線が切れている日は、上位に入っていないか、検索結果がない日です。
        </p>
        <div className="mt-4">
          <KeywordTrendChart rows={detail.trend} competitors={brand.competitors} />
        </div>
      </section>

      <OverviewSummary summary={detail.summary} days={detail.days} hasDomain={!!brand.domain} />

      {detail.latest ? (
        <LatestSerp latest={detail.latest} competitors={brand.competitors} />
      ) : (
        <p className="text-sm text-ink-soft">
          直近{detail.days}日の検索結果はまだありません（毎朝取ります）。
        </p>
      )}
    </div>
  )
}

function OverviewSummary(props: {
  summary: KeywordDetail['summary']
  days: number
  hasDomain: boolean
}) {
  const { summary } = props
  const rate = (n: number, of: number) => (of === 0 ? '—' : percent(n / of))
  const items = [
    {
      label: 'AI による概要が出た日',
      value: rate(summary.aiOverviewDays, summary.days),
      note: `検索した ${summary.days} 日のうち ${summary.aiOverviewDays} 日`,
    },
    {
      label: 'AI による概要に御社の名前が出た日',
      value: rate(summary.namedDays, summary.aiOverviewDays),
      note: `AI による概要が出た ${summary.aiOverviewDays} 日のうち ${summary.namedDays} 日`,
    },
    {
      label: 'AI による概要に御社のサイトが引用された日',
      value: props.hasDomain ? rate(summary.brandCitedDays, summary.citableDays) : 'ドメイン未設定',
      note: props.hasDomain
        ? `引用元が取れた ${summary.citableDays} 日のうち ${summary.brandCitedDays} 日`
        : '設定で御社のドメインを入れると出ます',
    },
  ]
  return (
    <section aria-labelledby="overview-summary-heading" className="flex flex-col gap-3">
      <h3 id="overview-summary-heading" className="text-lg font-bold">
        Google の AI による概要（直近{props.days}日）
      </h3>
      <dl className="grid gap-3 sm:grid-cols-3">
        {items.map((item) => (
          <div key={item.label} className="panel p-4">
            <dt className="text-sm text-ink-soft">{item.label}</dt>
            <dd className="num mt-1 text-2xl font-bold">{item.value}</dd>
            <dd className="text-xs text-ink-soft">{item.note}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function LatestSerp(props: { latest: KeywordLatestSerp; competitors: Competitor[] }) {
  const { latest, competitors } = props
  return (
    <section aria-labelledby="latest-serp-heading" className="flex flex-col gap-4">
      <h3 id="latest-serp-heading" className="text-lg font-bold">
        <span className="num">{latest.searchedOn}</span> の検索結果
      </h3>
      <div className="overflow-x-auto rounded-[var(--radius-box)] border border-rule bg-surface">
        <table className="w-full text-left text-sm" aria-label="検索結果の上位10件">
          <thead className="border-b border-rule text-ink-soft">
            <tr>
              <th className="px-4 py-2 text-right font-medium">順位</th>
              <th className="px-4 py-2 font-medium">サイト</th>
              <th className="px-4 py-2 font-medium">ページのタイトル</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-rule">
            {latest.organic.length === 0 ? (
              <tr>
                <td colSpan={3} className="px-4 py-2 text-ink-soft">
                  {latest.organicCount === 0
                    ? '自然検索の結果が出なかった日です'
                    : '検索結果を読み取れませんでした'}
                </td>
              </tr>
            ) : (
              latest.organic.map((o) => (
                <tr key={`${o.rank}-${o.url}`}>
                  <td className="num px-4 py-2 text-right">{o.rank}位</td>
                  <td className={`px-4 py-2 ${o.owner?.kind === 'brand' ? 'font-bold' : ''}`}>
                    {o.domain}
                    <SiteOwnerTag owner={o.owner} competitors={competitors} />
                  </td>
                  <td className="px-4 py-2">
                    {o.title ?? <span className="text-ink-soft">—</span>}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="panel flex flex-col gap-3 p-5">
        <h4 className="font-bold">Google の AI による概要</h4>
        {!latest.aiOverview ? (
          <p className="text-sm text-ink-soft">この日は AI による概要が出ませんでした。</p>
        ) : (
          <>
            <p className="whitespace-pre-wrap text-sm leading-relaxed">
              {latest.aiOverview.text || '（本文を読み取れませんでした）'}
            </p>
            <div>
              <p className="text-sm font-bold">引用元</p>
              {latest.aiOverview.references.length === 0 ? (
                <p className="text-sm text-ink-soft">引用元のサイトを読み取れませんでした。</p>
              ) : (
                <ol aria-label="AI による概要の引用元" className="mt-1 list-decimal pl-5 text-sm">
                  {latest.aiOverview.references.map((r) => (
                    <li key={r.url}>
                      <span className={r.owner?.kind === 'brand' ? 'font-bold' : ''}>
                        {r.title ?? r.domain}
                      </span>
                      <span className="ml-2 text-xs text-ink-soft">{r.domain}</span>
                      <SiteOwnerTag owner={r.owner} competitors={competitors} />
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  )
}
