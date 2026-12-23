import type { SiteOwner } from '@/lib/serp-sites'

/** サイトの横に付ける「御社」「競合：◯◯」の印（どちらでもなければ出さない） */
export function SiteOwnerTag(props: {
  owner: SiteOwner
  competitors: readonly { id: string; name: string }[]
}) {
  const { owner } = props
  if (!owner) return null
  const label =
    owner.kind === 'brand'
      ? '御社'
      : `競合：${props.competitors.find((c) => c.id === owner.id)?.name ?? ''}`
  return (
    <span
      className={`ml-2 rounded-full px-2 py-0.5 text-xs ${owner.kind === 'brand' ? 'bg-own-soft' : 'bg-paper'}`}
    >
      {label}
    </span>
  )
}
