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
