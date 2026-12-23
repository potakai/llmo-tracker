import { brand, competitor, prompt } from '@llmo/db'
import { and, asc, desc, eq, isNull } from 'drizzle-orm'
import { Hono } from 'hono'
import { db } from '@/lib/db'
import { loadSerpPolicy } from '@/lib/live-policies'
import type { OrgEnv } from '../context'
import { errors } from '../errors'
import { getBrandHints } from '../queries/hints'
import { getBrandMetrics } from '../queries/metrics'
import { getSerpComparison } from '../queries/serp'
import { getSerpKeywordDetail } from '../queries/serp-keyword'
import {
  brandParams,
  createBrandInput,
  keywordDetailQuery,
  metricsQuery,
  promptParams,
} from '../schemas/brand'
import { validate } from '../validator'

/** 組織の中のブランドを1件取る。他の組織のものなら 404 */
export async function findBrandInOrg(organizationId: string, brandId: string) {
  const found = await db.query.brand.findFirst({
    where: and(eq(brand.id, brandId), eq(brand.organizationId, organizationId)),
    with: {
      competitors: { orderBy: asc(competitor.createdAt) },
      prompts: {
        where: isNull(prompt.archivedAt),
        orderBy: asc(prompt.createdAt),
      },
    },
  })
  if (!found) throw errors.notFound('ブランド')
  return found
}

export const brandRoutes = new Hono<OrgEnv>()
  // 組織のブランド一覧
  .get('/', async (c) => {
    const rows = await db
      .select()
      .from(brand)
      .where(eq(brand.organizationId, c.var.organizationId))
      .orderBy(desc(brand.createdAt))
    return c.json({ brands: rows })
  })

  // ブランドを登録（競合と質問も一緒に。全部入るか、全部入らないか）。初期設定と、2 社目以降の追加で使う
  .post('/', validate('json', createBrandInput), async (c) => {
    const input = c.req.valid('json')
    const organizationId = c.var.organizationId

    const brandId = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(brand)
        .values({
          organizationId,
          name: input.name,
          aliases: input.aliases,
          domain: input.domain ?? null,
          samplesPerPrompt: input.samplesPerPrompt,
          providers: input.providers,
        })
        .returning({ id: brand.id })
      if (!created) throw new Error('brand の作成に失敗しました')

      if (input.competitors.length > 0) {
        await tx.insert(competitor).values(
          input.competitors.map((comp) => ({
            brandId: created.id,
            name: comp.name,
            aliases: comp.aliases,
            domain: comp.domain ?? null,
          })),
        )
      }
      await tx
        .insert(prompt)
        .values(input.prompts.map(({ text, kind }) => ({ brandId: created.id, text, kind })))
      return created.id
    })

    return c.json({ brand: await findBrandInOrg(organizationId, brandId) }, 201)
  })

  // ブランドの詳細（競合と有効な質問つき）
  .get('/:brandId', validate('param', brandParams), async (c) => {
    const { brandId } = c.req.valid('param')
    return c.json({ brand: await findBrandInOrg(c.var.organizationId, brandId) })
  })

  // ダッシュボードの数字（言及率の推移・シェア・引用ドメイン・質問ごと）。期間・AI・種類・質問で絞り込める
  .get(
    '/:brandId/metrics',
    validate('param', brandParams),
    validate('query', metricsQuery),
    async (c) => {
      const { brandId } = c.req.valid('param')
      const { days, ai, kind, q } = c.req.valid('query')
      await findBrandInOrg(c.var.organizationId, brandId)
      return c.json({
        metrics: await getBrandMetrics(c.var.organizationId, brandId, c.var.llmMode, {
          days,
          provider: ai,
          kind,
          promptId: q,
        }),
      })
    },
  )

  // 改善のヒント：直近 14 日の回答から見つけた施策と、その根拠の回答
  .get('/:brandId/hints', validate('param', brandParams), async (c) => {
    const { brandId } = c.req.valid('param')
    const found = await findBrandInOrg(c.var.organizationId, brandId)
    return c.json(await getBrandHints(c.var.organizationId, found, c.var.llmMode))
  })

  // Google との比較：キーワードの質問ごとに、Google の検索順位・AI による概要・ChatGPT / Gemini の言及率
  .get('/:brandId/serp', validate('param', brandParams), async (c) => {
    const { brandId } = c.req.valid('param')
    const organizationId = c.var.organizationId
    await findBrandInOrg(organizationId, brandId)
    return c.json(
      await getSerpComparison(organizationId, brandId, {
        serpMode: (await loadSerpPolicy(organizationId)).modeFor(organizationId),
        llmMode: c.var.llmMode,
      }),
    )
  })

  // Google との比較のキーワード 1 つの詳細：順位と言及率の推移、AI による概要の割合、直近の上位 10 件
  .get(
    '/:brandId/serp/:promptId',
    validate('param', promptParams),
    validate('query', keywordDetailQuery),
    async (c) => {
      const { brandId, promptId } = c.req.valid('param')
      const { days } = c.req.valid('query')
      const organizationId = c.var.organizationId
      await findBrandInOrg(organizationId, brandId)
      const detail = await getSerpKeywordDetail(organizationId, brandId, promptId, {
        serpMode: (await loadSerpPolicy(organizationId)).modeFor(organizationId),
        llmMode: c.var.llmMode,
        days,
      })
      if (!detail) throw errors.notFound('キーワード')
      return c.json(detail)
    },
  )
