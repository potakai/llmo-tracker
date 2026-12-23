import { createRuleBasedExtractor } from '@llmo/llm'
import { claimSerpTasks, collectSerpResults, postSerpTasks } from '@llmo/runner'
import type { FetchedTask, ParsedSerp, SerpMode, SerpProvider } from '@llmo/serp'
import { db } from '@/lib/db'
import { todayInTokyo } from '@/lib/stats'
import { TestClient } from './helpers'

/** 御社（maru.example.com）が 2 位、競合A（a.example）が 5 位で、AI による概要に御社だけが出る結果 */
export const SERP: ParsedSerp = {
  organic: [
    {
      rank: 1,
      rankAbsolute: 2,
      domain: 'hikaku.example',
      url: 'https://hikaku.example/',
      title: null,
    },
    {
      rank: 2,
      rankAbsolute: 3,
      domain: 'www.maru.example.com',
      url: 'https://www.maru.example.com/',
      title: null,
    },
    { rank: 5, rankAbsolute: 6, domain: 'a.example', url: 'https://a.example/', title: null },
  ],
  aiOverview: {
    asynchronous: true,
    text: '会計ソフトなら◯◯会計が人気です。',
    references: [{ url: 'https://www.maru.example.com/guide', title: null }],
  },
}

function fixedProvider(mode: SerpMode, serp: ParsedSerp, raw: unknown = {}): SerpProvider {
  return {
    mode,
    postTask: async () => ({ taskId: `${mode}-${crypto.randomUUID()}`, costUsd: 0.0012 }),
    fetchTask: async (): Promise<FetchedTask> => ({ status: 'ready', serp, raw }),
  }
}

/** 検索の結果を 1 日分保存する（ジョブと同じ関数で、指定したモードの結果として）。raw は保存する生の結果 */
export async function saveSerp(
  promptId: string,
  mode: SerpMode,
  date: string,
  serp: ParsedSerp = SERP,
  raw: unknown = {},
) {
  await claimSerpTasks(db, date, [{ promptId, mode }])
  const deps = {
    db,
    // その組織は、保存したモードをそのまま使ってよい（本物の許可がある）
    serp: { modeFor: () => mode, providerFor: (m: SerpMode) => fixedProvider(m, serp, raw) },
    extractorFor: () => createRuleBasedExtractor(),
  }
  const unlimited = { budgetMs: Number.POSITIVE_INFINITY, promptIds: [promptId] }
  await postSerpTasks(deps, date, unlimited)
  await collectSerpResults(deps, date, unlimited)
}

/** キーワードの質問を持つブランドを登録して 1 回計測し、その日（既定は今日）の Google の結果を保存する */
export async function setupBrandWithSerp(
  name: string,
  mode: SerpMode = 'fake',
  date: string = todayInTokyo(),
) {
  const client = new TestClient()
  await client.signUp(name)
  const org = await client.createOrganization(`${name} Inc`)
  const { json } = await client.post('/api/brands', {
    name: '◯◯会計',
    domain: 'maru.example.com',
    competitors: [{ name: '競合A', domain: 'a.example' }, { name: '競合B' }],
    prompts: [
      'おすすめの会計ソフトは？',
      { text: '会計ソフト おすすめ', kind: 'keyword' },
      { text: 'クラウド会計 安い', kind: 'keyword' },
    ],
    samplesPerPrompt: 1,
  })
  const brand = json.brand as {
    id: string
    prompts: { id: string; text: string; kind: string }[]
    competitors: { id: string; name: string }[]
  }
  await client.post(`/api/brands/${brand.id}/runs`, {})
  const keyword = brand.prompts.find((p) => p.text === '会計ソフト おすすめ')!
  await saveSerp(keyword.id, mode, date)
  return { client, organizationId: org.json.id as string, brand, keywordId: keyword.id }
}
