# おはついのバックアップと復元

この PC 上の専用の restic リポジトリに暗号化して保存します。Cloudflare には読み取りだけを行います。GitHub Actions では架空データのテストだけを実行します。

## 保存対象とタイミング

- D1 の投稿全列と実際のテーブル・索引定義を一括で読み、`tweets.sqlite` を作ります。全行を読み戻して元のデータと照合します。未対応のテーブル追加や列変更、空の投稿一覧を検出した場合は停止してスキーマの見直しを求めます。
- R2 バケットの全オブジェクトを元のキーの下に保存します。投稿画像、未投稿候補、サムネイル、アバター参照画像、候補一覧、除外履歴を含みます。前回から変わっていないファイルは前の世代から再利用します。
- `snapshot.json` に取得時刻、スキーマ、R2 のメタデータ、サイズ、SHA-256 と件数を記録します。ダウンロード前後で R2 の一覧に差があれば再取得します。D1 と R2 をまたぐ同一時点のトランザクション保証はありません。作成から削除までがバックアップ間隔より短いファイルは残らない場合があります。
- 日本時間の 05:43、11:43、17:43、23:43 にユーザータイマーで起動します。PC が停止中は保存できません。復帰時には未実行分を1回にまとめます。失敗時は10分後に再試行し、2時間に最大3回起動します。
- 各世代を独立した一時ディレクトリに復元します。SQLite の整合性、ファイル集合、内容、候補・アバターの参照先を検査し、成功時に `verified.json` を更新します。未キャッシュの投稿画像があれば `uncached_posts` に記録し、世代の整理を保留します。
- [restic の世代管理](https://restic.readthedocs.io/en/stable/060_forget.html)で直近8回、日次14、週次8、月次6のいずれかに該当する世代を残します。整理するのはこのバックアップ専用のローカル保存先だけです。

## 保存場所

| 場所 | 内容 |
| --- | --- |
| `~/.local/share/ohatsui-backup/repository/` | 暗号化済みの restic リポジトリ |
| `~/.config/ochoco-portfolio-page/backup-password` | 復号用パスワード。所有者限定で保管 |
| `~/.local/share/ohatsui-backup/source.json` | 配信先アカウントと本番 DB の確認用 ID |
| `~/.local/share/ohatsui-backup/verified.json` | 最後の復元検査に成功した日時・世代 ID と集計 |
| `~/.local/lib/ohatsui-backup/` | インストール済みの処理 |

**復号用パスワードを失うと復元できません。** パスワードは本人のパスワード管理ツールなどでも保管します。PC ごとの故障に備える場合は、検査完了後のリポジトリ全体を別の保存先にも複製します。鍵を複製先に同梱しないでください。本番データ、復号用パスワード、復元結果を Git や公開ログに載せません。

## 確認とローカル復元

以下のコマンドはバックアップを取った PC で実行します。復元には Cloudflare への接続は不要です。

~~~sh
export PATH="$HOME/.local/lib/ohatsui-backup:$PATH"
tool="$HOME/.local/lib/ohatsui-backup/backup.py"
systemctl --user list-timers --all ohatsui-backup.timer
systemctl --user show ohatsui-backup.service -p Result -p ExecMainExitTimestamp
journalctl --user -u ohatsui-backup.service -n 12 --no-pager
cat "$HOME/.local/share/ohatsui-backup/verified.json"
python3 -B "$tool" list
python3 -B "$tool" check
~~~

復元先には空の親ディレクトリの下の新しいパスを指定します。指定した世代を展開し、保存時と同じ検査を行います。展開後の画像や SQLite は平文です。作業後は非公開のまま管理するか、検証用のコピーを削除します。

~~~sh
umask 077
work=$(mktemp -d)
python3 -B "$tool" restore "$work/restored" --snapshot latest
~~~

- 特定の時点に戻したい場合は `latest` を `list` で選んだ世代 ID に置き換えます。既存ディレクトリへの上書きは拒否します。
- 本番の復旧ではまず自動更新・候補整理と PC 側の同期を止め、現在のデータを別に退避します。復元先の件数、対象の投稿 ID、候補とアバターの参照先を照合します。欠けた画像だけなら対象のキーと元の Content-Type を確認して選択的に戻します。一覧 JSON は画像を揃えてから反映します。
- D1 の全体復旧は [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) の利用可否を確認します。ローカルの SQLite を使用する場合は、隔離した DB に取り込んでテストします。本番への書き戻しはこのツールの対象外です。データの復旧と Pages の切り戻しは別の操作です。

## セットアップと更新

Linux のユーザー systemd、Python 3.12、restic、認証済みの Cloudflare CLI（cf）、初回は GitHub CLI（gh）を使います。リポジトリのルートで実行します。定期処理に GitHub の配信トークンや投稿・管理鍵は使いません。Cloudflare CLI のログインが失効したら同じユーザーで再認証し、サービスを実行します。

~~~sh
python3 -B tools/ohatsui/backup/test_backup.py
sh tools/ohatsui/backup/install.sh
systemctl --user start ohatsui-backup.service
~~~

初回のみ鍵と保存先を作成し、以後のインストールでは元の鍵と保存先を使います。更新時も同じ手順です。停止は `systemctl --user disable --now ohatsui-backup.timer` で行います。バックアップの履歴と復号用パスワードはそのまま残ります。
