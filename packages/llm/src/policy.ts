import type { Extractor } from './extract/types'

/** live = 本物の AI（費用がかかる）、fake = フェイク（費用ゼロ。動作確認用の作り物の回答） */
export type LlmMode = 'live' | 'fake'

type Env = Record<string, string | undefined>

/**
 * 管理者の画面で本物にしてある組織の ID（DB の organization_setting から、種類ごとに読んだもの）。
 * ポリシーは DB を読まない。読む側（ジョブのステップ・画面のリクエスト）が、その時点の許可を読んで渡す
 */
export type LiveGrants = ReadonlySet<string>

const NO_GRANTS: LiveGrants = new Set()

export type LlmPolicy<P> = {
  /** その組織で本物の AI を使うか */
  modeFor(organizationId: string): LlmMode
  /** その組織で使う AI（プロバイダーと抽出器）。live / fake それぞれ最初に使うときに 1 回だけ作る */
  llmFor(organizationId: string): { mode: LlmMode; providers: P; extractor: Extractor }
}

/**
 * どの組織で本物の AI を使うか。両方を満たすときだけ live、それ以外はすべて fake：
 * - LLM_MODE=live（全体のスイッチ）
 * - その組織が管理者の画面で本物にしてある（grants）、または LIVE_ORGANIZATION_IDS（カンマ区切り）にある。
 *   `*` ならすべての組織。環境変数は、DB が読めないときの予備と、移行のために残している
 *
 * 公開している本番では誰でもサインアップしてブランドを登録できるので、
 * 許可した組織だけが API の費用を発生させられるようにする。
 * 許可は DB（管理者だけが書ける）と環境変数に置く（組織の metadata はユーザーが Better Auth の API で書き換えられるため使わない）。
 */
export function liveModeFor(
  env: Env,
  grants: LiveGrants = NO_GRANTS,
): (organizationId: string) => LlmMode {
  return liveModeBySwitch(env.LLM_MODE, env, grants)
}

/**
 * 本物の API を使ってよい組織か（LIVE_ORGANIZATION_IDS。カンマ区切り、`*` ならすべて）。
 * 許可の一覧は AI と DataForSEO で 1 つにする（それぞれのスイッチ LLM_MODE / SERP_MODE とは別）
 */
export function isLiveOrganizationAllowed(env: Env): (organizationId: string) => boolean {
  const allowed = new Set(
    (env.LIVE_ORGANIZATION_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  )
  if (allowed.has('*')) return () => true
  return (organizationId) => allowed.has(organizationId)
}

/**
 * スイッチ（LLM_MODE や SERP_MODE の値）が live で、かつ DB の許可（grants）か環境変数の許可の一覧にある組織だけ live。
 * スイッチがオフなら、DB で本物にしてあっても fake
 */
export function liveModeBySwitch(
  switchValue: string | undefined,
  env: Env,
  grants: LiveGrants = NO_GRANTS,
): (organizationId: string) => LlmMode {
  if (switchValue !== 'live') return () => 'fake'
  const isAllowedByEnv = isLiveOrganizationAllowed(env)
  return (organizationId) =>
    grants.has(organizationId) || isAllowedByEnv(organizationId) ? 'live' : 'fake'
}

/**
 * live / fake の AI を作る関数を受け取って、組織ごとに使い分けるポリシーを作る。
 * 作る関数を外から渡すのは、テストで本物の API キーなしに確かめるため。
 */
export function createLlmPolicyWith<P>(
  env: Env,
  build: (mode: LlmMode) => { providers: P; extractor: Extractor },
  grants: LiveGrants = NO_GRANTS,
): LlmPolicy<P> {
  const modeFor = liveModeFor(env, grants)
  const built = new Map<LlmMode, { providers: P; extractor: Extractor }>()
  return {
    modeFor,
    llmFor(organizationId) {
      const mode = modeFor(organizationId)
      let llm = built.get(mode)
      if (!llm) {
        llm = build(mode)
        built.set(mode, llm)
      }
      return { mode, ...llm }
    },
  }
}
