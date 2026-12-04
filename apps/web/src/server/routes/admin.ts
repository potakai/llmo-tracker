import { getApiHealth } from '@llmo/runner'
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import { db } from '@/lib/db'
import { isAdminUser } from '../admin/access'
import { listOrganizationsForAdmin, listSettingChanges } from '../admin/overview'
import { updateOrganizationSetting } from '../admin/settings'
import type { AppEnv } from '../context'
import { errors } from '../errors'
import { loadSession } from '../middleware/auth'
import { validate } from '../validator'

/** 月の費用の上限の最大（numeric(10, 2) に収まる額） */
const MAX_MONTHLY_BUDGET_USD = 99_999_999

const organizationParams = z.object({ organizationId: z.uuid('組織の ID が正しくありません') })

export const updateOrganizationSettingInput = z
  .object({
    llmLive: z.boolean().optional(),
    serpLive: z.boolean().optional(),
    siteLive: z.boolean().optional(),
    monthlyBudgetUsd: z
      .number('上限は数で入れてください')
      .min(0, '上限は 0 以上にしてください')
      .max(MAX_MONTHLY_BUDGET_USD, '上限が大きすぎます')
      .multipleOf(0.01, '上限はセント（小数第 2 位）までにしてください')
      .nullable()
      .optional(),
  })
  .strict()
  .refine((input) => Object.values(input).some((v) => v !== undefined), '変える項目がありません')

/**
 * 管理者だけが通る。管理者でなければ（ログインしていなくても）404 を返す（管理者の API があることを漏らさない）
 */
const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.var.user || !c.var.session || !isAdminUser(c.var.user.id)) {
    throw errors.notFound('ページ')
  }
  await next()
})

/** 運営者（管理者）の API。組織ごとの本物の切り替えと月の費用の上限、外部 API の状態 */
export const adminRoutes = new Hono<AppEnv>()
  .use('*', loadSession, requireAdmin)
  .get('/organizations', async (c) => {
    const [organizations, changes] = await Promise.all([
      listOrganizationsForAdmin(),
      listSettingChanges(),
    ])
    return c.json({ organizations, changes })
  })
  .get('/api-health', async (c) => c.json({ apis: await getApiHealth(db) }))
  .patch(
    '/organizations/:organizationId/settings',
    validate('param', organizationParams),
    validate('json', updateOrganizationSettingInput),
    async (c) => {
      const user = c.var.user
      if (!user) throw errors.notFound('ページ')
      const setting = await updateOrganizationSetting(
        { userId: user.id, email: user.email },
        c.req.valid('param').organizationId,
        c.req.valid('json'),
      )
      return c.json({ setting })
    },
  )
