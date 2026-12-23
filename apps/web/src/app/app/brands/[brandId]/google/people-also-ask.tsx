'use client'

import { useState } from 'react'
import { api } from '@/lib/api-client'
import type { PeopleAlsoAskQuestion, PeopleAlsoAskStatus } from '@/lib/people-also-ask'
import { useAction } from '@/lib/use-action'

const EMPTY_MESSAGE: Record<PeopleAlsoAskStatus, string> = {
  listed: '',
  noQuestions: '「他の人はこちらも質問」は出ましたが、質問文を読み取れませんでした。',
  unreadable: '直近の検索結果は、形が想定と違うため読み取れませんでした。',
  noResults: 'まだ検索結果がありません（毎朝取ります）。',
  none: '直近の検索結果では、「他の人はこちらも質問」は出ませんでした。',
}

/**
 * 「他の人はこちらも質問」に出た質問文の一覧。AI に聞く質問として、そのまま追加できる
 * （追加は設定の質問の追加と同じ API。デモでは押せない）
 */
export function PeopleAlsoAsk(props: {
  brandId: string
  questions: PeopleAlsoAskQuestion[]
  /** 質問文がないときに、なぜないか（枠が出なかった・読み取れなかった） */
  status: PeopleAlsoAskStatus
  /** 形が想定と違い、読み取れなかった検索結果がある */
  hasUnreadable?: boolean
  /** 追加できない理由（デモ・質問が上限まであるなど） */
  disabledReason?: string
}) {
  const { run, error, pending } = useAction()
  const [adding, setAdding] = useState<string | null>(null)

  async function add(text: string) {
    setAdding(text)
    await run(() =>
      api.brands[':brandId'].prompts.$post({
        param: { brandId: props.brandId },
        json: { text, kind: 'question' },
      }),
    )
    setAdding(null)
  }

  return (
    <section aria-labelledby="paa-heading" className="flex flex-col gap-2">
      <h3 id="paa-heading" className="text-lg font-bold">
        「他の人はこちらも質問」に出た質問
      </h3>
      <p className="max-w-3xl text-sm leading-relaxed text-ink-soft">
        Google で検索した人が、続けて知りたがっている質問です。AI
        にも同じように聞かれやすいので、「AI
        に聞く質問に追加」を押すと、毎日の計測に質問文として加えられます。
      </p>
      {props.disabledReason && (
        <p id="paa-disabled-reason" className="text-xs text-ink-soft">
          {props.disabledReason}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {props.hasUnreadable && props.status !== 'unreadable' && (
        <p className="text-xs text-ink-soft">
          形が想定と違い、読み取れなかった検索結果があります（そのキーワードの質問は出ていません）。
        </p>
      )}
      {props.questions.length === 0 ? (
        <p className="text-sm text-ink-soft">{EMPTY_MESSAGE[props.status]}</p>
      ) : (
        <ul
          aria-label="他の人はこちらも質問"
          className="divide-y divide-rule rounded-[var(--radius-box)] border border-rule bg-surface"
        >
          {props.questions.map((q) => (
            <li
              key={q.text}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-2"
            >
              <span>
                {q.text}
                <span className="block text-xs text-ink-soft">
                  キーワード：{q.keywords.join('、')}
                </span>
              </span>
              {q.added ? (
                <span className="text-xs text-ink-soft">計測中の質問です</span>
              ) : q.tooLong ? (
                <span className="text-xs text-ink-soft">長すぎるため追加できません</span>
              ) : (
                <button
                  type="button"
                  className="btn-quiet text-sm"
                  onClick={() => add(q.text)}
                  disabled={props.disabledReason !== undefined || pending || adding !== null}
                  aria-describedby={props.disabledReason ? 'paa-disabled-reason' : undefined}
                >
                  {adding === q.text ? '追加中…' : 'AI に聞く質問に追加'}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
