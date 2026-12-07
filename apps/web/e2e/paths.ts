/** デモアカウントでログインした状態（Cookie）の保存先。demo.setup.ts が作る */
export const DEMO_STATE = 'playwright/.auth/demo.json'

/** 管理者のアカウントでログインした状態（Cookie）の保存先。global-setup（scripts/seed-e2e-admin.ts）が作る */
export const ADMIN_STATE = 'playwright/.auth/admin.json'

/**
 * E2E だけで使う管理者のアカウント。ID を決めておき、playwright.config.ts でサーバーの ADMIN_USER_IDS に入れる
 * （本番の ADMIN_USER_IDS には入れないこと）
 */
export const E2E_ADMIN = {
  id: '01930000-0000-7000-8000-00000000ad01',
  name: 'E2E 管理者',
  email: 'e2e-admin@llmo-tracker.example',
  password: 'e2e-admin-password-1234',
} as const

/** 管理者の画面で切り替える、E2E 用の組織（毎回作り直す） */
export const E2E_CLIENT_ORGANIZATION = { name: 'E2E 取引先', slug: 'e2e-client' } as const

/**
 * E2E の相手が本番モード（`next start`）のサーバーか。CI では本番モード、手元では `pnpm dev` に対して動かす
 * （playwright.config.ts の webServer と揃える）
 */
export const IS_PRODUCTION_SERVER = Boolean(process.env.CI)
