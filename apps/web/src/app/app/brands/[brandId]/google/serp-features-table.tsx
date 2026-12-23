import { SERP_FEATURE_LABEL, SERP_FEATURE_ORDER, siteMatchText } from '@/components/serp-labels'
import type { BrandSites } from '@/lib/serp-sites'
import type { SerpComparisonRow } from '@/server/queries/serp'

/** キーワードごとに、直近の検索結果に出たほかの枠と、その枠に入った御社・競合 */
export function SerpFeaturesTable(props: { rows: SerpComparisonRow[]; sites: BrandSites }) {
  const { rows, sites } = props
  const withSerp = rows.filter((r) => r.serp !== null)
  // どのキーワードにも出なかった枠の列は出さない
  const kinds = SERP_FEATURE_ORDER.filter((kind) =>
    withSerp.some((r) => r.serp?.features.some((f) => f.kind === kind)),
  )
  const uncheckedNote = siteMatchText({ brand: false, competitorIds: [] }, sites).note
  return (
    <section aria-labelledby="serp-features-heading" className="flex flex-col gap-2">
      <h3 id="serp-features-heading" className="text-lg font-bold">
        検索結果のほかの枠
      </h3>
      <p className="max-w-3xl text-sm leading-relaxed text-ink-soft">
        Google
        の検索結果には、通常の検索結果（自然検索）のほかにも、答えを抜き出して見せる枠や動画の枠などが出ます。直近の検索結果で、どの枠が出て、その中に御社・競合のサイトが入ったかを並べました。
      </p>
      {withSerp.length === 0 ? (
        <p className="text-sm text-ink-soft">まだ検索結果がありません（毎朝取ります）。</p>
      ) : withSerp.every((r) => r.serp?.featuresReadable === false) ? (
        <p className="text-sm text-ink-soft">
          直近の検索結果は、形が想定と違うため読み取れませんでした。
        </p>
      ) : kinds.length === 0 ? (
        <p className="text-sm text-ink-soft">
          直近の検索結果では、ほかの枠は出ませんでした。
          {withSerp.some((r) => r.serp?.featuresReadable === false) &&
            '（形が想定と違い、読み取れなかった検索結果があります）'}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-[var(--radius-box)] border border-rule bg-surface">
          <table className="w-full text-left text-sm" aria-label="検索結果のほかの枠">
            <thead className="border-b border-rule text-ink-soft">
              <tr>
                <th className="px-4 py-2 font-medium">キーワード</th>
                {kinds.map((kind) => (
                  <th key={kind} className="px-4 py-2 font-medium">
                    {SERP_FEATURE_LABEL[kind].name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {withSerp.map((row) => (
                <tr key={row.promptId}>
                  <td className="px-4 py-2">{row.text}</td>
                  {row.serp?.featuresReadable === false ? (
                    <td colSpan={kinds.length} className="px-4 py-2 text-ink-soft">
                      この日の検索結果は、形が想定と違うため読み取れませんでした
                    </td>
                  ) : (
                    kinds.map((kind) => (
                      <FeatureCell
                        key={kind}
                        feature={row.serp?.features.find((f) => f.kind === kind)}
                        sites={sites}
                      />
                    ))
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {kinds.length > 0 && uncheckedNote && (
        <p className="text-xs text-ink-soft">{uncheckedNote}</p>
      )}
      {kinds.length > 0 && (
        <dl className="grid max-w-3xl gap-1 text-xs leading-relaxed text-ink-soft">
          {kinds.map((kind) => (
            <div key={kind}>
              <dt className="inline font-bold">{SERP_FEATURE_LABEL[kind].name}</dt>
              <dd className="inline">：{SERP_FEATURE_LABEL[kind].description}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  )
}

function FeatureCell(props: {
  feature: NonNullable<SerpComparisonRow['serp']>['features'][number] | undefined
  sites: BrandSites
}) {
  const { feature } = props
  if (!feature) return <td className="px-4 py-2 text-ink-soft">出なかった</td>
  // 補足（ドメイン未設定）は表の下にまとめて出すので、セルには出さない
  const { text } = siteMatchText(feature, props.sites, {
    siteCount: feature.domains.length,
    unreadable: '中のサイトを読み取れなかった',
  })
  return (
    <td className="px-4 py-2">
      出た
      <span className="block text-xs text-ink-soft">{text}</span>
    </td>
  )
}
