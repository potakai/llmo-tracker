import type { CitedDomain } from '@/lib/serp-sites'

type Competitor = { id: string; name: string }

/** AI による概要でよく引用されているサイトのランキング（キーワードをまたいで） */
export function CitedDomains(props: {
  domains: CitedDomain[]
  competitors: Competitor[]
  recentDays: number
}) {
  const { domains, competitors, recentDays } = props
  return (
    <section aria-labelledby="cited-domains-heading" className="flex flex-col gap-2">
      <h3 id="cited-domains-heading" className="text-lg font-bold">
        AI による概要でよく引用されているサイト
      </h3>
      <p className="max-w-3xl text-sm leading-relaxed text-ink-soft">
        直近{recentDays}日、キーワードをまたいで、Google の AI
        による概要の引用元（参考にしたページ）に多く載ったサイトです。ここに載っているサイトに御社の情報が載ると、AI
        による概要に拾われやすくなります。
      </p>
      {domains.length === 0 ? (
        <p className="text-sm text-ink-soft">
          まだ AI による概要の引用元がありません（AI による概要が出た日の結果から数えます）。
        </p>
      ) : (
        <div className="overflow-x-auto rounded-[var(--radius-box)] border border-rule bg-surface">
          <table
            className="w-full text-left text-sm"
            aria-label="AI による概要でよく引用されているサイト"
          >
            <thead className="border-b border-rule text-ink-soft">
              <tr>
                <th className="px-4 py-2 text-right font-medium">順位</th>
                <th className="px-4 py-2 font-medium">サイト</th>
                <th className="px-4 py-2 text-right font-medium">引用された回数</th>
                <th className="px-4 py-2 text-right font-medium">キーワードの数</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {domains.map((d) => (
                <tr key={d.domain}>
                  <td className="num px-4 py-2 text-right">{d.rank}位</td>
                  <td className={`px-4 py-2 ${d.owner?.kind === 'brand' ? 'font-bold' : ''}`}>
                    {d.domain}
                    <OwnerTag owner={d.owner} competitors={competitors} />
                  </td>
                  <td className="num px-4 py-2 text-right">{d.count} 回</td>
                  <td className="num px-4 py-2 text-right">{d.keywordCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-ink-soft">
        回数は「キーワード × 日」で数えています（同じ日の同じキーワードで何ページ引用されても 1
        回）。上位に入っていなくても、御社のサイトが引用されていれば最後に順位を出しています。
      </p>
    </section>
  )
}

function OwnerTag(props: { owner: CitedDomain['owner']; competitors: Competitor[] }) {
  const { owner } = props
  if (!owner) return null
  const label =
    owner.kind === 'brand'
      ? '御社'
      : (props.competitors.find((c) => c.id === owner.id)?.name ?? '競合')
  return (
    <span
      className={`ml-2 rounded-full px-2 py-0.5 text-xs ${owner.kind === 'brand' ? 'bg-own-soft' : 'bg-paper'}`}
    >
      {owner.kind === 'brand' ? label : `競合：${label}`}
    </span>
  )
}
