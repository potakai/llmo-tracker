import { execSync } from 'node:child_process'

/**
 * デモアカウントのデータと、E2E 用の管理者のアカウントを作り直しておく（何度実行しても同じ状態になる）。
 * 管理者のログインした状態もここで保存する（admin.spec.ts が使う）
 */
export default function globalSetup() {
  execSync('pnpm db:seed', { stdio: 'inherit' })
  execSync('pnpm e2e:seed-admin', { stdio: 'inherit' })
}
