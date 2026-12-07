import { organization, organizationSetting, organizationSettingChange } from '@llmo/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { DEMO_METADATA } from '@/server/demo'
import { TestClient } from './helpers'

/** 管理者としてログインしたクライアント（ADMIN_USER_IDS に入れる）と、操作される組織 */
async function setup() {
  const admin = new TestClient()
  const signedUp = await admin.signUp('admin')
  process.env.ADMIN_USER_IDS = `other-id, ${signedUp.json.user.id}`

  const owner = new TestClient()
  await owner.signUp('owner')
  const org = await owner.createOrganization('Client Inc')
  return {
    admin,
    owner,
    organizationId: org.json.id as string,
    adminEmail: signedUp.json.user.email as string,
  }
}

const settingsPath = (organizationId: string) =>
  `/api/admin/organizations/${organizationId}/settings`

let savedAdminIds: string | undefined
beforeEach(() => {
  savedAdminIds = process.env.ADMIN_USER_IDS
})
afterEach(() => {
  process.env.ADMIN_USER_IDS = savedAdminIds
})

describe('管理者の API', () => {
  it('管理者でないユーザーとログインしていない人には、一覧も変更も 404（存在を漏らさない）', async () => {
    const { owner, organizationId } = await setup()
    const anonymous = new TestClient()

    for (const client of [owner, anonymous]) {
      expect((await client.get('/api/admin/organizations')).status).toBe(404)
      expect((await client.get('/api/admin/api-health')).status).toBe(404)
      const patched = await client.request('PATCH', settingsPath(organizationId), { llmLive: true })
      expect(patched.status).toBe(404)
    }
    const [row] = await db
      .select()
      .from(organizationSetting)
      .where(eq(organizationSetting.organizationId, organizationId))
    expect(row).toBeUndefined()
  })

  it('管理者は組織の一覧（メールアドレス・ブランドの数など）を見られる', async () => {
    const { admin, owner, organizationId } = await setup()
    await owner.post('/api/brands', { name: '◯◯会計', prompts: ['質問1', '質問2'] })

    const res = await admin.get('/api/admin/organizations')

    expect(res.status).toBe(200)
    const found = res.json.organizations.find((o: { id: string }) => o.id === organizationId)
    expect(found).toMatchObject({
      name: 'Client Inc',
      brandCount: 1,
      promptCount: 2,
      isDemo: false,
      setting: { llmLive: false, serpLive: false, siteLive: false, monthlyBudgetUsd: null },
      spend: { totalUsd: 0 },
      // テストは LLM_MODE を設定しないので、本物にしても今の判定はサンプル
      modes: { llm: 'fake', serp: 'fake', site: 'fake' },
    })
    expect(found.memberEmails[0]).toMatch(/^owner-/)
  })

  it('管理者が切り替えると保存され、変えた項目ごとに履歴（だれが・何を）が残る', async () => {
    const { admin, organizationId, adminEmail } = await setup()

    const res = await admin.request('PATCH', settingsPath(organizationId), {
      llmLive: true,
      serpLive: false,
      monthlyBudgetUsd: 50,
    })

    expect(res.status).toBe(200)
    expect(res.json.setting).toEqual({
      llmLive: true,
      serpLive: false,
      siteLive: false,
      monthlyBudgetUsd: 50,
    })
    const changes = await db
      .select()
      .from(organizationSettingChange)
      .where(eq(organizationSettingChange.organizationId, organizationId))
    // serpLive は変わっていないので残さない
    expect(changes.map((c) => [c.field, c.before, c.after]).sort()).toEqual([
      ['llmLive', false, true],
      ['monthlyBudgetUsd', null, 50],
    ])
    expect(changes.every((c) => c.actorEmail === adminEmail)).toBe(true)

    // 上限を外す（未設定に戻す）と、それも履歴に残り、一覧に出る
    await admin.request('PATCH', settingsPath(organizationId), { monthlyBudgetUsd: null })
    const list = await admin.get('/api/admin/organizations')
    expect(list.json.changes[0]).toMatchObject({
      organizationName: 'Client Inc',
      field: 'monthlyBudgetUsd',
      before: 50,
      after: null,
    })
  })

  it('デモ組織は本物にできない', async () => {
    const { admin, organizationId } = await setup()
    await db
      .update(organization)
      .set({ metadata: DEMO_METADATA })
      .where(eq(organization.id, organizationId))

    const res = await admin.request('PATCH', settingsPath(organizationId), { llmLive: true })

    expect(res.status).toBe(400)
    expect(res.json.error.code).toBe('DEMO_CANNOT_BE_LIVE')
  })

  it('おかしな入力は 400、ない組織は 404', async () => {
    const { admin, organizationId } = await setup()
    expect((await admin.request('PATCH', settingsPath(organizationId), {})).status).toBe(400)
    expect(
      (await admin.request('PATCH', settingsPath(organizationId), { monthlyBudgetUsd: -1 })).status,
    ).toBe(400)
    expect(
      (await admin.request('PATCH', settingsPath(organizationId), { monthlyBudgetUsd: 1.234 }))
        .status,
    ).toBe(400)
    const missing = await admin.request('PATCH', settingsPath(crypto.randomUUID()), {
      llmLive: true,
    })
    expect(missing.status).toBe(404)
  })

  it('外部 API の状態を、API ごとに返す', async () => {
    const { admin } = await setup()
    const res = await admin.get('/api/admin/api-health')
    expect(res.status).toBe(200)
    expect(res.json.apis.map((a: { api: string }) => a.api)).toEqual([
      'openai',
      'gemini',
      'dataforseo',
      'site',
    ])
  })
})
