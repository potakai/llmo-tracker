import 'server-only'

/**
 * 運営者（管理者）のユーザー ID（ADMIN_USER_IDS、カンマ区切り）。
 * 組織やユーザーの metadata は使わない（ユーザーが Better Auth の API で書き換えられるため。LIVE_ORGANIZATION_IDS と同じ考え方）
 */
export function adminUserIdsFrom(env: Record<string, string | undefined>): ReadonlySet<string> {
  return new Set(
    (env.ADMIN_USER_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  )
}

/** そのユーザーが管理者か。毎回環境変数を読む（テストで差し替えられるように、使い回さない） */
export function isAdminUser(
  userId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(userId) && adminUserIdsFrom(env).has(userId as string)
}
