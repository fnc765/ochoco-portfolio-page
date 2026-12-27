# おはついの定期実行

普段は Linux のユーザータイマーから GitHub Actions の main を起動します。PC は時刻と起動要求だけを扱います。[API ごとの鍵](../deploy/README.md#おはついの認証)は引き続き GitHub の各環境に置きます。

| 処理 | PC のタイマー（日本時間） | GitHub の予備（日本時間） |
|---|---|---|
| 当日分の反応数更新 | 6〜23時の毎時00分 | 同じ時間帯の毎時17分 |
| 投稿済み候補の整理 | 6〜23時の毎時10分 | 同じ時間帯の毎時27分 |
| 当日分の確認と未登録通知 | 毎日11時00分 | 毎日11時17分 |

PC の起動要求は分の境界から2秒後です。PC が停止中、ネットワークに未接続、GitHub CLI が未認証の場合は [GitHub の予約実行](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) が予備です。予約実行には遅延や欠落があり得ます。

投稿、画像、管理情報は[専用のバックアップタイマー](backup/README.md)で保存します。

## 取りこぼしと重複の扱い

- PC は起動要求に成功した枠を処理別に記録します。通信失敗時は35秒間隔で最大5回試し、成功済みの処理は送り直しません。スリープ復帰時は直近の対象枠だけを補い、前日の処理は送りません。
- GitHub では処理ごとに実行を直列化し、[事前確認](clock_slots.py) が main の履歴を読みます。予備の起動が遅れても、同じ日の同じ処理枠に本処理のジョブがあればスキップします。履歴が取得できない場合も本処理は止めます。認証情報を扱うジョブには履歴の読み取り権限を渡しません。
- 削除や通知の直後にエラーになる場合があります。実行を開始した枠は失敗時も自動再実行しません。履歴を確認して必要な場合のみ手動実行します。手動実行は scheduled_for を空欄にすると時間枠の制限を受けません。確認時は dry_run を有効にします。
- 自動処理の確認には Actions のジョブ名（例「check 2026-12-27T11:00 JST」）と「Due」の遅延秒数を使います。「Already handled」は正常な重複抑止です。dry_run の履歴は通常処理を抑止しません。

## インストールと停止

ユーザーの systemd と Python 3、認証済みの GitHub CLI が使える Linux で、リポジトリのルートから実行します。main のワークフローを先に更新します。ログアウト中の動作にはユーザーサービスの継続実行が必要です。

~~~sh
python3 -B tools/ohatsui/test_clock.py
sh tools/ohatsui/install.sh
systemctl --user list-timers ohatsui-clock.timer
journalctl --user -u ohatsui-clock.service -n 30 --no-pager
~~~

タイマーはインストール時にコピーしたコードを使います。更新時は同じスクリプトを再実行します。初回はそれ以前の処理を起動しません。状態ディレクトリには処理別に最後の時刻だけを保存します。

~~~sh
systemctl --user disable --now ohatsui-clock.timer
~~~

停止しても GitHub の予備は継続します。ワークフローを旧版に戻す場合は、先にタイマーを停止してください。

## 異常と復旧の通知

[監視ワークフロー](../../.github/workflows/ohatsui-health.yml)は、通常の未投稿通知と同じ Discord に、異常を初めて確認したときと復旧時にまとめて通知します。通知先は GitHub の DISCORD_WEBHOOK_URL です。監視にはアプリの API 鍵やバックアップ用の鍵を渡しません。通知からの自動再実行はありません。

- 別のユーザータイマーが毎時14分と44分に main の監視を起動します。定期実行とバックアップについて、タイマーの停止、直近のサービス失敗、起動要求の遅れ（8分以上）、復元検証の遅れ（7時間半超）を確認します。PC から渡すのは真偽値だけです。公開リポジトリの Actions 入力やキャッシュには稼働状況が残り得ます。
- GitHub 側でも毎時32分に確認を予約します。最後の稼働報告から75分以上経過した時点で検知します。GitHub の遅延や障害で通知が遅れる場合があります。
- main の本処理のジョブが失敗・中断した場合、または予定から30分以上経っても完了を確認できない場合に通知します。手動実行、確認用実行、重複スキップは判定に含めません。投稿0件は正常です。反応数の取得が一部失敗した場合、失敗分は前回値を維持し、処理全体は失敗として報告します。
- 監視開始時には直近90分を確認します。以降は前回の続きを最大24時間さかのぼります。実行履歴を取得できないときは、その旨を通知し、対象処理の判定を保留します。
- 状態と確認済み時刻は Actions キャッシュに保存します。Discord の応答が成功した場合のみ通知済みとします。送信に失敗した場合は次回に再判定します。キャッシュが消失した場合は初回扱いとなり、重複通知や復旧通知の欠落があり得ます。Discord 自体の障害は Actions の失敗履歴で確認してください。

通常の定期実行とバックアップを設定し、main に監視ワークフローを反映した後、以下を実行します。確認用実行では Discord 送信と状態の保存を行いません。

~~~sh
python3 -B tools/ohatsui/test_health.py
python3 -B tools/ohatsui/heartbeat.py --local
python3 -B tools/ohatsui/heartbeat.py --dry-run
sh tools/ohatsui/install-health.sh
systemctl --user start ohatsui-health.service
systemctl --user list-timers 'ohatsui-*'
~~~

監視を停止する場合は GitHub Actions の Ohatsui health を無効化し、PC で次を実行します。PC 側だけを止めると稼働報告が届かない旨の通知が発生します。

~~~sh
systemctl --user disable --now ohatsui-health.timer
~~~
