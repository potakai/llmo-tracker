import 'server-only'
import { createLlmPolicy, type LlmPolicy, type Providers } from '@llmo/llm'
import {
  type LiveGrantsByKind,
  loadLiveGrants,
  recordExternalApiCall,
  type SiteAuditDeps,
} from '@llmo/runner'
import { createSerpPolicy, type SerpPolicy } from '@llmo/serp'
import { createSitePolicy, type SitePolicy } from '@llmo/site'
import { db } from '@/lib/db'

/**
 * 組織ごとに本物とフェイクを使い分けるポリシー（AI・DataForSEO・サイト診断）。
 * 本物になるのは、全体のスイッチ（LLM_MODE・SERP_MODE・SITE_MODE）が live で、かつ管理者の画面で本物にしてある
 * （DB の organization_setting）か LIVE_ORGANIZATION_IDS にある組織だけ。
 *
 * 許可はプロセスの途中で変わる（管理者が画面で切り替える）ので、ポリシーを使い回さない。
 * ジョブのステップ・画面のリクエストの最初に 1 回これを呼び、そのステップ・リクエストの中では同じものを使う
 * （質問やページごとに DB を読まない）。プロバイダーは、そのポリシーで最初に使うときに作る
 * （フェイクの組織しか使わなければ、API キーがなくても動く）
 */
export type LivePolicies = { llm: LlmPolicy<Providers>; serp: SerpPolicy; site: SitePolicy }

/**
 * 本物を使う許可を DB から読む。organizationId を渡すと、その組織の分だけ読む。
 * 管理者の画面の設定が読めないときは環境変数（LIVE_ORGANIZATION_IDS）だけで判定し、
 * デモかどうかを確かめられないときは、どの組織も本物にしない（loadLiveGrants）
 */
export async function loadGrants(organizationId?: string): Promise<LiveGrantsByKind> {
  return loadLiveGrants(db, organizationId)
}

export async function loadLivePolicies(organizationId?: string): Promise<LivePolicies> {
  const grants = await loadGrants(organizationId)
  return {
    // 本物の AI へのリクエストは、SDK の再試行も含めて 1 回ごとに記録する
    llm: createLlmPolicy(process.env, grants.llm, {
      onApiCall: (call) => recordExternalApiCall(db, call),
    }),
    serp: createSerpPolicy(process.env, grants.serp),
    site: createSitePolicy(process.env, grants.site),
  }
}

export async function loadLlmPolicy(organizationId?: string): Promise<LlmPolicy<Providers>> {
  return (await loadLivePolicies(organizationId)).llm
}

export async function loadSerpPolicy(organizationId?: string): Promise<SerpPolicy> {
  return (await loadLivePolicies(organizationId)).serp
}

export async function loadSitePolicy(organizationId?: string): Promise<SitePolicy> {
  return (await loadLivePolicies(organizationId)).site
}

/** サイト診断を動かすのに要るもの（packages/runner に渡す）。ステップの最初に読んだ許可で作る */
export async function loadSiteAuditDeps(): Promise<SiteAuditDeps> {
  const site = await loadSitePolicy()
  return { db, fetcherFor: site.fetcherFor, modeFor: site.modeFor }
}
