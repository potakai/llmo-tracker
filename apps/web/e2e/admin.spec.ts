import { expect, test } from '@playwright/test'
import { ADMIN_STATE, DEMO_STATE, E2E_CLIENT_ORGANIZATION } from './paths'

test.describe('管理者', () => {
  test.use({ storageState: ADMIN_STATE })

  test('管理者の画面で、組織の一覧と切り替えが出て、切り替えると履歴に残る', async ({ page }) => {
    await page.goto('/admin')
    await expect(page.getByRole('heading', { name: '管理者の画面' })).toBeVisible()
    await expect(page.getByRole('heading', { name: /外部 API の状態/ })).toBeVisible()

    // デモ組織には切り替えの欄を出さない
    await expect(page.getByText('デモ組織は本物にできません')).toHaveCount(1)

    const client = page.getByRole('form', { name: `${E2E_CLIENT_ORGANIZATION.name} の設定` })
    await client.getByLabel('本物の AI（ChatGPT／Gemini）').check()
    const budget = client.getByLabel(/月の費用の上限/)
    await expect(budget).toHaveAccessibleDescription(
      '同時に始まった計測の分だけ、上限を少し超えることがあります',
    )
    await budget.fill('30')
    await client.getByRole('button', { name: '保存' }).click()
    await expect(client.getByRole('status')).toHaveText('保存しました')

    const history = page.getByRole('table')
    await expect(
      history.getByRole('row', { name: /E2E 取引先.*本物の AI：オフ → オン/ }),
    ).toBeVisible()
    await expect(
      history.getByRole('row', { name: /E2E 取引先.*月の費用の上限：なし → \$30\.00/ }),
    ).toBeVisible()
  })
})

test.describe('管理者でないユーザー', () => {
  test.use({ storageState: DEMO_STATE })

  test('管理者の画面は「見つかりません」になる', async ({ page }) => {
    await page.goto('/admin')
    await expect(page.getByRole('heading', { name: 'ページが見つかりません' })).toBeVisible()
  })
})
