import type { LlmMode } from '@llmo/llm'
import type { RunLlm } from '@llmo/runner'
import { Hono } from 'hono'
import { auth } from '@/lib/auth'
import { loadLlmPolicy } from '@/lib/live-policies'
import type { AppEnv } from './context'
import { isDemoOrganization } from './demo'
import { selectSiteAuditDispatcher } from './dispatch'
import { errors, handleError } from './errors'
import {
  blockDemoWrites,
  loadSession,
  requireAuth,
  requireOrg,
  resolveLlmMode,
} from './middleware/auth'
import { adminRoutes } from './routes/admin'
import { brandRoutes } from './routes/brands'
import { createRunRoutes } from './routes/runs'
import { settingsRoutes } from './routes/settings'
import { createSiteAuditRoutes } from './routes/site-audits'

/** 外から差し替えるもの。本番・開発・テストで中身を変える */
export type AppDeps = {
  /**
   * run をジョブとして投げる。
   * 開発ではリクエストのあとに同じプロセスで実行、テストではその場で実行して待つ、
   * 本番では Inngest にイベントを送る（RUN_DISPATCH=inngest）
   */
  dispatchRun: (runId: string) => Promise<void> | void
  /**
   * サイト診断をジョブとして投げる。run と同じく、開発は同じプロセス、本番は Inngest（site-audit/requested）。
   * 省略すると RUN_DISPATCH から決める
   */
  dispatchSiteAudit?: (auditId: string) => Promise<void> | void
  /**
   * 組織が本物の AI で計測しているか。省略すると LLM_MODE と、管理者の画面の許可・LIVE_ORGANIZATION_IDS から決める
   * （createLlmPolicy と同じ判定。リクエストごとに DB の許可を読む）。テストで live の組織を作るときに差し替える
   */
  llmModeFor?: (organizationId: string) => LlmMode | Promise<LlmMode>
  /**
   * 「今すぐ計測」を押した時点で、月の費用の上限を確かめるのに使う AI（本物か・どのモデルか）。
   * 省略すると、管理者の画面の許可をそのリクエストで読んで決める（loadLlmPolicy）。テストで本物の組織を作るときに差し替える
   */
  runLlmFor?: (
    organizationId: string,
  ) =>
    | Pick<RunLlm, 'mode' | 'providers' | 'extractor'>
    | Promise<Pick<RunLlm, 'mode' | 'providers' | 'extractor'>>
}

/** デモのユーザーでも使ってよい Better Auth の書き込み系（ログイン・ログアウト・別アカウントの作成） */
const AUTH_WRITES_ALLOWED_FOR_DEMO = new Set([
  '/api/auth/sign-in/email',
  '/api/auth/sign-out',
  '/api/auth/sign-up/email',
])

/**
 * API の入口。Next.js の app/api/[[...route]]/route.ts から呼ばれる。
 *
 * /api/auth/*  … Better Auth（サインアップ、ログイン、組織の作成など）
 * /api/brands  … ログイン済み＋組織を選択済みのときだけ通る。デモ組織は読み取りだけ
 * /api/admin   … 運営者（ADMIN_USER_IDS）だけ。それ以外は 404
 */
export function createApp(deps: AppDeps) {
  const llmMode = resolveLlmMode(
    deps.llmModeFor ??
      (async (organizationId) => (await loadLlmPolicy(organizationId)).modeFor(organizationId)),
  )
  return new Hono<AppEnv>()
    .basePath('/api')
    .onError(handleError)
    .on(['GET', 'POST'], '/auth/*', async (c) => {
      // デモ組織のユーザーには、組織の作成やパスワード変更などをさせない
      if (c.req.method === 'POST' && !AUTH_WRITES_ALLOWED_FOR_DEMO.has(c.req.path)) {
        const session = await auth.api.getSession({ headers: c.req.raw.headers })
        const orgId = session?.session.activeOrganizationId
        if (orgId && (await isDemoOrganization(orgId))) throw errors.demoReadOnly()
      }
      return auth.handler(c.req.raw)
    })
    .get('/health', (c) => c.json({ ok: true }))
    .route('/admin', adminRoutes)
    .use('/brands/*', loadSession, requireAuth, requireOrg, blockDemoWrites, llmMode)
    .use('/brands', loadSession, requireAuth, requireOrg, blockDemoWrites, llmMode)
    .route('/brands', brandRoutes)
    .route('/brands', settingsRoutes)
    .route('/brands', createRunRoutes(deps))
    .route('/brands', createSiteAuditRoutes(deps.dispatchSiteAudit ?? selectSiteAuditDispatcher()))
}

/** フロントから hc<AppType>() で型付きで呼ぶための型 */
export type AppType = ReturnType<typeof createApp>
