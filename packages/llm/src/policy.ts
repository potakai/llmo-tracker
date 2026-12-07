import type { Extractor } from './extract/types'

/** live = 本物の AI（費用がかかる）、fake = フェイク（費用ゼロ。動作確認用の作り物の回答） */
export type LlmMode = 'live' | 'fake'

type Env = Record<string, string | undefined>

/**
 * DB から読んだ、本物を使う許可（種類ごとに読んだもの）。
 * ポリシーは DB を読まない。読む側（ジョブのステップ・画面のリクエスト）が、その時点の許可を読んで渡す
 */
export type LiveGrants = {
  /** 管理者の画面で本物にしてある組織（organization_setting） */
  allowed: ReadonlySet<string>
  /**
   * 本物にしない組織（デモ組織）。管理者の画面の許可・LIVE_ORGANIZATION_IDS（* を含む）より優先する。
   * 管理者の画面でもデモは本物にできないが、環境変数の * や、画面を通さずに入れた DB の値でも本物にしないため。
   * 'all' は、デモかどうかを確かめられなかった（DB を読めなかった）ので、どの組織も本物にしない
   */
  denied?: ReadonlySet<string> | 'all'
}

const NO_GRANTS: LiveGrants = { allowed: new Set() }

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
 * - ただし、デモ組織（grants.denied）は、どちらにあっても fake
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
 * スイッチがオフなら、DB で本物にしてあっても fake。デモ組織（grants.denied）は、許可があっても fake
 */
export function liveModeBySwitch(
  switchValue: string | undefined,
  env: Env,
  grants: LiveGrants = NO_GRANTS,
): (organizationId: string) => LlmMode {
  if (switchValue !== 'live') return () => 'fake'
  const isAllowedByEnv = isLiveOrganizationAllowed(env)
  return (organizationId) => {
    if (grants.denied === 'all' || grants.denied?.has(organizationId)) return 'fake'
    return grants.allowed.has(organizationId) || isAllowedByEnv(organizationId) ? 'live' : 'fake'
  }
}

/**
 * live / fake の AI を作る関数を受け取って（組織ごとに 1 回だけ作る）、組織ごとに使い分けるポリシーを作る。
 * 作る関数を外から渡すのは、テストで本物の API キーなしに確かめるため。
 */
export function createLlmPolicyWith<P>(
  env: Env,
  build: (mode: LlmMode, organizationId: string) => { providers: P; extractor: Extractor },
  grants: LiveGrants = NO_GRANTS,
): LlmPolicy<P> {
  const modeFor = liveModeFor(env, grants)
  // 組織ごとに作る（本物の API の呼び出しを、組織の ID を付けて記録するため）
  const built = new Map<string, { providers: P; extractor: Extractor }>()
  return {
    modeFor,
    llmFor(organizationId) {
      const mode = modeFor(organizationId)
      const key = `${mode}:${organizationId}`
      let llm = built.get(key)
      if (!llm) {
        llm = build(mode, organizationId)
        built.set(key, llm)
      }
      return { mode, ...llm }
    },
  }
}
