# 本番配信の切り替えと復旧

この変更を `main` に取り込むと、新しい配信が自動で始まります。既存のプレビューや過去のワークフローは、そのまま残ります。**取り込む前に、配信用トークンを使える範囲を GitHub 側で制限します。**

## 初回だけ行う準備

1. Cloudflare Pages の `ochoco-portfolio` で、本番ブランチが `main` であることを確認します。直前に正常動作した本番の配信 ID、D1 の接続名 `DB` と `ohatui-tweets` の ID、R2 の接続名 `IMAGES` とバケット名 `ohatui-images`、本番の秘密値の登録名（下表） を非公開の作業記録に残します。秘密値の中身は記録しません。
2. GitHub の Settings → Environments で [production 環境](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) を作ります。Deployment branches and tags を Selected branches and tags にし、**ブランチ** `main` だけを許可します。同名のタグは追加しません。自動配信を維持する場合は手動承認を必須にしません。
3. 既存の `CF_ACCOUNT_ID` 変数を照合します。確認済みの D1 ID を production の変数 `CF_D1_DATABASE_ID` に登録するのを推奨します。これで配信トークンには対象アカウントの Pages の編集とプロジェクト情報の読み取りだけが必要になります。ID を指定しない場合は D1 の情報を読み取って DB 名も照合するので、D1 読み取り権限が必要です。通常の配信には D1・R2 の作成やデータ書き込み権限を付けません。
4. 古い配信の実行中・待機中のジョブを確認し、作業中は別の配信を開始しないようにします。新しい `CF_API_TOKEN` は production の環境シークレットにだけ置きます。旧トークンを使っている他の処理がないか確認し、リポジトリや組織の同名シークレットからこのリポジトリへの提供を外し、使い終えたトークンを失効させます。古いブランチや再実行でも使えてしまう経路を残さないためです。
5. おはついの各ジョブは下表の環境だけを使います。Discord 通知用と非公開素材取得用の既存の設定は別に管理します。
6. Cloudflare の Git 連携による別の自動配信、旧ブランチ、[既存のプレビュー](https://developers.cloudflare.com/pages/configuration/preview-deployments/) も確認します。使わないプレビューは公開範囲の制限または停止を検討します。必要なプレビューには検証専用の接続と架空データを用意します。本番の DB やバケットの共有は警告し、下表のキー名がプレビューにあれば配信を停止します。過去の配信を変更したり、秘密値の内容を比較したりはしません。

## おはついの認証

[起動時刻と重複時の扱い](../ohatsui/README.md)も確認します。

| Pages 本番の secret_text | GitHub Environment | 許可する操作 |
|---|---|---|
| COLLECT_SECRET | なし | 管理画面と投稿用ショートカット。投稿、投稿の取得、アバターと候補の管理 |
| OHATSUI_CHECK_SECRET | ohatsui-check | 当日の挨拶の登録状況を照会 |
| OHATSUI_REFRESH_SECRET | ohatsui-refresh | 当日の反応数を取得・更新 |
| OHATSUI_PRUNE_SECRET | ohatsui-prune | 候補 ID の一覧、サムネイル取得、指定 ID の候補削除 |

- 定期処理ごとに別のランダムな鍵を作り、Pages 本番と対応する GitHub 環境に同名・同値で設定します。GitHub の各環境はブランチ main のみを許可します。定期実行では [deployment を false にして](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/control-deployments#using-environments-without-deployments) 配信履歴を作りません。管理用の鍵は GitHub に登録しません。
- 投稿済み判定と一度に削除する上限は整理ジョブが確認します。整理用の鍵自体には指定した候補を削除する権限があるため、機密として扱います。原寸画像の読み出しは管理用に限ります。
- 鍵の交換時は定期実行と重ならない時間帯を選び、Pages 本番の設定を更新して再配信し、該当する環境の鍵を更新します。main で dry_run を有効にして手動実行すると、通知、反応数の書き込み、候補の削除をせず確認できます。整理ジョブでは画像照合とキャッシュ保存が行われる場合があります。
- 権限分離前の版に戻すと、現在の定期処理の鍵は使えません。管理鍵を GitHub に戻さず、権限分離を維持した修正版を配信します。旧配信には当時の鍵が残るため、鍵の失効が必要な場合は旧配信の公開状態も確認します。

## 毎回の配信

- [事前確認](preflight.mjs) は Cloudflare の設定情報を GET で読み、接続、秘密値の種類、互換日付、追加設定を照合します。確認できない設定があれば、[テンプレート](wrangler.toml.template) と [Pages の設定仕様](https://developers.cloudflare.com/pages/functions/wrangler-configuration/) を見直します。配信ジョブで接続を作り直したり設定を一括変更したりしません。
- 新しい静的ファイルを増やすときは [公開対象](stage.mjs) も更新します。配信するのは `pages-stage/public/` です。隣の `functions/` と `wrangler.toml` は Wrangler が使います。モデルと見本の対象は [AR の素材一覧](../mini-ar/assets.mjs) に従います。
- 公開後は接続設定を再取得し、[この実行の配信先](verify.mjs) だけを確認します。コミットと実行番号、投稿一覧、認証が必要な日次確認の応答、AR の HTML・JS・モデルを確認します。R2 の確認範囲は接続設定までです。画像の自動保存や登録を伴う API は呼びません。FixTweet の疎通結果は独立した警告です。
- 初回は候補整理の終了直後など、更新が重ならない時間帯を選びます。公開後は独自ドメインと本番の pages.dev の表示、既存画像、次の毎時00分の更新と10分の整理、日次確認を確認します。3件の定期処理は手動の `dry_run` でも確認できます。公開ログに候補 ID、投稿本文、認証値、API 応答本文を出しません。

## 問題が起きたら

**公開後の検査でジョブが失敗しても、本番は自動では戻りません。** 新しい配信が切り替わったかを Pages で確認します。必要なら [Pages のロールバック](https://developers.cloudflare.com/pages/configuration/rollbacks/) で直前の正常な本番配信を選び、接続設定と各機能を再確認します。旧ワークフローの再実行は両環境の一括設定を復活させるため避けます。DB や R2 の復旧には[暗号化バックアップと復元手順](../ohatsui/backup/README.md)を使います。

## 手元での検査

リポジトリのルートで Node.js 22、Python 3.12、PyYAML、Pillow、requests、jq を使います。外部 API、秘密値、非公開モデルは不要です。

```sh
node --test tools/deploy/*.test.mjs
python3 tools/deploy/test_schema.py
python3 tools/deploy/test_workflows.py
python3 -B tools/ohatsui/test_clock.py
python3 -m unittest ohatsui/test/test_prune_posted_candidates.py
```

SQLite 検査では、[新規作成用定義](../../ohatsui/schema.sql) と旧定義からの [移行 001](../../ohatsui/migrations/001_add_sonota_type.sql) を比較し、架空の投稿を読み戻します。本番 D1 と R2 は[別のバックアップ処理](../ohatsui/backup/README.md)で読み出し、ローカルで復元を検証します。既存 DB の定義・移行履歴と復元手段を確認するまでは、本番で移行を実行しません。
