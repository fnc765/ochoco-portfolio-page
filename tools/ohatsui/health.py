"""Check actual main jobs, not workflow conclusions (a duplicate can succeed)."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
from urllib.parse import urlencode

from clock_slots import JST, REPO, WORKFLOWS, github, latest_slot, stamp

GRACE = timedelta(minutes=30)
SILENCE = timedelta(minutes=75)
LABELS = {
    'clock': '定期実行タイマー',
    'backup': 'バックアップ',
    'heartbeat': 'PCからの稼働報告',
    'refresh': '反応数の更新',
    'prune': '投稿済み候補の整理',
    'check': '11時の投稿確認',
    'history': 'GitHubの実行履歴の取得',
}


def expected(role, now, since):
    """On a delayed watchdog run, also check missed hours across JST midnight."""
    slots = set()
    for offset in range(25):
        # Probe the end of each hour, including yesterday's 23:10 at 00:05.
        slot = latest_slot(role, now.replace(minute=59) - timedelta(hours=offset))
        if slot and since <= slot <= now:
            slots.add(slot)
    return sorted(slots)


def results(role, slots, read):
    labels = {f'{role} {stamp(slot)} JST': slot for slot in slots}
    since = (slots[0] - timedelta(minutes=5)).astimezone(timezone.utc)
    query = urlencode(dict(branch='main', created='>=' + since.strftime('%Y-%m-%dT%H:%M:%SZ'), per_page=100))
    runs = read('workflows/' + WORKFLOWS[role] + '/runs?' + query)
    if runs['total_count'] > len(runs['workflow_runs']):
        raise ValueError('Incomplete workflow history')
    found = {}
    for run in runs['workflow_runs']:
        if run['event'] not in ('schedule', 'workflow_dispatch'):
            continue
        ident = int(run['id'])
        history = read(f'runs/{ident}/jobs?filter=all&per_page=100')
        if history['total_count'] > len(history['jobs']):
            raise ValueError('Incomplete job history')
        for job in history['jobs']:
            slot = labels.get(job['name'])
            if slot and job['conclusion'] != 'skipped':
                found[slot] = (job['conclusion'], ident)
    return found


def assess(previous, now, timer=None, read=github):
    active = set(previous.get('active', [])) & LABELS.keys()
    changes = []
    cursors = dict(previous.get('cursors', {}))
    last = previous.get('heartbeat', int(now.timestamp()))

    def record(key, problem='', link=''):
        if bool(problem) == (key in active):
            return
        if problem:
            active.add(key)
            changes.append(f'🔴 {LABELS[key]}　{problem}{link}')
        else:
            active.discard(key)
            changes.append(f'🟢 {LABELS[key]}　復旧')

    if timer is not None:
        last = int(now.timestamp())
        record('clock', '' if timer['clock_ok'] else '停止・起動失敗・送信遅れを確認してね')
        record('backup', '' if timer['backup_ok'] else 'タイマー、実行結果、復元検証の鮮度を確認してね')
    record('heartbeat', '75分以上届いていません' if now.timestamp() - last >= SILENCE.total_seconds() else '')

    unavailable = False
    for role in WORKFLOWS:
        # Don't replay old incidents on first install. Revisit absent jobs until
        # they finish, so a delayed fallback can resolve a missed slot.
        initial = int((now - timedelta(minutes=90)).timestamp())
        start = datetime.fromtimestamp(cursors.setdefault(role, initial), JST)
        slots = expected(role, now, max(start, now - timedelta(days=1)))
        if not slots:
            continue
        try:
            jobs = results(role, slots, read)
        except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError):
            unavailable = True
            continue
        for slot in slots:
            outcome, ident = jobs.get(slot, (None, None))
            when = slot.strftime('%m/%d %H:%M JST')
            link = f'  <https://github.com/{REPO}/actions/runs/{ident}>' if ident else ''
            if outcome is None:
                if now - slot >= GRACE:
                    record(role, when + '　30分経過しても完了を確認できません', link)
                    cursors[role] = int(slot.timestamp())
                continue
            record(role, '' if outcome == 'success' else when + '　失敗・中断。実行ログを確認してね', link)
            cursors[role] = int(slot.timestamp()) + 1
    record('history', '確認できません。対象処理の判定を保留しました' if unavailable else '')
    state = {'active': sorted(active), 'heartbeat': last, 'cursors': cursors}
    return state, changes


def payload(changes, now):
    title = '【おはついDB】定期処理の状況　' + now.strftime('%m/%d %H:%M JST')
    # Bound the message even after a day of alternating failures and successes.
    lines = list(changes)
    if len('\n'.join(lines)) > 1750:
        title += '（直近の変化のみ）'
        while len('\n'.join(lines)) > 1750:
            lines.pop(0)
    return {'content': '\n'.join([title, *lines]), 'allowed_mentions': {'parse': []}}


def main():
    env = os.environ
    if env['GITHUB_REPOSITORY'] != REPO or env['GITHUB_REF'] != 'refs/heads/main':
        raise SystemExit('Unexpected repository or branch')
    timer = None
    if env['FROM_TIMER'] == 'true':
        timer = dict(clock_ok=env['CLOCK_OK'] == 'true', backup_ok=env['BACKUP_OK'] == 'true')
    path = Path('.cache/ohatsui-health.json')
    previous = json.loads(path.read_text()) if path.exists() else {}
    now = datetime.now(JST)
    state, changes = assess(previous, now, timer)
    # Never read message text, run links or job names from the cache.
    if changes:
        message = Path(env['RUNNER_TEMP']) / 'ohatsui-notice.json'
        message.write_text(json.dumps(payload(changes, now)), encoding='utf-8')
    print(f'Health check: {len(changes)} transition(s), {len(state["active"])} active')
    with open(env['GITHUB_OUTPUT'], 'a') as out:
        print('notify=' + str(bool(changes)).lower(), file=out)
        print('changed=' + str(previous != state).lower(), file=out)
    if env['DRY_RUN'] != 'true' and previous != state:
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(state), encoding='utf-8')


if __name__ == '__main__':
    main()
