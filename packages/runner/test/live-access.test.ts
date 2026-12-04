import { organization, organizationSetting, response, run, serpResult, siteAudit } from '@llmo/db'
import { createLlmPolicyWith, type Providers } from '@llmo/llm'
import { createFakeSerpProvider, createSerpPolicyWith, type SerpProvider } from '@llmo/serp'
import { createSitePolicyWith, type FetchedResource, type SiteFetcher } from '@llmo/site'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import {
  auditPagesSlice,
  claimSerpTasks,
  collectSerpResults,
  createManualSiteAudit,
  executeRunSlice,
  loadLiveGrants,
  postSerpTasks,
  prepareOrFail,
} from '../src'
import { countingProviders, db, extractor, seedBrand } from './fixtures'

const LIVE_ENV = { LLM_MODE: 'live', SERP_MODE: 'live', SITE_MODE: 'live' }
const UNLIMITED = { budgetMs: Number.POSITIVE_INFINITY }

/** 管理者の画面で切り替えたのと同じように、組織の設定を書く */
async function setLive(
  organizationId: string,
  values: Partial<{ llmLive: boolean; serpLive: boolean; siteLive: boolean }>,
) {
  await db
    .insert(organizationSetting)
    .values({ organizationId, ...values })
    .onConflictDoUpdate({ target: organizationSetting.organizationId, set: values })
}

describe('loadLiveGrants（管理者の画面の許可を読む）', () => {
  it('種類ごとに、本物にしてある組織だけが入る。組織を渡すと、その組織だけを読む', async () => {
    const a = await seedBrand()
    const b = await seedBrand()
    await setLive(a.brand.organizationId, { llmLive: true, serpLive: false, siteLive: true })
    await setLive(b.brand.organizationId, { serpLive: true })

    const all = await loadLiveGrants(db)
    expect(all.llm.allowed.has(a.brand.organizationId)).toBe(true)
    expect(all.serp.allowed.has(a.brand.organizationId)).toBe(false)
    expect(all.site.allowed.has(a.brand.organizationId)).toBe(true)
    expect(all.serp.allowed.has(b.brand.organizationId)).toBe(true)

    const onlyB = await loadLiveGrants(db, b.brand.organizationId)
    expect(onlyB.llm.allowed.has(a.brand.organizationId)).toBe(false)
    expect(onlyB.serp.allowed.has(b.brand.organizationId)).toBe(true)
  })

  it('デモ組織は、DB で本物にしてあっても、LIVE_ORGANIZATION_IDS が * でも、3 種類とも本物にしない', async () => {
    const demo = await seedBrand()
    const organizationId = demo.brand.organizationId
    await db
      .update(organization)
      .set({ metadata: JSON.stringify({ demo: true }) })
      .where(eq(organization.id, organizationId))
    await setLive(organizationId, { llmLive: true, serpLive: true, siteLive: true })
    const env = { ...LIVE_ENV, LIVE_ORGANIZATION_IDS: '*' }

    for (const grants of [await loadLiveGrants(db), await loadLiveGrants(db, organizationId)]) {
      expect(
        createLlmPolicyWith(env, () => ({ providers: {}, extractor }), grants.llm).modeFor(
          organizationId,
        ),
      ).toBe('fake')
      expect(
        createSerpPolicyWith(env, () => createFakeSerpProvider(), grants.serp).modeFor(
          organizationId,
        ),
      ).toBe('fake')
      expect(
        createSitePolicyWith(
          env,
          () => {
            throw new Error('作らない')
          },
          grants.site,
        ).modeFor(organizationId),
      ).toBe('fake')
    }
  })
})

/** そのテーブルを読もうとすると失敗する DB（ほかのテーブルはふつうに読める） */
function failingOn(table: unknown): typeof db {
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'select') return Reflect.get(target, property, receiver)
      return (...args: Parameters<typeof db.select>) => {
        const builder = target.select(...args)
        return new Proxy(builder, {
          get(b, p, r) {
            if (p !== 'from') return Reflect.get(b, p, r)
            return (from: unknown) => {
              if (from === table) throw new Error('DB に接続できません')
              return (b.from as (t: unknown) => unknown).call(b, from)
            }
          },
        })
      }
    },
  })
}

describe('DB を読めなかったときも、デモ組織は本物にしない', () => {
  const env = { ...LIVE_ENV, LIVE_ORGANIZATION_IDS: '*' }
  const modesOf = (grants: Awaited<ReturnType<typeof loadLiveGrants>>, organizationId: string) => [
    createLlmPolicyWith(env, () => ({ providers: {}, extractor }), grants.llm).modeFor(
      organizationId,
    ),
    createSerpPolicyWith(env, () => createFakeSerpProvider(), grants.serp).modeFor(organizationId),
    createSitePolicyWith(
      env,
      () => {
        throw new Error('作らない')
      },
      grants.site,
    ).modeFor(organizationId),
  ]

  async function seedDemoAndNormal() {
    const demo = await seedBrand()
    const normal = await seedBrand()
    await db
      .update(organization)
      .set({ metadata: JSON.stringify({ demo: true }) })
      .where(eq(organization.id, demo.brand.organizationId))
    return { demo: demo.brand.organizationId, normal: normal.brand.organizationId }
  }

  it('管理者の画面の設定が読めなくても、デモかどうかが読めれば、環境変数での判定にもデモの除外を引き継ぐ', async () => {
    const { demo, normal } = await seedDemoAndNormal()
    const grants = await loadLiveGrants(failingOn(organizationSetting))
    expect(modesOf(grants, demo)).toEqual(['fake', 'fake', 'fake'])
    expect(modesOf(grants, normal)).toEqual(['live', 'live', 'live'])
  })

  it('デモかどうかを確かめられなければ、3 種類とも本物で動かさない', async () => {
    const { normal } = await seedDemoAndNormal()
    await setLive(normal, { llmLive: true, serpLive: true, siteLive: true })
    const grants = await loadLiveGrants(failingOn(organization), normal)
    expect(modesOf(grants, normal)).toEqual(['fake', 'fake', 'fake'])
  })
})

describe('許可を外すと、次のステップからは本物を呼ばない', () => {
  it('AI：run の途中で許可を外すと、次の slice からはフェイクで聞く', async () => {
    const { brand } = await seedBrand({ prompts: ['質問1'], samplesPerPrompt: 2 })
    const organizationId = brand.organizationId
    await setLive(organizationId, { llmLive: true })
    const live = countingProviders()
    const fake = countingProviders()
    // ステップの最初に DB の許可を読んでポリシーを作る（apps/web の inngest/functions.ts と同じ）
    const llmForThisStep = async () => {
      const grants = await loadLiveGrants(db)
      return createLlmPolicyWith(
        LIVE_ENV,
        (mode): { providers: Providers; extractor: typeof extractor } => ({
          providers: mode === 'live' ? live.providers : fake.providers,
          extractor,
        }),
        grants.llm,
      ).llmFor
    }
    const [created] = await db
      .insert(run)
      .values({ brandId: brand.id, trigger: 'manual' })
      .returning()
    const runId = created!.id

    // 1 つ目の slice：許可があるので本物で聞く（予算 0 でも 1 件は進む）
    await executeRunSlice({ db, llmFor: await llmForThisStep(), concurrency: 1 }, runId, {
      budgetMs: 0,
    })
    const liveCallsInFirstSlice = live.calls.openai + live.calls.gemini
    expect(liveCallsInFirstSlice).toBeGreaterThan(0)

    // 管理者が許可を外す
    await setLive(organizationId, { llmLive: false })
    const result = await executeRunSlice({ db, llmFor: await llmForThisStep() }, runId, UNLIMITED)

    expect(result.done).toBe(true)
    expect(live.calls.openai + live.calls.gemini).toBe(liveCallsInFirstSlice)
    expect(fake.calls.openai + fake.calls.gemini).toBeGreaterThan(0)
    const saved = await db.select().from(response).where(eq(response.runId, runId))
    expect(saved).toHaveLength(4)
  })

  it('DataForSEO：行を作ったあとに許可を外すと、次のステップでは検索を頼まない', async () => {
    const { brand, prompts } = await seedBrand({ prompts: [], keywords: ['会計ソフト 許可'] })
    await setLive(brand.organizationId, { serpLive: true })
    const date = '2031-09-01'
    const promptIds = prompts.map((p) => p.id)
    const posted: string[] = []
    const liveProvider: SerpProvider = {
      ...createFakeSerpProvider(),
      mode: 'live',
      async postTask(input) {
        posted.push(input.keyword)
        return { taskId: `live-${input.keyword}`, costUsd: 0.0012 }
      },
    }
    const serpForThisStep = async () =>
      createSerpPolicyWith(
        LIVE_ENV,
        (mode) => (mode === 'live' ? liveProvider : createFakeSerpProvider()),
        (await loadLiveGrants(db)).serp,
      )

    // 行を作るステップ：許可があるので本物の行になる
    const claimPolicy = await serpForThisStep()
    await claimSerpTasks(
      db,
      date,
      promptIds.map((promptId) => ({ promptId, mode: claimPolicy.modeFor(brand.organizationId) })),
    )
    await setLive(brand.organizationId, { serpLive: false })

    // 頼むステップ：ステップの最初に読んだ許可では本物を使えない
    const deps = { db, serp: await serpForThisStep(), extractorFor: () => extractor }
    await postSerpTasks(deps, date, { ...UNLIMITED, promptIds })

    expect(posted).toEqual([])
    const [row] = await db.select().from(serpResult).where(eq(serpResult.promptId, promptIds[0]!))
    expect(row).toMatchObject({ mode: 'live', status: 'failed' })
    expect(row?.error).toContain('許可がなくなった')
  })

  it('DataForSEO：頼んだあとに許可を外すと、次のステップでは結果を取りに行かない', async () => {
    const { brand, prompts } = await seedBrand({ prompts: [], keywords: ['会計ソフト 取得'] })
    await setLive(brand.organizationId, { serpLive: true })
    const date = '2031-09-02'
    const promptIds = prompts.map((p) => p.id)
    const fetched: string[] = []
    const liveProvider: SerpProvider = {
      mode: 'live',
      postTask: async (input) => ({ taskId: `live-${input.keyword}`, costUsd: 0.0012 }),
      async fetchTask(input) {
        fetched.push(input.taskId)
        return { status: 'pending' }
      },
    }
    const serpForThisStep = async () =>
      createSerpPolicyWith(
        LIVE_ENV,
        (mode) => (mode === 'live' ? liveProvider : createFakeSerpProvider()),
        (await loadLiveGrants(db)).serp,
      )
    await claimSerpTasks(
      db,
      date,
      promptIds.map((promptId) => ({ promptId, mode: 'live' as const })),
    )
    await postSerpTasks(
      { db, serp: await serpForThisStep(), extractorFor: () => extractor },
      date,
      {
        ...UNLIMITED,
        promptIds,
      },
    )
    await setLive(brand.organizationId, { serpLive: false })

    await collectSerpResults(
      { db, serp: await serpForThisStep(), extractorFor: () => extractor },
      date,
      { ...UNLIMITED, promptIds },
    )

    expect(fetched).toEqual([])
    const [row] = await db.select().from(serpResult).where(eq(serpResult.promptId, promptIds[0]!))
    expect(row).toMatchObject({ status: 'failed' })
    expect(row?.error).toContain('許可がなくなった')
  })

  it('サイト診断：ページの一覧を作ったあとに許可を外すと、次のステップではページを読まない', async () => {
    const { brand } = await seedBrand()
    await setLive(brand.organizationId, { siteLive: true })
    const origin = 'https://maru.example.com'
    const fetched: string[] = []
    const pages: Record<string, Partial<FetchedResource>> = {
      [`${origin}/robots.txt`]: { body: '' },
      [`${origin}/sitemap.xml`]: {
        body: `<urlset><url><loc>${origin}/a</loc></url><url><loc>${origin}/b</loc></url></urlset>`,
      },
      [`${origin}/`]: { body: '<title>トップ</title>' },
      [`${origin}/a`]: { body: '<p>a</p>' },
      [`${origin}/b`]: { body: '<p>b</p>' },
    }
    const liveFetcher: SiteFetcher = {
      mode: 'live',
      async fetch(url, options) {
        await options?.beforeRequest?.(new URL(url))
        fetched.push(url)
        return {
          url,
          status: 200,
          contentType: url.endsWith('.xml') ? 'application/xml' : 'text/html',
          xRobotsTag: null,
          body: '',
          ...pages[url],
        }
      },
    }
    const siteDepsForThisStep = async () => {
      const policy = createSitePolicyWith(
        LIVE_ENV,
        () => liveFetcher,
        (await loadLiveGrants(db)).site,
      )
      return { db, fetcherFor: policy.fetcherFor, modeFor: policy.modeFor, sleep: async () => {} }
    }
    const audit = await createManualSiteAudit(db, {
      brandId: brand.id,
      domain: 'maru.example.com',
      mode: 'live',
      date: '2031-09-03',
    })

    // 1 段目（ページの一覧を作る）：許可がある
    await prepareOrFail(await siteDepsForThisStep(), audit.id)
    const fetchedBeforeRevoke = fetched.length
    await setLive(brand.organizationId, { siteLive: false })

    // 2 段目（ページを読む）：ステップの最初に読んだ許可では本物を読めない
    const result = await auditPagesSlice(await siteDepsForThisStep(), audit.id, UNLIMITED)

    expect(result.remaining).toBe(0)
    expect(fetched).toHaveLength(fetchedBeforeRevoke)
    const [row] = await db.select().from(siteAudit).where(eq(siteAudit.id, audit.id))
    expect(row).toMatchObject({ status: 'failed' })
    expect(row?.error).toContain('許可がなくなった')
  })
})
