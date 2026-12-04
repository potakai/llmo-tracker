import { brand, organization, organizationSetting, prompt, response, run } from '@llmo/db'
import { describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { getBudgetNotice, listFailedMeasurementDays } from '@/server/queries/measurement-notices'

async function seed() {
  const [org] = await db
    .insert(organization)
    .values({ name: 'Notice', slug: `notice-${crypto.randomUUID()}`, createdAt: new Date() })
    .returning()
  const [b] = await db.insert(brand).values({ organizationId: org!.id, name: '◯◯会計' }).returning()
  const [p] = await db.insert(prompt).values({ brandId: b!.id, text: '質問' }).returning()
  return { organizationId: org!.id, brandId: b!.id, promptId: p!.id }
}

/** その日の自動計測の run に、AI ごとの成功・失敗の回答を入れる */
async function addRun(
  ids: { brandId: string; promptId: string },
  date: string,
  answers: { provider: 'openai' | 'gemini'; ok: boolean }[],
) {
  const [r] = await db
    .insert(run)
    .values({ brandId: ids.brandId, trigger: 'scheduled', scheduledFor: date, status: 'partial' })
    .returning()
  await db.insert(response).values(
    answers.map((a, i) => ({
      runId: r!.id,
      promptId: ids.promptId,
      provider: a.provider,
      model: 'gpt-5.4-mini',
      sampleIndex: i,
      status: a.ok ? ('succeeded' as const) : ('failed' as const),
      answerText: a.ok ? '回答' : null,
      error: a.ok ? null : 'HTTP 429 insufficient_quota: quota',
    })),
  )
}

describe('listFailedMeasurementDays（回答が全部失敗した日）', () => {
  it('その日・その AI の回答が全部失敗した日だけを、新しい順に返す', async () => {
    const ids = await seed()
    await addRun(ids, '2026-11-28', [
      { provider: 'openai', ok: false },
      { provider: 'openai', ok: false },
      { provider: 'gemini', ok: true },
    ])
    await addRun(ids, '2026-11-29', [
      { provider: 'openai', ok: false },
      { provider: 'openai', ok: true },
    ])
    await addRun(ids, '2026-11-30', [{ provider: 'gemini', ok: false }])
    // 期間より前
    await addRun(ids, '2026-10-01', [{ provider: 'openai', ok: false }])

    const days = await listFailedMeasurementDays(ids.organizationId, ids.brandId, 30, '2026-12-01')

    expect(days).toEqual([
      { date: '2026-11-30', provider: 'gemini' },
      { date: '2026-11-28', provider: 'openai' },
    ])
  })

  it('ほかの組織のブランドの計測は返さない', async () => {
    const ids = await seed()
    const other = await seed()
    await addRun(ids, '2026-11-28', [{ provider: 'openai', ok: false }])
    expect(
      await listFailedMeasurementDays(other.organizationId, ids.brandId, 30, '2026-12-01'),
    ).toEqual([])
  })
})

describe('getBudgetNotice（月の費用の上限の案内）', () => {
  it('上限がなければ出さない。上限に達していれば出し、上限のために止めた run があっても出す', async () => {
    const ids = await seed()
    expect(await getBudgetNotice(ids.organizationId)).toBeNull()

    await db
      .insert(organizationSetting)
      .values({ organizationId: ids.organizationId, monthlyBudgetUsd: 10 })
    expect(await getBudgetNotice(ids.organizationId)).toBeNull()

    await db.insert(run).values({
      brandId: ids.brandId,
      trigger: 'scheduled',
      scheduledFor: '2026-12-02',
      status: 'cancelled',
      cancelReason: 'budget_exceeded',
      finishedAt: new Date(),
    })
    expect(await getBudgetNotice(ids.organizationId)).toEqual({ budgetUsd: 10, spentUsd: 0 })
  })

  it('上限のために止めた run は、止まった日時（finishedAt）が日本時間の今月に入っているかで判定する', async () => {
    const ids = await seed()
    await db
      .insert(organizationSetting)
      .values({ organizationId: ids.organizationId, monthlyBudgetUsd: 10 })
    // 日本時間の 2026 年 12 月 15 日
    const now = new Date('2026-12-15T03:00:00Z')
    const stopped = (createdAt: Date, finishedAt: Date) =>
      db.insert(run).values({
        brandId: ids.brandId,
        trigger: 'manual',
        status: 'cancelled',
        cancelReason: 'budget_exceeded',
        createdAt,
        finishedAt,
      })

    // 先月（日本時間の 11 月 30 日）に止まった run は、今月の案内に出さない
    await stopped(new Date('2026-11-29T00:00:00Z'), new Date('2026-11-30T14:59:00Z'))
    expect(await getBudgetNotice(ids.organizationId, now)).toBeNull()

    // 先月に作って、今月（日本時間の 12 月 1 日 0 時 1 分）に止まった run は出す
    await stopped(new Date('2026-11-30T14:00:00Z'), new Date('2026-11-30T15:01:00Z'))
    expect(await getBudgetNotice(ids.organizationId, now)).toEqual({ budgetUsd: 10, spentUsd: 0 })
  })
})
