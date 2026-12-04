import { type ApiHealth, getApiHealth } from '@llmo/runner'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { formatDate, percent } from '@/components/labels'
import { Wordmark } from '@/components/wordmark'
import { formatUsd } from '@/lib/daily-cost'
import { db } from '@/lib/db'
import { isAdminUser } from '@/server/admin/access'
import {
  type AdminOrganization,
  type AdminSettingChange,
  listOrganizationsForAdmin,
  listSettingChanges,
} from '@/server/admin/overview'
import { getViewer } from '@/server/viewer'
import { OrganizationSettingForm } from './organization-setting-form'

/** 管理者の画面。見た目は最低限（UI は後回しの方針） */
export default async function AdminPage() {
  const viewer = await getViewer()
  // 管理者でなければ（ログインしていなくても）、ページがあることを漏らさない
  if (!isAdminUser(viewer?.user.id)) notFound()

  const [organizations, changes, apis] = await Promise.all([
    listOrganizationsForAdmin(),
    listSettingChanges(),
    getApiHealth(db),
  ])

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-10 px-6 py-8">
      <header className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <Wordmark href="/app" />
          <h1 className="text-xl font-bold">管理者の画面</h1>
        </div>
        <Link href="/app" className="text-sm underline underline-offset-4">
          計測画面へ
        </Link>
      </header>
      <ApiHealthSection apis={apis} />
      <OrganizationsSection organizations={organizations} />
      <ChangesSection changes={changes} />
    </div>
  )
}

const API_LABEL: Record<ApiHealth['api'], string> = {
  openai: 'OpenAI（ChatGPT）',
  gemini: 'Gemini',
  dataforseo: 'DataForSEO',
  site: 'サイト診断（サイトの取得）',
}

function ApiHealthSection({ apis }: { apis: ApiHealth[] }) {
  return (
    <section aria-labelledby="api-health-heading" className="flex flex-col gap-3">
      <h2 id="api-health-heading" className="text-lg font-bold">
        外部 API の状態（直近 24 時間）
      </h2>
      <ul className="grid gap-3 md:grid-cols-3">
        {apis.map((api) => (
          <li
            key={api.api}
            className={`panel flex flex-col gap-1 p-4 text-sm ${api.permanentErrors > 0 ? 'border-danger' : ''}`}
          >
            <p className="font-bold">{API_LABEL[api.api]}</p>
            {api.permanentErrors > 0 && (
              <p role="alert" className="font-bold text-danger">
                待っても直らないエラー（残高切れ・認証の失敗など）が {api.permanentErrors}{' '}
                件あります
              </p>
            )}
            <p>
              エラー <span className="num">{api.errors}</span> / 呼び出し{' '}
              <span className="num">{api.total}</span>（{percent(api.errorRate, 1)}）
            </p>
            {api.lastError ? (
              <p className="text-ink-soft">
                最後のエラー：<span className="num">{formatDate(api.lastError.at)}</span>
                {api.lastError.kind === 'permanent' ? '（待っても直らない）' : '（一時的）'}
                <span className="mt-1 block break-all">{api.lastError.message}</span>
              </p>
            ) : (
              <p className="text-ink-soft">エラーはありません</p>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

const MODE_LABEL = { live: '本物', fake: 'サンプル' } as const

function OrganizationsSection({ organizations }: { organizations: AdminOrganization[] }) {
  return (
    <section aria-labelledby="organizations-heading" className="flex flex-col gap-3">
      <h2 id="organizations-heading" className="text-lg font-bold">
        組織の一覧
      </h2>
      <p className="text-sm text-ink-soft">
        本物になるのは、全体のスイッチ（LLM_MODE・SERP_MODE・SITE_MODE）が live
        のときだけです。今月の費用と月の区切りは日本時間です。月末までの見込みは、毎朝の計測の費用の目安（検索の無料枠を使い切ったあとの額）から出しています。
      </p>
      <ul className="flex flex-col gap-3">
        {organizations.map((org) => (
          <li key={org.id} className="panel grid gap-4 p-4 md:grid-cols-[1.2fr_1fr_1fr]">
            <div className="flex flex-col gap-1 text-sm">
              <p className="text-base font-bold">{org.name}</p>
              <p className="break-all text-ink-soft">{org.memberEmails.join('、') || '—'}</p>
              <p>
                ブランド <span className="num">{org.brandCount}</span>・質問{' '}
                <span className="num">{org.promptCount}</span>・作った日{' '}
                <span className="num">{formatDate(org.createdAt)}</span>
              </p>
              <p className="text-ink-soft">
                今の判定：AI {MODE_LABEL[org.modes.llm]}／DataForSEO {MODE_LABEL[org.modes.serp]}
                ／サイト {MODE_LABEL[org.modes.site]}
              </p>
              {org.isAllowedByEnv && (
                <p className="text-ink-soft">
                  LIVE_ORGANIZATION_IDS
                  にもあります（ここでオフにしても、環境変数から外すまで本物のままです）
                </p>
              )}
            </div>
            <CostSummary org={org} />
            {org.isDemo ? (
              <p className="text-sm text-ink-soft">デモ組織は本物にできません</p>
            ) : (
              <OrganizationSettingForm
                organizationId={org.id}
                organizationName={org.name}
                setting={org.setting}
              />
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

function CostSummary({ org }: { org: AdminOrganization }) {
  const budget = org.setting.monthlyBudgetUsd
  const isOver = budget !== null && org.spend.totalUsd >= budget
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p>
        今月の費用 <span className="num font-bold">{formatUsd(org.spend.totalUsd)}</span>
      </p>
      <p className="text-ink-soft">
        AI <span className="num">{formatUsd(org.spend.llmUsd)}</span>・DataForSEO{' '}
        <span className="num">{formatUsd(org.spend.serpUsd)}</span>
      </p>
      <p className={isOver ? 'font-bold text-danger' : ''}>
        上限 {budget === null ? 'なし' : <span className="num">{formatUsd(budget)}</span>}
        {org.budgetRatio !== null && <span className="num">（{percent(org.budgetRatio)}）</span>}
        {isOver && '：上限に達しています'}
      </p>
      <p className="text-ink-soft">
        月末までの見込み{' '}
        <span className="num">
          {org.projectedMonthUsd === null ? '—' : formatUsd(org.projectedMonthUsd)}
        </span>
      </p>
    </div>
  )
}

const FIELD_LABEL: Record<string, string> = {
  llmLive: '本物の AI',
  serpLive: '本物の DataForSEO',
  siteLive: '本物のサイトを読む',
  monthlyBudgetUsd: '月の費用の上限',
}

function formatSettingValue(value: unknown): string {
  if (value === true) return 'オン'
  if (value === false) return 'オフ'
  if (value === null || value === undefined) return 'なし'
  if (typeof value === 'number') return formatUsd(value)
  return String(value)
}

function ChangesSection({ changes }: { changes: AdminSettingChange[] }) {
  return (
    <section aria-labelledby="changes-heading" className="flex flex-col gap-3">
      <h2 id="changes-heading" className="text-lg font-bold">
        変更の履歴
      </h2>
      {changes.length === 0 ? (
        <p className="text-sm text-ink-soft">まだ変更はありません。</p>
      ) : (
        <div className="panel overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="whitespace-nowrap border-b border-rule text-ink-soft">
              <tr>
                <th className="px-4 py-2 font-medium">日時</th>
                <th className="px-4 py-2 font-medium">だれが</th>
                <th className="px-4 py-2 font-medium">組織</th>
                <th className="px-4 py-2 font-medium">変えたこと</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {changes.map((change) => (
                <tr key={change.id}>
                  <td className="num whitespace-nowrap px-4 py-2">
                    {formatDate(change.createdAt)}
                  </td>
                  <td className="px-4 py-2">{change.actorEmail}</td>
                  <td className="px-4 py-2">{change.organizationName}</td>
                  <td className="px-4 py-2">
                    {FIELD_LABEL[change.field] ?? change.field}：{formatSettingValue(change.before)}{' '}
                    → {formatSettingValue(change.after)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
