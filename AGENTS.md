# AGENTS.md

コーディングエージェント（Claude Code / Codex など）向けの、このリポジトリの約束ごと。人向けの説明は README.md。

## 概要

ChatGPT / Gemini に登録した質問を毎日投げ、回答の中で自社と競合がどう扱われているか（言及率・順位・引用元）を計測する。pnpm workspaces のモノレポ。

- `apps/web`：Next.js 16（App Router）。API は Hono を Route Handler に載せている（`src/server/`）。認証は Better Auth
- `packages/db`：Drizzle のスキーマ・マイグレーション
- `packages/llm`：AI の呼び出し（OpenAI / Gemini / フェイク）と、回答からの言及の抽出
- `packages/serp`：DataForSEO（Google の検索順位と AI による概要）の呼び出し（本物 / フェイク）と、結果の取り出し
- `packages/testing`：テストの共通の setup（外へのネットワーク接続を止める）
- `packages/runner`：実行（run）の作成と処理、毎日の run の作成、止まった run の回収、Google の検索結果の取得と保存
- `apps/web/src/inngest`：Inngest の関数（`/api/inngest` で公開）。中身は `packages/runner` を呼ぶだけにして、ロジックとテストは runner に置く

## コマンド

```bash
pnpm db:up          # Postgres を起動（Docker）
pnpm db:migrate     # マイグレーションを適用
pnpm dev            # http://localhost:3000
pnpm lint           # Biome。直すときは pnpm format
pnpm typecheck      # 全パッケージ
pnpm test           # 結合テスト（実 DB）
pnpm test:e2e       # Playwright
pnpm inngest:dev    # Inngest の開発サーバー（RUN_DISPATCH=inngest と INNGEST_DEV=1 で使う）
```

変更したら最低でも `pnpm lint && pnpm typecheck && pnpm test` を通す。画面を変えたら `pnpm test:e2e` も。CI（`.github/workflows/ci.yml`）も同じものを流す。

## 守ること

- **テナントの境界は `brand.organization_id`**。アプリのデータを読む・書くクエリは、必ず brand をたどって組織で絞る。他の組織のデータは 403 ではなく 404 を返す（存在を漏らさない）
- **デモ組織は閲覧専用**。書き込みの API を足したら、デモで 403 になることを確かめる（`apps/web/src/server/middleware/auth.ts` の `blockDemoWrites`）
- **スキーマを変えたら `pnpm db:generate` でマイグレーションを作り、`packages/db/drizzle/` ごとコミット**する。生成された SQL は手で書き換えない（既存のデータを直す必要があるときだけ、SQL の先頭に追記して理由をコメントする）
- `packages/db/src/schema/auth.ts` は Better Auth の生成物。手で編集せず `pnpm auth:generate` で作り直す
- **本物の AI API は叩かない**。開発・テストは `LLM_MODE=fake`。`LLM_MODE=live` や `pnpm ask` は費用がかかるので、人に頼まれたときだけ
- テストからは外へのネットワーク接続を止めている（`packages/testing` の `@llmo/testing/setup`。通すのは localhost・127.0.0.1・::1 とテスト用 DB の接続先だけ）。外に出ようとすると、エラーを握りつぶしてもそのテストが落ちる。テストを流すパッケージを足したら、`vitest.config.ts` の `setupFiles` に入れる
- **本物の DataForSEO も叩かない**。開発・テストは `SERP_MODE` を未設定（フェイク）にする。DataForSEO を使う場所では `createSerpPolicy(env, grants)` を通す（本物は `SERP_MODE=live` かつ、管理者の画面で本物にした組織か `LIVE_ORGANIZATION_IDS` の組織だけ）
- AI のプロバイダーや抽出器を新しく使う場所では、`createProvidersFromEnv` を直接呼ばず `createLlmPolicy(env).llmFor(organizationId)` を通す（本物の AI は、管理者の画面で本物にした組織か `LIVE_ORGANIZATION_IDS` の組織だけ）
- **本物を使う許可は DB にあり、プロセスの途中で変わる**。Web では `apps/web/src/lib/live-policies.ts` の `load*Policy()` を、ジョブのステップ・リクエストの最初に 1 回呼んで使う（ポリシーをモジュールに置いて使い回さない。質問やページごとに DB を読まない）
- デモ組織は、管理者の画面の許可・`LIVE_ORGANIZATION_IDS`（`*` を含む）より優先して本物にしない（`loadLiveGrants` が `denied` に入れ、ポリシーが見る）。デモかどうかを DB から確かめられないときは、どの組織も本物にしない（`denied: 'all'`）
- 本物の外部 API（OpenAI・Gemini・DataForSEO・サイト診断のサイトの取得）を呼ぶ場所を足したら、呼ぶたびに結果を記録する。OpenAI・Gemini は `createLlmPolicy` の `onApiCall` がプロバイダーに渡す fetch で 1 リクエストごとに記録する（SDK の再試行も 1 回ずつ）ので、SDK の外側で記録し直さない。それ以外は `recordExternalApiCall`（`packages/runner`）。本物の AI を呼ぶ前には `checkMonthlyBudget` で月の費用の上限を確かめる（費用は月の集計 `monthlySpendByOrganization` に入る列に残す）
- 管理者（`/admin`・`/api/admin`）は `ADMIN_USER_IDS` で決める。管理者でなければ 404 を返す
- 質問（prompt）の文面は書き換えない設計。変えたいときはアーカイブして新しく追加する
- 環境変数はルートの `.env` に 1 つ（`apps/web/.env` は作らない）。足したら `.env.example` に足す。CI（`.github/workflows/ci.yml`）には、**CI の中で実際に使うものだけ**足す（CI は `LLM_MODE=fake` で、run を同じプロセスで実行するので、本物の AI のキーや Inngest のキーは要らない）。本番で使うものは Vercel の環境変数に入れる
- Web から run をジョブに渡すときは `run/requested` イベントを送り、ID は `createRunRequestedEvent`（`run-<runId>`）で作る。ID を変えると同じ run が二重に動く
- エラーは `src/server/errors.ts` の `errors` から投げ、フロントは `code` で分岐する
- バグを直すときは、先に落ちるテストを書く

## 並列で作業するとき（git worktree など）

- `.env` は git に入っていないので、新しい worktree にはルートの `.env` をコピーする
- Postgres は 1 台を共有している。**`pnpm test` は毎回テスト用 DB（`llmo_test`）を作り直すので、同時に 2 つ流さない**。E2E も開発用 DB のデモデータを作り直すので同様
- `pnpm dev` を 2 つ立ち上げると 2 つ目は 3001 番になる。ログインは 3000〜3010 番を許可してある

## E2E

- CI では `next start`（本番モード）に対して流す。本番モードではログインに試行回数の制限（10 秒に 3 回）がかかるので、ログイン済みの画面を見るテストは `e2e/demo.setup.ts` が保存したログイン状態（`storageState`）を使い、毎回ログインし直さない

## 書き方

- コメント・テスト名・UI の文言は日本語。テスト名は「〜すると、〜になる」のように振る舞いで書く
- フォーマットは Biome に任せる（シングルクォート、セミコロンなし、幅 100）
- Next.js 16 は学習データと違うところがある。迷ったら `apps/web/AGENTS.md` の案内どおり `node_modules/next/dist/docs/` を読む
