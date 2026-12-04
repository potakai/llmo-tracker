import {
  analysis,
  brand as brandTable,
  citation,
  type Db,
  type Provider,
  prompt as promptTable,
  response,
  run as runTable,
} from '@llmo/db'
import {
  type AskResult,
  DEMO_MODEL_PREFIX,
  EXTRACTION_SCHEMA_VERSION,
  type Extractor,
  estimateCostUsd,
  FAKE_MODEL_PREFIX,
  hasFreeSearchTier,
  type LlmMode,
  type ProviderId,
  type Providers,
  providerErrorDetails,
  typicalAnswerCostUsd,
  typicalExtractionCostUsd,
} from '@llmo/llm'
import { and, eq, gte, inArray, isNull, lt, notLike, or, sql } from 'drizzle-orm'
import { analyzeRun } from './analyze'
import { type BudgetStopReason, checkMonthlyBudget } from './budget'
import { cancelScheduledRunsOfDisabledBrands } from './cancel-run'
import { DEFAULT_TIMEOUT_MS, runUntilDeadline } from './deadline'
import { hostOf, isSameSite } from './site'

// DB の provider enum と LLM 側の ProviderId がずれたらここで型エラーになる
const _providerIdsMatch: [Provider] extends [ProviderId]
  ? [ProviderId] extends [Provider]
    ? true
    : never
  : never = true
void _providerIdsMatch

/** run の処理に使う AI：回答をもらうプロバイダーと、回答から言及を取り出す抽出器 */
export type RunLlm = {
  providers: Providers
  /** 回答から言及を取り出す（LLM またはルールベース） */
  extractor: Extractor
  /**
   * 本物の AI か。live なら、本物で聞き始める前に組織の月の費用の上限を確かめ、呼び出しの結果を記録する
   * （fake は費用がかからないので、どちらもしない）。省略すると fake として扱う（テストでプロバイダーを直接渡すとき）
   */
  mode?: LlmMode
}

export type ExecuteRunDeps = {
  db: Db
  /** 同時に投げる質問の数（API のレート制限に合わせて調整） */
  concurrency?: number
  /** 1 回の質問・抽出のタイムアウト */
  timeoutMs?: number
} & (
  | RunLlm
  /** 組織ごとに AI を選ぶ（本物の AI を使ってよい組織だけ live にする）。run のブランドの組織 ID が渡される */
  | { llmFor: (organizationId: string) => RunLlm }
)

export type RunSummary = {
  runId: string
  status: 'succeeded' | 'partial' | 'failed' | 'cancelled'
  total: number
  succeeded: number
  failed: number
  totalCostUsd: number
}

type Task = {
  promptId: string
  promptText: string
  provider: ProviderId
  sampleIndex: number
}

const FINISHED = new Set(['succeeded', 'partial', 'failed', 'cancelled'])

/** run がない（ブランドごと消された など）。ジョブはリトライしても意味がないので、すぐ諦める */
export class RunNotFoundError extends Error {
  constructor(readonly runId: string) {
    super(`run ${runId} が見つかりません`)
  }
}

export type RunSliceOptions = {
  /**
   * この時間（ミリ秒）を使い切ったら、新しい質問・抽出を始めない。投げ途中のものは待つので、
   * 1 回の呼び出しは最長で budgetMs + timeoutMs くらいかかる。
   */
  budgetMs: number
  /** この時刻より前に失敗した回答だけを聞き直す。省略すると、失敗した回答は聞き直さない */
  retryFailedBefore?: Date
}

export type RunSliceResult = { done: false } | { done: true; summary: RunSummary }

/**
 * 実行バッチを1つ処理する：質問 × AI × サンプル数 の分だけ AI に聞いて、回答を保存する。
 * 中身は executeRunSlice を終わるまで呼ぶだけ。呼び出しの最初の時刻より前に失敗していた回答は聞き直す。
 *
 * 何度呼んでも安全（冪等）に作ってある：
 * - すでに成功している回答は聞き直さない（途中で落ちても、続きから再開できる）
 * - 失敗している回答だけを聞き直して上書きする
 * - 終わっている run を渡されたら、何もせず集計だけ返す
 */
export async function executeRun(deps: ExecuteRunDeps, runId: string): Promise<RunSummary> {
  const retryFailedBefore = await dbNow(deps.db)
  // 区切る必要がない（時間の上限がない）ので予算は無制限。1 回の slice で最後まで進む
  const options = { budgetMs: Number.POSITIVE_INFINITY, retryFailedBefore }
  for (;;) {
    const result = await executeRunSlice(deps, runId, options)
    if (result.done) return result.summary
  }
}

/**
 * run を時間で区切って少しずつ処理する。1 回の呼び出しを、サーバーレス関数の実行時間の上限内に収めるため。
 *
 * - まだ回答がない（または retryFailedBefore より前に失敗した）分を聞く。予算を使い切ったら新しく投げず、
 *   投げ途中のものを待って { done: false } を返す
 * - 回答が揃っていたら言及を抽出する。抽出も予算で区切る
 * - 抽出まで終わったら run を終わらせて { done: true, summary } を返す。終わっている run なら何もしない
 *
 * 毎回 DB から残りを数え直すので、どこで区切られても（落ちても）続きから再開できる。
 */
export async function executeRunSlice(
  deps: ExecuteRunDeps,
  runId: string,
  options: RunSliceOptions,
): Promise<RunSliceResult> {
  const deadline = Date.now() + options.budgetMs
  const { db } = deps

  const target = await db.query.run.findFirst({
    where: eq(runTable.id, runId),
    with: {
      brand: {
        with: {
          competitors: true,
          prompts: { where: isNull(promptTable.archivedAt) },
        },
      },
    },
  })
  if (!target) throw new RunNotFoundError(runId)
  // 終わっている run（取り消した run を含む）なら何もしない
  if (FINISHED.has(target.status)) {
    return { done: true, summary: await summarizeFinished(db, runId, target.status) }
  }
  const { providers, extractor, mode } =
    'llmFor' in deps ? deps.llmFor(target.brand.organizationId) : deps

  // 本物の AI を初めて使う前に、月の費用の上限を確かめる（run ごとに 1 回）。始める前（queued）だけでなく、
  // フェイクで始まった run が途中で本物に切り替わったときも、その時点で確かめる（liveBudgetCheckedAt が空なら）。
  // 一度確かめて通った run は、途中で上限を超えても最後までやる（確かめたときに、残りの見込みを足しているため）
  if (mode === 'live' && target.liveBudgetCheckedAt === null) {
    // 見込み：残っている回答の取得と、残っている分析（分析が要る回答と、これから取る回答の分）
    const remaining = await pendingTasks(db, runId, target.brand, options.retryFailedBefore)
    const analyses = (await countPendingAnalyses(db, runId)) + remaining.length
    const budget = await checkMonthlyBudget(db, {
      organizationId: target.brand.organizationId,
      projectedUsd: sumCosts(
        projectedTasksCostUsd(remaining, providers),
        projectedAnalysesCostUsd(analyses, extractor),
      ),
    })
    if (!budget.allowed) {
      if (await cancelForBudget(db, runId, budget.reason)) {
        return { done: true, summary: await summarizeFinished(db, runId, 'cancelled') }
      }
      // 確かめている間に終わった・取り消されたなど。読み直す
      return executeRunSlice(deps, runId, options)
    }
    await markLiveBudgetChecked(db, runId)
  }

  if (!(await startRun(db, runId))) {
    // 開始できなかった。自動計測がオフのブランドの queued の自動 run なら、実行せずに取り消す。
    // 朝のジョブの配信ステップだけが再試行されると、オフにする前に作った自動 run が届くため
    const cancelled = await cancelScheduledRunsOfDisabledBrands(db, eq(runTable.id, runId))
    if (cancelled.length > 0) {
      return { done: true, summary: await summarizeFinished(db, runId, 'cancelled') }
    }
    // 読んだあとに終わった・取り消されたなど。読み直して、終わっていればそのまま返す
    return executeRunSlice(deps, runId, options)
  }

  const brand = target.brand
  const tasks = await pendingTasks(db, runId, brand, options.retryFailedBefore)
  const hints = { names: [brand.name, ...brand.competitors.map((c) => c.name)] }
  const concurrency = deps.concurrency ?? DEFAULT_CONCURRENCY
  // 本物の API の呼び出しは、プロバイダーに渡した fetch が 1 回ごとに記録する（SDK の再試行も含む。createLlmPolicy）
  const asked = await runUntilDeadline(tasks, { concurrency, deadline }, async (task) => {
    try {
      const result = await providers[task.provider].ask({
        prompt: task.promptText,
        abortSignal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        fakeHints: hints,
      })
      await saveSuccess(db, runId, task, result, brand.domain)
    } catch (error) {
      await saveFailure(db, runId, task, providers[task.provider].model, error)
    }
  })
  if (asked < tasks.length) return { done: false }
  // この回で質問を進めて締め切りを過ぎていたら、抽出は次の回に回す（最低 1 件の進捗は質問で済んでいる）
  if (tasks.length > 0 && Date.now() >= deadline) return { done: false }

  // 回答がそろってから、まとめて分析する（分析だけ失敗しても回答は残る。あとから再分析できる）
  const { remaining } = await analyzeRun(
    { db, extractor, concurrency, timeoutMs: deps.timeoutMs },
    runId,
    { deadline },
  )
  if (remaining > 0) return { done: false }

  const summary = await summarize(db, runId)
  await db
    .update(runTable)
    .set({ status: summary.status, finishedAt: new Date(), totalCostUsd: summary.totalCostUsd })
    .where(eq(runTable.id, runId))
  return { done: true, summary }
}

// ---------------------------------------------------------------------------

const DEFAULT_CONCURRENCY = 4

type BrandForTasks = {
  prompts: { id: string; text: string }[]
  providers: ProviderId[]
  samplesPerPrompt: number
}

/**
 * まだ聞く必要がある回答の一覧。成功済みは除く。失敗済みは、retryFailedBefore より前に失敗したものだけ残す
 * （同じ通しの中で失敗したものを聞き直し続けると、失敗し続ける AI があったときに終わらないため）。
 */
async function pendingTasks(
  db: Db,
  runId: string,
  brand: BrandForTasks,
  retryFailedBefore: Date | undefined,
): Promise<Task[]> {
  // 聞き終わった行：成功したもの、または retryFailedBefore 以降に失敗したもの（省略時は失敗もすべて）
  const isSettled =
    retryFailedBefore === undefined
      ? undefined
      : or(eq(response.status, 'succeeded'), gte(response.createdAt, retryFailedBefore))
  const settled = await db
    .select({
      promptId: response.promptId,
      provider: response.provider,
      sampleIndex: response.sampleIndex,
    })
    .from(response)
    .where(and(eq(response.runId, runId), isSettled))
  const settledKeys = new Set(settled.map((r) => key(r.promptId, r.provider, r.sampleIndex)))

  return brand.prompts.flatMap((p) =>
    brand.providers.flatMap((provider) =>
      Array.from({ length: brand.samplesPerPrompt }, (_, sampleIndex) => ({
        promptId: p.id,
        promptText: p.text,
        provider,
        sampleIndex,
      })).filter((t) => !settledKeys.has(key(t.promptId, t.provider, t.sampleIndex))),
    ),
  )
}

/** DB の時計での現在時刻（response.created_at と比べるため、アプリの時計は使わない） */
export async function dbNow(db: Db): Promise<Date> {
  // ミリ秒に切り捨てるので、この時刻以降に保存された行は必ず「以降」と判定される
  const [row] = await db.execute<{ ms: string }>(
    sql`select floor(extract(epoch from now()) * 1000)::bigint::text as ms`,
  )
  if (!row) throw new Error('DB の現在時刻を取得できませんでした')
  return new Date(Number(row.ms))
}

function key(promptId: string, provider: string, sampleIndex: number) {
  return `${promptId}:${provider}:${sampleIndex}`
}

const conflictTarget = [response.runId, response.promptId, response.provider, response.sampleIndex]

async function saveSuccess(
  db: Db,
  runId: string,
  task: Task,
  result: AskResult,
  brandDomain: string | null,
) {
  const at = new Date()
  const values = {
    runId,
    promptId: task.promptId,
    provider: task.provider,
    sampleIndex: task.sampleIndex,
    model: result.model,
    status: 'succeeded' as const,
    answerText: result.text,
    error: null,
    latencyMs: result.latencyMs,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    searchCount: result.searchCount,
    costUsd: estimateCostUsd({
      ...result,
      at,
      searchesUsedThisMonth: await countSearchesThisMonth(db, result, at),
    }),
  }

  await db.transaction(async (tx) => {
    // 前回失敗していた行だけは上書きする。成功済みの行はそのまま（返り値が空になる）
    const [saved] = await tx
      .insert(response)
      .values(values)
      .onConflictDoUpdate({
        target: conflictTarget,
        set: { ...values, createdAt: new Date() },
        setWhere: eq(response.status, 'failed'),
      })
      .returning({ id: response.id })
    if (!saved) return

    await tx.delete(citation).where(eq(citation.responseId, saved.id))
    const citations = toCitations(result.sources, brandDomain)
    if (citations.length > 0) {
      await tx.insert(citation).values(citations.map((c) => ({ ...c, responseId: saved.id })))
    }
  })
}

/**
 * 検索の無料枠の見積もりのため、当月（UTC）にアプリ全体で使った検索の回数（search_count の合計）を数える。
 * 無料枠のないモデルは undefined。
 * - 無料枠は API キー（＝アプリ全体）で共有されるので、組織では絞らない
 * - 料金表にあるかどうかに関係なく、同じ provider の本物の回答をすべて数える（フェイクとデモは本物の API を使っていないので除く）
 * - 検索回数を保存する前の回答（search_count が null）は、1 回として数える
 * - 同時に保存される回答どうしは互いを数えない（既知の制限。pricing.ts のコメントを参照）
 */
async function countSearchesThisMonth(
  db: Db,
  result: AskResult,
  at: Date,
): Promise<number | undefined> {
  if (result.searchCount === 0 || !hasFreeSearchTier({ ...result, at })) return undefined
  const monthStart = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1))
  const [row] = await db
    .select({ searches: sql<number>`coalesce(sum(coalesce(${response.searchCount}, 1)), 0)::int` })
    .from(response)
    .where(
      and(
        eq(response.provider, result.provider),
        notLike(response.model, `${FAKE_MODEL_PREFIX}%`),
        notLike(response.model, `${DEMO_MODEL_PREFIX}%`),
        eq(response.status, 'succeeded'),
        gte(response.createdAt, monthStart),
      ),
    )
  return row?.searches ?? 0
}

async function saveFailure(db: Db, runId: string, task: Task, model: string, error: unknown) {
  // HTTP のステータスと API のエラーコードを頭に付ける（「HTTP 429 insufficient_quota: ...」）
  const message = providerErrorDetails(error).message
  const values = {
    runId,
    promptId: task.promptId,
    provider: task.provider,
    sampleIndex: task.sampleIndex,
    model,
    status: 'failed' as const,
    answerText: null,
    error: message.slice(0, 1000),
  }
  await db
    .insert(response)
    .values(values)
    .onConflictDoUpdate({
      target: conflictTarget,
      set: { ...values, createdAt: sql`now()` },
      setWhere: eq(response.status, 'failed'),
    })
}

/** 引用元を DB の形にする。同じ URL は最初の1つだけ残す */
export function toCitations(
  sources: readonly { url: string; title?: string | null }[],
  brandDomain: string | null,
) {
  const seen = new Set<string>()
  const rows: {
    url: string
    domain: string
    title: string | null
    position: number
    isOwnDomain: boolean
  }[] = []
  for (const source of sources) {
    if (seen.has(source.url)) continue
    const domain = hostOf(source.url)
    if (domain === null) continue
    seen.add(source.url)
    rows.push({
      url: source.url,
      domain,
      title: source.title ?? null,
      position: rows.length,
      isOwnDomain: isSameSite(domain, brandDomain),
    })
  }
  return rows
}

/**
 * run を running にする。開始できたら true。
 * 確認と開始を 1 つの UPDATE で行うので、確認から開始までのあいだに自動計測がオフにされても開始しない。
 * - queued の自動 run：ブランドの自動計測がオンのときだけ開始する
 * - queued の手動 run：オフでも開始する（「今すぐ計測」はオフでも使える）
 * - running の run：区切って続きから再開する分。途中でオフにされても最後まで実行する
 * - 終わった run（取り消しを含む）：開始しない（取り消した run を running に戻さない）
 */
export async function startRun(db: Db, runId: string): Promise<boolean> {
  const [started] = await db
    .update(runTable)
    .set({ status: 'running', startedAt: sql`coalesce(${runTable.startedAt}, now())` })
    .where(
      and(
        eq(runTable.id, runId),
        or(
          eq(runTable.status, 'running'),
          and(
            eq(runTable.status, 'queued'),
            or(
              eq(runTable.trigger, 'manual'),
              inArray(
                runTable.brandId,
                db
                  .select({ id: brandTable.id })
                  .from(brandTable)
                  .where(eq(brandTable.scheduleEnabled, true)),
              ),
            ),
          ),
        ),
      ),
    )
    .returning({ id: runTable.id })
  return started !== undefined
}

/**
 * 1 回答あたりの、本物の AI の費用の目安（USD）。目安は検索の無料枠を使い切ったあとの額（少なく見積もらない）。
 * 料金表にないモデルは null
 */
function perAnswerCostUsd(provider: ProviderId, providers: Providers, at: Date): number | null {
  return typicalAnswerCostUsd({
    provider,
    model: providers[provider].model,
    at,
    beyondFreeSearches: true,
  })
}

/**
 * これから聞く回答の、本物の AI の費用の見込み（USD）。回答ごとの目安の合計。
 * 料金表にないモデルの回答が 1 つでもあれば null（見込みを出せない。上限を決めている組織では止める）
 */
export function projectedTasksCostUsd(
  tasks: readonly { provider: ProviderId }[],
  providers: Providers,
  at: Date = new Date(),
): number | null {
  let total = 0
  for (const task of tasks) {
    const cost = perAnswerCostUsd(task.provider, providers, at)
    if (cost === null) return null
    total += cost
  }
  return total
}

/**
 * これから分析する回答の数 × 1 回の抽出の目安（USD）。本物の AI の抽出器（model がある）だけ費用がかかる。
 * 料金表にない抽出器のモデル（EXTRACTOR_MODEL）なら null（見込みを出せない。上限を決めている組織では止める）
 */
export function projectedAnalysesCostUsd(
  count: number,
  extractor: Pick<Extractor, 'model'> | undefined,
  at: Date = new Date(),
): number | null {
  if (count === 0 || extractor?.model === undefined) return 0
  const perAnalysis = typicalExtractionCostUsd(extractor.model, at)
  return perAnalysis === null ? null : count * perAnalysis
}

/** 見込みの合計。どれかが null（見込みを出せない）なら null */
function sumCosts(...costs: (number | null)[]): number | null {
  return costs.some((c) => c === null) ? null : costs.reduce<number>((sum, c) => sum + (c ?? 0), 0)
}

/**
 * run 1 回分の、本物の AI の費用の見込み（USD）。質問 × AI × 聞く回数 × （1 回答の目安 ＋ 1 回の分析の目安）。
 * 料金表にないモデル（回答の AI・抽出器）があれば null（「今すぐ計測」を押した時点の確かめに使う）
 */
export function projectedRunCostUsd(
  brand: BrandForTasks,
  providers: Providers,
  extractor?: Pick<Extractor, 'model'>,
  at: Date = new Date(),
): number | null {
  const answers = brand.prompts.length * brand.samplesPerPrompt
  const perPromptSample = projectedTasksCostUsd(
    brand.providers.map((provider) => ({ provider })),
    providers,
    at,
  )
  if (perPromptSample === null) return null
  return sumCosts(
    answers * perPromptSample,
    projectedAnalysesCostUsd(answers * brand.providers.length, extractor, at),
  )
}

/** まだ分析していない（または古い版のスキーマで分析した）、成功した回答の数 */
async function countPendingAnalyses(db: Db, runId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(response)
    .leftJoin(analysis, eq(analysis.responseId, response.id))
    .where(
      and(
        eq(response.runId, runId),
        eq(response.status, 'succeeded'),
        or(isNull(analysis.responseId), lt(analysis.schemaVersion, EXTRACTION_SCHEMA_VERSION)),
      ),
    )
  return row?.count ?? 0
}

/**
 * 月の費用の上限のために、本物で聞き始める前の run を取り消す。取り消せたら true。
 * queued の run と、フェイクで始まって本物に切り替わった running の run（上限をまだ確かめていないもの）が対象。
 * 取り消した run の、それまでの回答は残す
 */
async function cancelForBudget(db: Db, runId: string, reason: BudgetStopReason): Promise<boolean> {
  const cancelled = await db
    .update(runTable)
    .set({ status: 'cancelled', cancelReason: reason, finishedAt: new Date() })
    .where(
      and(
        eq(runTable.id, runId),
        inArray(runTable.status, ['queued', 'running']),
        isNull(runTable.liveBudgetCheckedAt),
      ),
    )
    .returning({ id: runTable.id })
  return cancelled.length > 0
}

/** 本物で聞き始める前に、上限を確かめて通ったことを残す（その run では、もう確かめない） */
async function markLiveBudgetChecked(db: Db, runId: string): Promise<void> {
  await db
    .update(runTable)
    .set({ liveBudgetCheckedAt: new Date() })
    .where(and(eq(runTable.id, runId), isNull(runTable.liveBudgetCheckedAt)))
}

/** 終わっている run の集計。取り消した run は、回答の数から決めずに cancelled のまま返す */
async function summarizeFinished(db: Db, runId: string, status: string): Promise<RunSummary> {
  const summary = await summarize(db, runId)
  return status === 'cancelled' ? { ...summary, status: 'cancelled' } : summary
}

async function summarize(db: Db, runId: string): Promise<RunSummary> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      succeeded: sql<number>`count(*) filter (where ${response.status} = 'succeeded')::int`,
      cost: sql<string>`coalesce(sum(${response.costUsd}), 0)`,
    })
    .from(response)
    .where(eq(response.runId, runId))
  const total = row?.total ?? 0
  const succeeded = row?.succeeded ?? 0
  const failed = total - succeeded
  return {
    runId,
    status: succeeded === 0 ? 'failed' : failed > 0 ? 'partial' : 'succeeded',
    total,
    succeeded,
    failed,
    totalCostUsd: Math.round(Number(row?.cost ?? 0) * 10_000) / 10_000,
  }
}
