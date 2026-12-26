---
name: github-actions-deployment
description: このリポジトリの GitHub Actions ワークフロー (.github/workflows/) の構造、Secrets/Variables の一覧、Cloudflare Pages デプロイ、定期実行 (cron) ジョブ、Discord 通知、後デプロイ検証パターンを整理したスキル。新しい cron ワークフローや Cloudflare 連携ステップを追加するときの参考書。
---

# GitHub Actions / Cloudflare デプロイ スキル

## このスキルが有効なケース

- 新しい GitHub Actions ワークフローを追加するとき
- Cloudflare Pages への自動デプロイ設定を変更するとき
- 定期実行 (cron) ジョブを追加・修正するとき
- Discord 通知ステップを追加するとき
- Secrets/Variables を追加するとき
- GitHub Actions のシェルスクリプトで Cloudflare API を叩くパターンを真似たいとき

## 配信運用

変更前に [本番の切り替えと復旧](../../../tools/deploy/README.md) を確認する。ワークフローと処理本体を参照し、設定や手順の複製を増やさない。

| 処理 | 実行条件 | 参照先 |
|---|---|---|
| 本番配信 | `main` の対象ファイル変更・手動 | [deploy-cloudflare-pages.yml](../../../.github/workflows/deploy-cloudflare-pages.yml) |
| 秘密値を使わない検査 | push・PR・手動 | [portfolio-checks.yml](../../../.github/workflows/portfolio-checks.yml) |
| 非公開素材の取得確認 | 指定の作業ブランチ・手動 | [check-mini-ar-access.yml](../../../.github/workflows/check-mini-ar-access.yml) |
| 当日分の更新 | JST 6〜23時の毎時00分・手動 | [refresh-today-tweets.yml](../../../.github/workflows/refresh-today-tweets.yml) |
| 投稿済み候補の整理 | 同時間帯の毎時10分・手動 | [prune-posted-candidates.yml](../../../.github/workflows/prune-posted-candidates.yml) |
| 日次確認と通知 | JST 11時・手動 | [check-ohatsui-today.yml](../../../.github/workflows/check-ohatsui-today.yml) |

### 設定と公開先

- `production` 環境を `main` に制限する。通常の配信は既存の接続を [事前と事後に照合](../../../tools/deploy/preflight.mjs) する。D1 や R2 の作成、SQL、秘密値の再登録、プレビューとの一括設定を通常の配信に加えない。
- 本番の接続は [Wrangler の本番用設定](../../../tools/deploy/wrangler.toml.template) に限る。[公開対象](../../../tools/deploy/stage.mjs) と [検査対象](../../../tools/deploy/verify.mjs) を合わせて見直す。
- 事後検査は配信アクションの出力を使い、今回のコミットと実行番号を確認する。最新配信への代替や管理用キーの送信は行わない。
- 非本番では架空データを使う。非公開素材の取得確認に使う読み取り専用鍵は取得ステップだけに渡す。

## cron ワークフローの書き方

### UTC 変換の注意

cron は UTC 基準。JST の指定時刻 -9h。

| JST | cron (UTC) |
|---|---|
| 毎時 0 分 (JST 6:00-23:00) | `0 21-23,0-14 * * *` |
| 毎日 JST 11:00 | `0 2 * * *` |
| 毎日 JST 0:00 | `0 15 * * *` |

### 変更時の確認

- [ ] 定期処理では手動実行も含めて `main` を確認する。外部アクションは公式リリースの完全なコミット ID で固定し、checkout の認証情報を残さない。
- [ ] ジョブの権限を必要な範囲に絞り、秘密値は使うステップだけに渡す。外部の値は型・範囲を確認し、シェルへは環境変数経由で渡す。
- [ ] HTTP エラー、応答の欠落、形式不一致を失敗にする。日次確認のエラー時には未登録通知を送らない。Discord の Webhook が未設定なら通知を省略する。
- [ ] ログやサマリには必要な成否と件数だけを出す。投稿本文や API の応答、非公開画像の識別子は書かない。
- [ ] 候補整理の削除上限と `dry_run` を保つ。テストは [手元での検査](../../../tools/deploy/README.md#手元での検査) を参照する。
