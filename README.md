# ochoco-portfolio-page

おちょこのポートフォリオサイト兼「おはついDB」アプリケーション。

**公開URL:** [https://fnchoco.com/](https://fnchoco.com/)

---

## 概要

このリポジトリは、おちょこのポートフォリオページと、毎日の「おはちょこ」「こんちょこ」「こんばんちょこ」ツイート（おはつい）を収集・閲覧する「おはついDB」のソースコードを管理しています。

- **ポートフォリオ**: Canvas パーティクルアニメーション背景の自己紹介ページ
- **おはついDB**: Twitter(X) のおはつい投稿を自動収集し、日別・統計・ギャラリーで閲覧できるアプリ

---

## ディレクトリ構成

```
ochoco-portfolio-page/
├── particleAnimation/          # フロントエンド（デプロイ対象）
│   ├── index.html              # ポートフォリオトップページ
│   ├── script.js / style.css   # メインのJS/CSS
│   ├── images/                 # 画像素材（profile, background等）
│   └── ohatui-db/              # おはついDBアプリ
│       ├── index.html          # おはついDBメイン画面
│       └── admin/index.html    # おはついDB管理画面（手動登録）
│
├── ohatsui/                    # バックエンドAPI（Cloudflare Pages Functions）
│   ├── functions/api/          # APIエンドポイント
│   │   ├── tweets.js           # ツイート一覧取得
│   │   ├── collect.js          # ツイート収集・保存
│   │   ├── fetch-tweet.js      # FixTweet API経由でツイート取得
│   │   ├── refresh-today.js    # 今日のツイート自動更新
│   │   └── image/[id].js       # R2サムネイル配信 + フォールバック
│   ├── collector/              # 画像一括アップロードスクリプト等
│   ├── schema.sql              # D1データベーススキーマ
│   └── wrangler.toml           # ローカル開発用設定
│
├── .github/workflows/           # CI/CD（GitHub Actions）
│   ├── deploy-cloudflare-pages.yml   # 自動デプロイ
│   ├── refresh-today-tweets.yml      # 1時間ごと自動更新
│   ├── prune-posted-candidates.yml   # 1時間ごとに投稿済みの未投稿候補を外す
│   └── check-ohatsui-today.yml       # 日次整合性チェック
│
├── archive/                     # Twitterアーカイブデータ
├── plan.md                      # R2画像キャッシュ実装計画
├── plan.auto-update.md          # 自動更新機能実装計画
└── README.md                    # このファイル
```

---

## 技術スタック

| カテゴリ | 使用技術 |
|---------|---------|
| フロントエンド | HTML / CSS / JavaScript（Vanilla）|
| バックエンド | Cloudflare Pages Functions |
| データベース | Cloudflare D1 (`ohatui-tweets`) |
| オブジェクトストレージ | Cloudflare R2 (`ohatui-images`) |
| 外部API | FixTweet API (`api.fxtwitter.com`) |
| CI/CD | GitHub Actions |

---

## デプロイフロー

[配信ワークフロー](.github/workflows/deploy-cloudflare-pages.yml) は `main` の配信対象が変わったとき、または `main` で手動実行したときだけ Cloudflare Pages の本番を更新します。初回は[切り替えと復旧の手順](tools/deploy/README.md)を先に確認してください。

1. DB の移行・復元を架空データで検査し、ミニARの固定版をテストしてビルドします。
2. [配信ファイル一覧](tools/deploy/stage.mjs) にあるファイルを `pages-stage/public/` に集め、Functions と設定はその外に置きます。
3. 本番の接続先と認証設定を読み取って照合します。不一致なら配信を止めます。DB・バケットの作成、SQL 適用、秘密値の再登録は行いません。
4. 配信後に接続を再確認し、今回の配信専用 URL で版、API、AR を検査します。

プルリクエストと各ブランチの push では、[秘密値を使わない検査](.github/workflows/portfolio-checks.yml) も実行します。非公開素材の取得確認は[別のワークフロー](.github/workflows/check-mini-ar-access.yml)です。

---

## APIエンドポイント

| メソッド | エンドポイント | 説明 |
|---------|-------------|------|
| GET | `/api/tweets` | 全ツイート一覧を取得（D1から） |
| POST | `/api/collect` | ツイートを収集・D1に保存（認証要） |
| GET | `/api/fetch-tweet?url=...` | FixTweet API経由でツイート詳細を取得（認証要） |
| GET | `/api/refresh-today` | 今日のツイートのいいね/RT数を更新 |
| GET | `/api/image/<tweet_id>` | R2サムネイル配信。未キャッシュ時はTwitterから取得→R2保存 |
| GET | `/api/check-today` | 今日のツイート存在確認 |

---

## 定期処理（GitHub Actions）

[ユーザータイマーと予備の予約実行](tools/ohatsui/README.md)で、反応数の更新、候補整理、毎日11時の未登録確認を起動します。[管理用と各定期処理の認証設定](tools/deploy/README.md#おはついの認証)を分けています。

- **スケジュール**: JST 6:00〜23:00 の毎時00分（UTC 21:00〜14:00）
- **実行内容**: `GET /api/refresh-today` を呼び出し、いいね数・RT数を更新
- **手動実行**: `workflow_dispatch` で可能

### 投稿済みの未投稿候補を外す（`prune-posted-candidates.yml`）

管理画面の未投稿候補のうち、すでに投稿した画像を R2 から外します。PC の `sync_candidates.py` も同じ掃除をしますが、こちらは PC 停止時も GitHub 側の予備が起動します。予備の実行は遅れることがあります。

- **スケジュール**: JST 6:10〜23:10 の毎時10分
- **実行内容**: `ohatsui/collector/prune_posted_candidates.py` が直近 30 件の投稿画像と候補のサムネイルを照合し、同じ画像の候補を `DELETE /api/candidates/:id` で外す
- **手動実行**: `workflow_dispatch` で可能（`main` の `dry_run` にチェックを入れると、削除せず対象件数だけ表示）
- **歯止め**: 1 回の実行で 30 枚を超える候補が投稿済みと判定されたら、何も削除せずに失敗する

---

## おはついDB について

「おはついDB」は、おちょこの毎日の「おはちょこ」「こんちょこ」「こんばんちょこ」ツイートを自動収集・蓄積し、以下の機能で閲覧できるアプリケーションです。

- **今日のおはつい**: 今日のツイートとエンゲージメント（いいね/RT）表示
- **去年の今日**: 過去同日のおはついを振り返り
- **統計**: 累計投稿数、いいね数、人気投稿ランキング
- **ギャラリー**: 画像付きツイートのサムネイル閲覧
- **管理画面**: 手動でのツイート登録・管理

画像は Cloudflare R2 にキャッシュされ、配信時は `/api/image/<id>` 経由で高速に表示されます。

---

## ライセンス

このプロジェクトのコードには [MIT License](./particleAnimation/LICENSE) を適用しています。
[ミニシフォン AR](./tools/mini-ar/README.md) で配信する3Dモデル、テクスチャ、衣装・しぐさの見本画像は対象外です。原作と参考衣装は、AR画面の「お着替え」または「遊び方」から「クレジット」で確認できます。

---

## 備考

- ローカル開発時は `ohatsui/` ディレクトリで `wrangler pages dev . --d1=DB --r2=IMAGES` を実行してください。
- 本番の D1 / R2 接続は [Wrangler の本番用設定](tools/deploy/wrangler.toml.template) で管理します。
