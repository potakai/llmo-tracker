import Link from 'next/link'
import { PROVIDER_LABEL, percent } from '@/components/labels'
import { ownerNames, siteMatchText } from '@/components/serp-labels'
import { loadSerpPolicy } from '@/lib/live-policies'
import { peopleAlsoAskQuestions, peopleAlsoAskStatus } from '@/lib/people-also-ask'
import { brandRankState, competitorRankState, type RankState, rankLabel } from '@/lib/serp-rank'
import { loadBrandForPage } from '@/server/brand-page'
import { getSerpComparison, type SerpComparisonRow, type SerpRow } from '@/server/queries/serp'
import { MAX_ACTIVE_PROMPTS } from '@/server/schemas/brand'
import { CitedDomains } from './cited-domains'
import { GoogleAiGap } from './google-ai-gap'
import { PeopleAlsoAsk } from './people-also-ask'
import { SerpFeaturesTable } from './serp-features-table'

type Competitor = { id: string; name: string; domain: string | null }

/**
 * Google との比較：キーワードの質問ごとに、Google の検索順位と「AI による概要」、ChatGPT / Gemini を並べる。
 * ブランドの切り替えで選んでいるブランドの、キーワードの質問だけを出す
 */
export default async function GooglePage({ params }: { params: Promise<{ brandId: string }> }) {
  const { organizationId, brand, isDemo, llmMode } = await loadBrandForPage((await params).brandId)
  const serpMode = (await loadSerpPolicy(organizationId)).modeFor(organizationId)
  const { windowDays, recentDays, rows, citedDomains } = await getSerpComparison(
    organizationId,
    brand.id,
    { serpMode, llmMode },
  )
  const settingsHref = `/app/brands/${brand.id}/settings`
  const isFull = brand.prompts.length >= MAX_ACTIVE_PROMPTS

  return (
    <div className="flex flex-col gap-6">
      <section className="max-w-3xl">
        <h2 className="text-xl font-bold">Google との比較</h2>
        <p className="mt-2 leading-relaxed">
          キーワードの質問ごとに、Google の検索順位と「Google の AI
          による概要」に御社が出ているかを、ChatGPT・Gemini の結果と並べました。Google は毎朝 1
          回検索し、直近{windowDays}
          日でいちばん新しい日の結果を出しています。
        </p>
      </section>

      {!isDemo && serpMode === 'fake' && (
        <p className="rounded-[var(--radius-box)] border border-rule bg-surface px-4 py-3 text-sm">
          この組織の Google の結果は<strong>サンプル</strong>
          です。実際には Google を検索しておらず、順位と AI による概要は動作確認用の作り物です。
        </p>
      )}

      <DomainNotice
        brandDomain={brand.domain}
        competitors={brand.competitors}
        settingsHref={settingsHref}
      />

      {rows.length === 0 ? (
        <p className="max-w-3xl leading-relaxed">
          キーワードの質問がまだありません。
          <Link href={settingsHref} className="underline underline-offset-4">
            設定
          </Link>
          で、種類が「キーワード」の質問を追加すると、Google での結果を毎朝取ります。
        </p>
      ) : (
        <>
          <ComparisonTable
            brandId={brand.id}
            rows={rows}
            competitors={brand.competitors}
            brandDomain={brand.domain}
            recentDays={recentDays}
          />
          <GoogleAiGap
            brandId={brand.id}
            rows={rows}
            brandDomain={brand.domain}
            windowDays={windowDays}
          />
          <CitedDomains
            domains={citedDomains}
            competitors={brand.competitors}
            recentDays={recentDays}
          />
          <SerpFeaturesTable
            rows={rows}
            sites={{ brandDomain: brand.domain, competitors: brand.competitors }}
          />
          <PeopleAlsoAsk
            brandId={brand.id}
            questions={peopleAlsoAskQuestions(
              rows,
              brand.prompts.map((p) => p.text),
            )}
            status={peopleAlsoAskStatus(rows)}
            hasUnreadable={rows.some((r) => r.serp?.featuresReadable === false)}
            disabledReason={
              isDemo
                ? 'デモでは質問を追加できません'
                : isFull
                  ? `質問は${MAX_ACTIVE_PROMPTS}個までです。設定で使っていない質問をアーカイブすると追加できます`
                  : undefined
            }
          />
        </>
      )}

      <p className="max-w-3xl text-xs leading-relaxed text-ink-soft">
        検索順位は、日本の Google（パソコン）での通常の検索結果（自然検索）の順位です。毎回上位 10
        件を取っていますが、AI による概要などが枠を使うと、自然検索は 10
        件より少なくなります。見つからないときは、その日に取れた件数（例：上位 9
        位まで）に入っていない、と出しています。「AI による概要」は、検索結果の上に出る AI
        のまとめです。名前が出たかどうかは、AI の回答と同じ方法で判定しています。「引用元」は、AI
        による概要が参考にしたページで、www. やサブドメイン（blog.example.co.jp
        など）も同じサイトとして数えています。
      </p>
    </div>
  )
}

function DomainNotice(props: {
  brandDomain: string | null
  competitors: Competitor[]
  settingsHref: string
}) {
  const missing = props.competitors.filter((c) => !c.domain).map((c) => c.name)
  if (props.brandDomain && missing.length === 0) return null
  return (
    <div className="rounded-[var(--radius-box)] bg-own-soft px-4 py-3 text-sm leading-relaxed">
      {!props.brandDomain && (
        <p>御社のサイトのドメインが設定されていないため、Google の検索順位を出せません。</p>
      )}
      {missing.length > 0 && (
        <p>
          ドメインが設定されていない競合（{missing.join('、')}
          ）は、検索順位を出せません。設定の「競合」で、各社の「編集」から入れられます。
        </p>
      )}
      <p>
        <Link href={props.settingsHref} className="font-bold underline underline-offset-4">
          設定
        </Link>
        でドメイン（例：example.co.jp）を登録してください。
      </p>
    </div>
  )
}

function ComparisonTable(props: {
  brandId: string
  rows: SerpComparisonRow[]
  competitors: Competitor[]
  brandDomain: string | null
  recentDays: number
}) {
  const { rows, competitors, brandDomain, recentDays } = props
  return (
    <div className="overflow-x-auto rounded-[var(--radius-box)] border border-rule bg-surface">
      <table className="w-full text-left text-sm" aria-label="Google との比較">
        <thead className="border-b border-rule text-ink-soft">
          <tr>
            <th className="px-4 py-2 font-medium">キーワード</th>
            <th className="px-4 py-2 text-right font-medium">Google の検索順位（御社）</th>
            {competitors.map((c) => (
              <th key={c.id} className="px-4 py-2 text-right font-medium">
                {c.name}の順位
              </th>
            ))}
            <th className="px-4 py-2 font-medium">Google の AI による概要</th>
            <th className="px-4 py-2 font-medium">AI による概要に出た名前</th>
            <th className="px-4 py-2 font-medium">AI による概要の引用元に入ったサイト</th>
            <th className="px-4 py-2 text-right font-medium">
              直近{recentDays}日で AI による概要が出た割合
            </th>
            <th className="px-4 py-2 text-right font-medium">
              直近{recentDays}日で御社が引用された割合
            </th>
            {(['openai', 'gemini'] as const).map((p) => (
              <th key={p} className="px-4 py-2 text-right font-medium">
                {PROVIDER_LABEL[p]}で名前が出た割合
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-rule">
          {rows.map((row) => (
            <tr key={row.promptId}>
              <td className="min-w-40 px-4 py-2">
                <Link
                  href={`/app/brands/${props.brandId}/google/${row.promptId}`}
                  className="underline underline-offset-4"
                >
                  {row.text}
                </Link>
                {row.serp && (
                  <span className="num block text-xs text-ink-soft">
                    {row.serp.searchedOn} の検索結果
                  </span>
                )}
              </td>
              {row.serp ? (
                <SerpCells serp={row.serp} competitors={competitors} brandDomain={brandDomain} />
              ) : (
                <td colSpan={competitors.length + 4} className="px-4 py-2 text-ink-soft">
                  まだ結果がありません（毎朝取ります）
                </td>
              )}
              <RecentCells recent={row.recent} brandDomain={brandDomain} />
              {(['openai', 'gemini'] as const).map((p) => (
                <td key={p} className="num px-4 py-2 text-right">
                  {percent(row.ai[p].rate)}
                  <span className="block text-xs text-ink-soft">{row.ai[p].n} 回答</span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function SerpCells(props: {
  serp: SerpRow
  competitors: Competitor[]
  brandDomain: string | null
}) {
  const { serp, competitors } = props
  const names = ownerNames(
    { brand: serp.brandInAiOverview === true, competitorIds: serp.competitorsInAiOverview },
    competitors,
  )
  const cited = serp.citedInAiOverview
    ? siteMatchText(
        serp.citedInAiOverview,
        { brandDomain: props.brandDomain, competitors },
        {
          siteCount: serp.citedInAiOverview.referenceCount,
          unreadable: '引用元のサイトを読み取れなかった',
        },
      )
    : null
  return (
    <>
      <RankCell state={brandRankState(serp, props.brandDomain)} isOwn />
      {competitors.map((c) => (
        <RankCell key={c.id} state={competitorRankState(serp, c)} />
      ))}
      <td className="px-4 py-2">
        {serp.aiOverviewPresent ? '出た' : '出なかった'}
        {serp.aiOverviewAsynchronous && (
          <span className="block text-xs text-ink-soft">あとから表示されるタイプ</span>
        )}
      </td>
      <td className="px-4 py-2">
        {!serp.aiOverviewPresent ? (
          <span className="text-ink-soft">—</span>
        ) : names.length > 0 ? (
          names.join('、')
        ) : (
          <span className="text-ink-soft">御社・競合とも出なかった</span>
        )}
      </td>
      <td className="px-4 py-2">
        {!cited ? (
          <span className="text-ink-soft">—</span>
        ) : (
          <>
            {cited.text}
            {cited.note && <span className="block text-xs text-ink-soft">{cited.note}</span>}
          </>
        )}
      </td>
    </>
  )
}

/** 直近の、AI による概要が出た割合と、御社が引用された割合 */
function RecentCells(props: { recent: SerpComparisonRow['recent']; brandDomain: string | null }) {
  const { days, aiOverviewDays, citableDays, brandCitedDays } = props.recent
  return (
    <>
      <td className="num px-4 py-2 text-right">
        {days === 0 ? (
          <span className="text-ink-soft">—</span>
        ) : (
          <>
            {percent(aiOverviewDays / days)}
            <span className="block text-xs text-ink-soft">
              {days} 日のうち {aiOverviewDays} 日
            </span>
          </>
        )}
      </td>
      <td className="num px-4 py-2 text-right">
        {!props.brandDomain ? (
          <span className="text-xs text-ink-soft">ドメイン未設定</span>
        ) : citableDays === 0 ? (
          <span className="text-ink-soft">—</span>
        ) : (
          <>
            {percent(brandCitedDays / citableDays)}
            <span className="block text-xs text-ink-soft">
              引用元が取れた {citableDays} 日のうち {brandCitedDays} 日
            </span>
          </>
        )}
      </td>
    </>
  )
}

/** 順位のセル */
function RankCell({ state, isOwn = false }: { state: RankState; isOwn?: boolean }) {
  return (
    <td className={`num px-4 py-2 text-right ${isOwn ? 'font-bold' : ''}`}>
      <RankText state={state} />
    </td>
  )
}

function RankText({ state }: { state: RankState }) {
  const { text, note } = rankLabel(state)
  if (state.kind === 'ranked') return text
  return (
    <span className={`text-ink-soft ${state.kind === 'noDomain' ? 'text-xs' : ''}`}>
      {text}
      {note && <span className="block text-xs">{note}</span>}
    </span>
  )
}
