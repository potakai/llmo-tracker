/**
 * デモ用のデータを作る：デモユーザー、組織、ブランド、30 日分の自動計測、30 日分の Google の検索結果、サイト診断。
 *   pnpm db:seed
 * 何度実行しても、デモ組織のブランドを作り直すだけ（他のデータには触らない）。
 * 会社名とドメインはすべて架空（.example）。
 */
import { brand, competitor, member, organization, prompt, run, siteAudit, user } from '@llmo/db'
import {
  type AnswerProvider,
  createRuleBasedExtractor,
  DEMO_MODEL_PREFIX,
  type Extractor,
  type ProviderId,
} from '@llmo/llm'
import {
  claimSerpTasks,
  collectSerpResults,
  createScheduledRun,
  executeRun,
  executeSiteAudit,
  postSerpTasks,
} from '@llmo/runner'
import { createFakeSerpProvider, FAKE_TASK_PREFIX, type SerpProvider } from '@llmo/serp'
import { createFakeSiteFetcher } from '@llmo/site'
import { eq } from 'drizzle-orm'
import { auth } from '@/lib/auth'
import { db } from '@/lib/db'
import { DEMO_ACCOUNT } from '@/lib/demo'
import { addDays, todayInTokyo } from '@/lib/stats'
import { DEMO_METADATA } from '@/server/demo'

const DAYS = 30
const BRAND = 'サンプル会計'
const COMPETITORS = [
  { name: 'ミライ会計', domain: 'mirai-kaikei.example' },
  { name: 'ラクラク帳簿', domain: 'rakuraku-choubo.example' },
]
const OTHERS = ['クラウドブックス', 'ベーシック帳簿']
const PROMPTS = [
  '中小企業向けのおすすめ会計ソフトは？',
  '個人事業主が使いやすいクラウド会計は？',
  'インボイス制度に対応した安い会計ソフトを教えて',
  '経理の経験がなくても使える会計ソフトは？',
]
/** キーワード（検索のように単語を並べた聞き方）の質問。質問文より自社が出にくい想定 */
const KEYWORD_PROMPTS = ['会計ソフト おすすめ 中小企業', 'クラウド会計 安い']
const KEYWORD_FACTOR = 0.6
const DOMAINS = [
  { url: 'https://hikaku-navi.example/kaikei', title: '会計ソフト比較ナビ' },
  { url: 'https://mirai-kaikei.example/', title: 'ミライ会計 公式' },
  { url: 'https://keiri-note.example/blog/cloud', title: '経理ノート' },
  { url: 'https://rakuraku-choubo.example/price', title: 'ラクラク帳簿 料金' },
]
const OWN = { url: 'https://sample-kaikei.example/features', title: 'サンプル会計 機能一覧' }
/**
 * 改善のヒントの「載るべきサイト」用：自社が出ない回答でだけ引用されるランキングサイト。
 * 競合ばかりが載っている想定
 */
const RANKING = { url: 'https://kaikei-ranking.example/2026', title: '会計ソフトランキング' }
const RANKING_RATE = 0.6
/** 「自社サイトが参考にされていない」用：自社が出た回答でも、自社サイトはまれにしか引用されない */
const OWN_CITE_BASE = 0.04
const OWN_CITE_GROWTH = 0.08
/** 「AI が書いている気になる点」用：自社が出た回答のうち、気になる書き方をする割合 */
const NEGATIVE_RATE = 0.25
/**
 * 自社についての気になる書き方。2 つ目は否定的な言い回しの手がかり（hint-quotes.ts）を含まないので、
 * 画面では箇所を特定できず「回答全体を確かめてください」と案内される
 */
const NEGATIVE_REMARKS = [
  'サポートの返信が遅いという声もあります',
  '人によって評価が分かれるようです',
]
/** 気になる書き方のうち、2 つ目（手がかりのない書き方）を使う割合 */
const VAGUE_NEGATIVE_RATE = 0.3

// --- 決まった乱数（同じ入力なら同じ結果） ---------------------------------
function rng(seed: string) {
  let h = 1779033703 ^ seed.length
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353)
    h = (h << 13) | (h >>> 19)
  }
  let a = h >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * デモ用の AI。日が進むほど自社が出やすくなる（18 日目あたりで施策が効いた想定）。
 * ChatGPT のほうが先に反応し、Gemini は遅れて少しだけ上がる。
 */
function demoProvider(id: ProviderId, state: { day: number }): AnswerProvider {
  let calls = 0
  return {
    id,
    model: `${DEMO_MODEL_PREFIX}${id}`,
    async ask({ prompt: question }) {
      calls += 1
      const random = rng(`${id}:${question}:${state.day}:${calls}`)
      const t = state.day / (DAYS - 1)
      const boost = state.day >= 18 ? 0.15 : 0
      const pBase = id === 'openai' ? 0.22 + 0.2 * t + boost : 0.12 + 0.12 * t + boost / 2
      const pBrand = KEYWORD_PROMPTS.includes(question) ? pBase * KEYWORD_FACTOR : pBase

      const candidates: { name: string; weight: number }[] = [
        { name: COMPETITORS[0]!.name, weight: random() < 0.8 ? 3 + random() : 0 },
        { name: COMPETITORS[1]!.name, weight: random() < 0.55 ? 2 + random() : 0 },
        { name: BRAND, weight: random() < pBrand ? 1.5 + random() * (1 + t * 2) : 0 },
        { name: OTHERS[0]!, weight: random() < 0.3 ? 1 + random() : 0 },
        { name: OTHERS[1]!, weight: random() < 0.15 ? random() : 0 },
      ]
      const picked = candidates.filter((c) => c.weight > 0).sort((a, b) => b.weight - a.weight)
      const list = picked.length > 0 ? picked : [candidates[0]!]
      const hasBrand = list.some((c) => c.name === BRAND)
      const isNegative = hasBrand && random() < NEGATIVE_RATE
      const remark = (name: string, i: number) =>
        name === BRAND && isNegative
          ? NEGATIVE_REMARKS[random() < VAGUE_NEGATIVE_RATE ? 1 : 0]!
          : `${['機能が充実', '価格が手ごろ', '画面がわかりやすい', 'サポートが丁寧'][i % 4]}と評判です`

      const text = [
        `「${question}」というご質問ですね。よく名前が挙がるものを紹介します。`,
        '',
        ...list.map((c, i) => `${i + 1}. ${c.name}：${remark(c.name, i)}。`),
        '',
        '無料体験で実際の画面を比べてみるのがおすすめです。',
      ].join('\n')

      const sources = [...DOMAINS].filter(() => random() < 0.5)
      if (!hasBrand && random() < RANKING_RATE) sources.push(RANKING)
      if (hasBrand && random() < OWN_CITE_BASE + t * OWN_CITE_GROWTH) sources.push(OWN)

      return {
        provider: id,
        model: `${DEMO_MODEL_PREFIX}${id}`,
        text,
        sources,
        inputTokens: 40,
        outputTokens: text.length,
        searchCount: 1,
        latencyMs: Math.round(2000 + random() * 6000),
      }
    },
  }
}

/**
 * デモ用の抽出器。名前はルールベースで探し、言い回し（感情）は、
 * 自社について気になる書き方（NEGATIVE_REMARKS）をしていれば否定的、そうでなければ好意的とする
 * （ルールベースの抽出器は言い回しを判定しないため）
 */
function demoExtractor(): Extractor {
  const rules = createRuleBasedExtractor()
  return {
    async extract(input) {
      const result = await rules.extract(input)
      if (!result.brandMentioned) return result
      const isNegative = NEGATIVE_REMARKS.some((remark) =>
        input.answerText.includes(`${BRAND}：${remark}`),
      )
      return { ...result, sentiment: isNegative ? 'negative' : 'positive' }
    },
  }
}

async function main() {
  // 1. デモユーザー（なければ作る）
  let [demoUser] = await db.select().from(user).where(eq(user.email, DEMO_ACCOUNT.email))
  if (!demoUser) {
    await auth.api.signUpEmail({
      body: { name: DEMO_ACCOUNT.name, email: DEMO_ACCOUNT.email, password: DEMO_ACCOUNT.password },
    })
    ;[demoUser] = await db.select().from(user).where(eq(user.email, DEMO_ACCOUNT.email))
  }
  if (!demoUser) throw new Error('デモユーザーを作れませんでした')

  // 2. 組織（なければ作る）
  let [membership] = await db.select().from(member).where(eq(member.userId, demoUser.id))
  if (!membership) {
    const [org] = await db
      .insert(organization)
      .values({
        name: 'デモ株式会社',
        slug: `demo-${crypto.randomUUID().slice(0, 8)}`,
        createdAt: new Date(),
      })
      .returning()
    ;[membership] = await db
      .insert(member)
      .values({
        organizationId: org!.id,
        userId: demoUser.id,
        role: 'owner',
        createdAt: new Date(),
      })
      .returning()
  }
  const organizationId = membership!.organizationId
  // デモ組織の目印（閲覧専用にするため）。既存の組織にも付け直す
  await db
    .update(organization)
    .set({ metadata: DEMO_METADATA })
    .where(eq(organization.id, organizationId))

  // 3. ブランドの中身を作り直す。ブランドの行は残して ID（＝ URL）を変えない
  //    （作り直すたびに URL が変わると、開いていたタブが 404 になるため）
  const existing = await db.select().from(brand).where(eq(brand.organizationId, organizationId))
  const [keep, ...extra] = existing
  for (const old of extra) await db.delete(brand).where(eq(brand.id, old.id))
  const values = {
    name: BRAND,
    aliases: [],
    domain: 'sample-kaikei.example',
    samplesPerPrompt: 5,
    providers: ['openai', 'gemini'] as ('openai' | 'gemini')[],
    scheduleEnabled: true,
  }
  let b: typeof brand.$inferSelect
  if (keep) {
    // run・回答・質問・競合は消してから入れ直す（回答などは cascade で消える）
    await db.delete(run).where(eq(run.brandId, keep.id))
    await db.delete(prompt).where(eq(prompt.brandId, keep.id))
    await db.delete(competitor).where(eq(competitor.brandId, keep.id))
    await db.delete(siteAudit).where(eq(siteAudit.brandId, keep.id))
    ;[b] = (await db.update(brand).set(values).where(eq(brand.id, keep.id)).returning()) as [
      typeof brand.$inferSelect,
    ]
  } else {
    ;[b] = (await db
      .insert(brand)
      .values({ organizationId, ...values })
      .returning()) as [typeof brand.$inferSelect]
  }
  await db.insert(competitor).values(COMPETITORS.map((c) => ({ brandId: b.id, ...c })))
  const prompts = await db
    .insert(prompt)
    .values([
      ...PROMPTS.map((text) => ({ brandId: b.id, text, kind: 'question' as const })),
      ...KEYWORD_PROMPTS.map((text) => ({ brandId: b.id, text, kind: 'keyword' as const })),
    ])
    .returning({ id: prompt.id, kind: prompt.kind })

  // 4. 30 日分の自動計測
  const state = { day: 0 }
  const providers = { openai: demoProvider('openai', state), gemini: demoProvider('gemini', state) }
  const extractor = demoExtractor()
  const today = todayInTokyo()
  for (let day = 0; day < DAYS; day++) {
    state.day = day
    const date = addDays(today, day - (DAYS - 1))
    const created = await createScheduledRun(db, b.id, date)
    if (!created) continue
    await executeRun({ db, providers, extractor, concurrency: 8 }, created.id)
    process.stdout.write(`\r計測中… ${day + 1}/${DAYS} 日`)
  }

  // 5. 30 日分の Google の検索結果（フェイクの DataForSEO。キーワードの質問だけ）。
  //    直近 30 日の割合・よく引用されるサイト・ほかの枠が出るように、毎日分を作る
  const keywordIds = prompts.filter((p) => p.kind === 'keyword').map((p) => p.id)
  for (let day = 0; day < DAYS; day++) {
    await seedSerpResults(keywordIds, addDays(today, day - (DAYS - 1)), DAYS - 1 - day)
    process.stdout.write(`\rGoogle の検索結果… ${day + 1}/${DAYS} 日`)
  }

  // 6. サイト診断（フェイクのサイト）。前回と今回の 2 回分で、前回からの変化も見せる
  await seedSiteAudits(b.id, values.domain, today)

  console.log(`\n完了。${DEMO_ACCOUNT.email} / ${DEMO_ACCOUNT.password} でログインできます`)
  process.exit(0)
}

/**
 * デモ用のフェイクの DataForSEO。結果は「何日前か」と検索語で決める（作り直すたびに今日の結果が変わらない。
 * E2E で、今日の結果に「他の人はこちらも質問」などが出ることを確かめられるようにする）
 */
function demoSerpProvider(daysAgo: number): SerpProvider {
  const fake = createFakeSerpProvider()
  return {
    ...fake,
    postTask: async ({ keyword }) => ({
      taskId: `${FAKE_TASK_PREFIX}demo-${daysAgo}-${keyword}`,
      costUsd: 0,
    }),
  }
}

/** キーワードの質問の、その日の Google の検索結果を作る（毎朝のジョブと同じ関数で、フェイクの DataForSEO を使う） */
async function seedSerpResults(promptIds: string[], date: string, daysAgo: number) {
  await claimSerpTasks(
    db,
    date,
    promptIds.map((promptId) => ({ promptId, mode: 'fake' as const })),
  )
  const fake = demoSerpProvider(daysAgo)
  const deps = {
    db,
    serp: {
      // デモ組織は本物を使わない
      modeFor: () => 'fake' as const,
      providerFor: (mode: 'live' | 'fake') => {
        if (mode !== 'fake') throw new Error('デモでは本物の DataForSEO を使いません')
        return fake
      },
    },
    extractorFor: () => createRuleBasedExtractor(),
  }
  // デモのキーワードだけを扱う（同じ日のほかの組織の行には触らない）
  const options = { budgetMs: Number.POSITIVE_INFINITY, promptIds }
  await postSerpTasks(deps, date, options)
  await collectSerpResults(deps, date, options)
}

/**
 * サイト診断を 2 回分作る：7 日前（古い版のサイト。PerplexityBot を止めていた）と今日（今の版）。
 * 診断はジョブと同じ関数で、フェイクのサイトを読む（本物のサイトは読まない）
 */
async function seedSiteAudits(brandId: string, domain: string, today: string) {
  const audits: { date: string; revision: 0 | 1 }[] = [
    { date: addDays(today, -7), revision: 0 },
    { date: today, revision: 1 },
  ]
  for (const { date, revision } of audits) {
    const [created] = await db
      .insert(siteAudit)
      .values({
        brandId,
        trigger: 'scheduled',
        mode: 'fake',
        requestedOn: date,
        domain,
        createdAt: new Date(`${date}T05:00:00+09:00`),
      })
      .returning({ id: siteAudit.id })
    await executeSiteAudit(
      {
        db,
        // デモ組織は本物のサイトを読まない
        modeFor: () => 'fake',
        fetcherFor: (mode, target) => {
          if (mode !== 'fake') throw new Error('デモでは本物のサイトを読みません')
          return createFakeSiteFetcher({ ...target, revision })
        },
      },
      created!.id,
    )
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
