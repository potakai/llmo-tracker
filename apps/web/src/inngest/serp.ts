import {
  claimDailySerpTasks,
  collectSerpResults,
  giveUpSerpTasks,
  postSerpTasks,
  RECOVERY_CRON,
  recoverStaleSerpResults,
  type SerpDeps,
  tokyoDate,
  waitAndCollectSerpResults,
} from '@llmo/runner'
import { db } from '@/lib/db'
import { loadLivePolicies, loadSerpPolicy } from '@/lib/live-policies'
import { inngest } from './client'

// 中身はすべて packages/runner にある。ここはそれを Inngest のステップに載せるだけ

/**
 * 1 ステップで、新しい呼び出しを始めてよい時間。予算を使い切っても呼び出し途中のものは待つので、
 * 1 ステップは最長で これ + DataForSEO のタイムアウト（60 秒）+ 抽出のタイムアウト（60 秒）くらい。
 * execute-run の slice（45 秒 + 120 秒）と同じ長さに収まる（/api/inngest の maxDuration を参照）
 */
const SLICE_BUDGET_MS = 45_000
/**
 * 頼んでから結果を取りに行くまで・取りに行く間隔。Standard queue は平均 5 分ほどで結果が出る
 * （https://dataforseo.com/pricing/google-serp/google-organic-serp-api）。step.sleep の間は関数は動いていないので、
 * 待っている時間は関数の実行時間の上限に数えられない
 */
const WAIT_BETWEEN_COLLECTS = '5m'
/** 取りに行く回数の上限。5 分 × 12 回 = 1 時間（Standard queue の目標は 45 分以内） */
const MAX_COLLECT_ROUNDS = 12

/**
 * ステップの最初に 1 回呼ぶ。本物を使う許可を DB から読んでポリシーを作るので、管理者が許可を外したら、
 * 次のステップから本物の DataForSEO（頼む・取りに行く）と本物の抽出器を呼ばない
 */
const serpDeps = async (): Promise<SerpDeps> => {
  const { serp, llm } = await loadLivePolicies()
  return { db, serp, extractorFor: (organizationId) => llm.llmFor(organizationId).extractor }
}

/**
 * 毎朝の Google の検索（日本時間 6 時）。キーワードの質問ごとに DataForSEO に検索を頼み、数分待って結果を取りに行く。
 *
 * AI の計測（daily-runs → execute-run）とは別の関数にしている：
 * - 片方が失敗しても、もう片方は進む（DataForSEO が止まっても AI の計測は続く。逆も同じ）
 * - 結果を待つ step.sleep のあいだ、execute-run の同時実行の枠を使わない
 *
 * 二重に課金しないように：
 * - 行は (キーワード, 日付) で一意。関数のやり直しでも、同じ日のキーワードは 1 回しか頼まない
 * - task ID は待つ前に DB に保存し、やり直しのときは保存した ID で結果を取りに行く
 *
 * 期限：行を作ってから 2 時間（SERP_JOB_DEADLINE_MINUTES）を過ぎた行には、新しく頼まず・取りに行かず、
 * 理由付きで failed にする。それでも残った行は recover-stale-serp が 3 時間で拾う（packages/runner/src/serp-limits.ts）
 */
export const serpDailyFunction = inngest.createFunction(
  {
    id: 'serp-daily',
    triggers: [{ cron: 'TZ=Asia/Tokyo 0 6 * * *' }],
    // 同じ日の検索が 2 つ同時に動かないようにする（頼む行の確保は DB でも守っている）
    concurrency: [{ limit: 1 }],
    // リトライを使い切ったら、その日の結果待ちの行を終わらせる（理由つきの失敗として残す）
    onFailure: async ({ event, logger }) => {
      const date = tokyoDate(new Date(event.data.event.ts ?? Date.now()))
      const closed = await giveUpSerpTasks(db, date)
      if (closed > 0)
        logger.warn('ジョブが失敗したので、Google の検索を終わらせました', { date, closed })
    },
  },
  async ({ event, step, logger }) => {
    const date = tokyoDate(new Date(event.ts ?? Date.now()))
    const { claimed } = await step.run('claim', async () =>
      claimDailySerpTasks(db, date, (await loadSerpPolicy()).modeFor),
    )

    for (let slice = 1; ; slice += 1) {
      const posted = await step.run(`post-${slice}`, async () =>
        postSerpTasks(await serpDeps(), date, { budgetMs: SLICE_BUDGET_MS }),
      )
      if (posted.remaining === 0) break
    }

    // 待って取りに行く、を最大 MAX_COLLECT_ROUNDS 回。1 回のラウンドではカーソルを進めて全部の行を 1 回ずつ確かめる
    const { rounds, pending } = await waitAndCollectSerpResults(
      {
        run: async (name, fn) => (await step.run(name, fn)) as Awaited<ReturnType<typeof fn>>,
        sleep: (name) => step.sleep(name, WAIT_BETWEEN_COLLECTS),
      },
      async (after) =>
        collectSerpResults(await serpDeps(), date, { budgetMs: SLICE_BUDGET_MS, after }),
      { maxRounds: MAX_COLLECT_ROUNDS },
    )

    const gaveUp = await step.run('give-up', () => giveUpSerpTasks(db, date))
    const summary = { date, claimed, rounds, pending, gaveUp }
    logger.info('Google の検索が終わりました', summary)
    return summary
  },
)

/**
 * Google の検索の行の回収（1 時間ごと。間隔は packages/runner/src/recovery-schedule.ts）。作ってから 3 時間（DEFAULT_SERP_STALE_AFTER_MINUTES）を過ぎても
 * pending の行を、理由付きで failed にする（頼み直しはしない）。serp-daily は 2 時間で自分の行を閉じるので、
 * ここで拾うのは、ジョブが取り消された・落ちた・onFailure が失敗したなどで残った行だけ。
 * run の回収（recover-stale-runs）とは別の関数にして、片方のリトライが尽きても、もう片方は動くようにしている
 */
export const recoverStaleSerpFunction = inngest.createFunction(
  { id: 'recover-stale-serp', triggers: [{ cron: RECOVERY_CRON }] },
  async ({ step, logger }) => {
    const recovered = await step.run('recover-stale-serp', () => recoverStaleSerpResults(db))
    if (recovered > 0) {
      logger.warn('結果待ちのまま残っていた Google の検索を終わらせました', { recovered })
    }
    return { recovered }
  },
)
