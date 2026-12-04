'use client'

import { type FormEvent, useState } from 'react'
import { api } from '@/lib/api-client'
import { useAction } from '@/lib/use-action'

type Setting = {
  llmLive: boolean
  serpLive: boolean
  siteLive: boolean
  monthlyBudgetUsd: number | null
}

type OrganizationSettingFormProps = {
  organizationId: string
  organizationName: string
  setting: Setting
}

const SWITCHES = [
  ['llmLive', '本物の AI（ChatGPT／Gemini）'],
  ['serpLive', '本物の DataForSEO（Google の検索）'],
  ['siteLive', 'サイト診断で本物のサイトを読む'],
] as const

/** 組織ごとの本物の切り替えと、月の費用の上限 */
export function OrganizationSettingForm({
  organizationId,
  organizationName,
  setting,
}: OrganizationSettingFormProps) {
  const { run, error, pending } = useAction()
  const [saved, setSaved] = useState(false)

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSaved(false)
    const form = new FormData(event.currentTarget)
    const budget = String(form.get('budget') ?? '').trim()
    const ok = await run(() =>
      api.admin.organizations[':organizationId'].settings.$patch({
        param: { organizationId },
        json: {
          llmLive: form.get('llmLive') === 'on',
          serpLive: form.get('serpLive') === 'on',
          siteLive: form.get('siteLive') === 'on',
          monthlyBudgetUsd: budget === '' ? null : Number(budget),
        },
      }),
    )
    setSaved(ok)
  }

  return (
    <form
      onSubmit={save}
      onChange={() => setSaved(false)}
      className="flex flex-col gap-2"
      aria-label={`${organizationName} の設定`}
    >
      {SWITCHES.map(([name, label]) => (
        <label key={name} className="flex items-center gap-2 text-sm">
          <input type="checkbox" name={name} defaultChecked={setting[name]} />
          {label}
        </label>
      ))}
      <label className="flex flex-wrap items-center gap-2 text-sm">
        月の費用の上限（USD）
        <input
          type="number"
          name="budget"
          min={0}
          step={0.01}
          defaultValue={setting.monthlyBudgetUsd ?? ''}
          placeholder="上限なし"
          className="field w-32"
          aria-describedby={`budget-note-${organizationId}`}
        />
      </label>
      {/* 同じ組織の計測が同時に始まると、互いの見込みを数えずに確かめるため（今回は直さない、既知の制限） */}
      <p id={`budget-note-${organizationId}`} className="text-xs text-ink-soft">
        同時に始まった計測の分だけ、上限を少し超えることがあります
      </p>
      <div className="flex items-center gap-3">
        <button type="submit" className="btn-primary" disabled={pending}>
          保存
        </button>
        {saved && (
          <p role="status" className="text-sm">
            保存しました
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    </form>
  )
}
