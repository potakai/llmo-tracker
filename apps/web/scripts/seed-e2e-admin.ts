/**
 * E2E 用の管理者のアカウントと、管理者の画面で切り替える組織を作り直し、ログインした状態を保存する。
 *   pnpm --filter web e2e:seed-admin（e2e/global-setup.ts から呼ぶ）
 *
 * 管理者の ID は決めておく必要がある（サーバーの ADMIN_USER_IDS に入れるため）ので、ユーザーは DB に直接作る。
 * ログインは画面ではなくサーバーの API で行う（本番モードのログインの試行回数の制限に、ほかのテストのログインと合わせて掛からないように）
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { account, organization, user } from '@llmo/db'
import { hashPassword } from 'better-auth/crypto'
import { eq, or } from 'drizzle-orm'
import { auth } from '@/lib/auth'
import { db } from '@/lib/db'
import { ADMIN_STATE, E2E_ADMIN, E2E_CLIENT_ORGANIZATION } from '../e2e/paths'

const SESSION_COOKIE = 'better-auth.session_token'

async function recreateAdmin() {
  // ユーザーを消すと、アカウント・セッションも消え、変更の履歴の作り手は null になる
  await db.delete(user).where(or(eq(user.id, E2E_ADMIN.id), eq(user.email, E2E_ADMIN.email)))
  const now = new Date()
  await db.insert(user).values({
    id: E2E_ADMIN.id,
    name: E2E_ADMIN.name,
    email: E2E_ADMIN.email,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  })
  await db.insert(account).values({
    accountId: E2E_ADMIN.id,
    providerId: 'credential',
    userId: E2E_ADMIN.id,
    password: await hashPassword(E2E_ADMIN.password),
    createdAt: now,
    updatedAt: now,
  })
}

async function recreateClientOrganization() {
  // 組織を消すと、組織の設定と変更の履歴も消える（毎回、切り替える前の状態から始める）
  await db.delete(organization).where(eq(organization.slug, E2E_CLIENT_ORGANIZATION.slug))
  await db.insert(organization).values({ ...E2E_CLIENT_ORGANIZATION, createdAt: new Date() })
}

/** サーバーの API でログインし、ブラウザに渡す Cookie を Playwright の storageState の形で保存する */
async function saveSignedInState() {
  const res = await auth.api.signInEmail({
    body: { email: E2E_ADMIN.email, password: E2E_ADMIN.password },
    asResponse: true,
  })
  const cookie = res.headers
    .getSetCookie()
    .map((raw) => raw.split(';')[0] ?? '')
    .find((pair) => pair.startsWith(`${SESSION_COOKIE}=`))
  if (!cookie) throw new Error(`管理者でログインできませんでした（HTTP ${res.status}）`)
  mkdirSync(dirname(ADMIN_STATE), { recursive: true })
  writeFileSync(
    ADMIN_STATE,
    JSON.stringify({
      cookies: [
        {
          name: SESSION_COOKIE,
          value: cookie.slice(SESSION_COOKIE.length + 1),
          domain: 'localhost',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        },
      ],
      origins: [],
    }),
  )
}

await recreateAdmin()
await recreateClientOrganization()
await saveSignedInState()
console.log(`E2E の管理者を作りました（${E2E_ADMIN.email}）`)
process.exit(0)
