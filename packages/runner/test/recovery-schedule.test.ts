import { createDb, run, serpResult, siteAudit } from '@llmo/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import {
  claimSerpTasks,
  createManualRun,
  createManualSiteAudit,
  DEFAULT_SERP_STALE_AFTER_MINUTES,
  DEFAULT_SITE_AUDIT_STALE_AFTER_MINUTES,
  DEFAULT_STALE_AFTER_MINUTES,
  MAX_MINUTES_UNTIL_RECOVERED,
  RECOVERY_CRON,
  RECOVERY_INTERVAL_MINUTES,
  recoverStaleRuns,
  recoverStaleSerpResults,
  recoverStaleSiteAudits,
  SERP_JOB_DEADLINE_MINUTES,
} from '../src'
import { db, seedBrand } from './fixtures'

/** 流した SQL を数えられる DB（中身はテスト用 DB と同じ） */
function countingDb() {
  const queries: string[] = []
  const counted = createDb(process.env.TEST_DATABASE_URL!, {
    logger: { logQuery: (query) => queries.push(query) },
  })
  return { db: counted, queries }
}

describe('回収の間隔（1 時間ごと）', () => {
  it('cron の式は、毎時 1 回（間隔 60 分）で、毎日・毎週の作成（0 分）と重ならない 30 分に動く', () => {
    expect(RECOVERY_INTERVAL_MINUTES).toBe(60)
    expect(RECOVERY_CRON).toBe('30 * * * *')
  })

  it('取り残したものは、run は 1 時間 30 分・Google の検索は 4 時間・サイト診断は 3 時間までに閉じる', () => {
    expect(MAX_MINUTES_UNTIL_RECOVERED).toEqual({
      run: DEFAULT_STALE_AFTER_MINUTES + RECOVERY_INTERVAL_MINUTES,
      serp: DEFAULT_SERP_STALE_AFTER_MINUTES + RECOVERY_INTERVAL_MINUTES,
      siteAudit: DEFAULT_SITE_AUDIT_STALE_AFTER_MINUTES + RECOVERY_INTERVAL_MINUTES,
    })
    expect(MAX_MINUTES_UNTIL_RECOVERED.run).toBeLessThanOrEqual(90)
    expect(MAX_MINUTES_UNTIL_RECOVERED.serp).toBeLessThanOrEqual(240)
    expect(MAX_MINUTES_UNTIL_RECOVERED.siteAudit).toBeLessThanOrEqual(180)
  })

  it('間隔を広げても、Google の検索は「ジョブの期限 < 回収の期限」のまま（動いているジョブの行を閉じない）', () => {
    expect(SERP_JOB_DEADLINE_MINUTES).toBeLessThan(DEFAULT_SERP_STALE_AFTER_MINUTES)
  })
})

describe('回収するものがないとき', () => {
  /** 回収の対象になりうる状態（queued の run・pending の行・queued の診断）を 1 つずつ作る */
  async function seedInFlight() {
    const { brand, prompts } = await seedBrand({ keywords: [`回収なし ${crypto.randomUUID()}`] })
    const created = await createManualRun(db, brand.id)
    const keyword = prompts.find((p) => p.kind === 'keyword')!
    await claimSerpTasks(db, '2031-01-01', [{ promptId: keyword.id, mode: 'fake' }])
    const audit = await createManualSiteAudit(db, {
      brandId: brand.id,
      domain: brand.domain!,
      mode: 'fake',
      date: '2031-01-01',
    })
    const snapshot = async () => ({
      run: await db.select().from(run).where(eq(run.id, created.id)),
      serp: await db.select().from(serpResult).where(eq(serpResult.promptId, keyword.id)),
      audit: await db.select().from(siteAudit).where(eq(siteAudit.id, audit.id)),
    })
    return { snapshot }
  }

  // now を十分に昔にすると、どの行も「止まった」とみなされない
  const longAgo = new Date('2000-01-01T00:00:00Z')

  it('run の回収は、DB に 1 回問い合わせるだけで終わり、何も書き換えない', async () => {
    const { snapshot } = await seedInFlight()
    const before = await snapshot()
    const counting = countingDb()

    const recovered = await recoverStaleRuns(counting.db, { now: longAgo })

    expect(recovered).toEqual([])
    expect(counting.queries).toHaveLength(1)
    expect(await snapshot()).toEqual(before)
  })

  it('Google の検索の回収は、DB に 1 回問い合わせるだけで終わり、何も書き換えない', async () => {
    const { snapshot } = await seedInFlight()
    const before = await snapshot()
    const counting = countingDb()

    const recovered = await recoverStaleSerpResults(counting.db, { now: longAgo })

    expect(recovered).toBe(0)
    expect(counting.queries).toHaveLength(1)
    expect(await snapshot()).toEqual(before)
  })

  it('サイト診断の回収は、DB に 1 回問い合わせるだけで終わり、何も書き換えない', async () => {
    const { snapshot } = await seedInFlight()
    const before = await snapshot()
    const counting = countingDb()

    const recovered = await recoverStaleSiteAudits(counting.db, { now: longAgo })

    expect(recovered).toBe(0)
    expect(counting.queries).toHaveLength(1)
    expect(await snapshot()).toEqual(before)
  })
})
