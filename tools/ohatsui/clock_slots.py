"""One automatic run per JST slot. The GitHub workflow serializes each role."""
from datetime import datetime, timedelta, timezone
import json
import os
import subprocess
from urllib.parse import urlencode

JST = timezone(timedelta(hours=9))
REPO = 'fnc765/ochoco-portfolio-page'
WORKFLOWS = {
    'refresh': 'refresh-today-tweets.yml',
    'prune': 'prune-posted-candidates.yml',
    'check': 'check-ohatsui-today.yml',
}


def latest_slot(role, now):
    """Coalesce late ticks. Never run yesterday's check or replay a backlog."""
    now = now.astimezone(JST)
    if role == 'check':
        return now.replace(hour=11, minute=0, second=0, microsecond=0) if now.hour >= 11 else None
    minute = {'refresh': 0, 'prune': 10}[role]
    slot = now.replace(minute=minute, second=0, microsecond=0)
    if slot > now:
        slot -= timedelta(hours=1)
    return slot if slot.date() == now.date() and slot.hour >= 6 else None


def stamp(slot):
    return slot.strftime('%Y-%m-%dT%H:%M')


def github(path):
    return json.loads(subprocess.check_output(
        ['gh', 'api', 'repos/' + REPO + '/actions/' + path], timeout=25))


def claimed(role, slot, label, current_id, read):
    # Look at actual jobs, including failed attempts. A failure after a webhook
    # or a delete does not prove that the external side effect never happened.
    since = (slot - timedelta(minutes=5)).astimezone(timezone.utc)
    query = urlencode(dict(branch='main', created='>=' + since.strftime('%Y-%m-%dT%H:%M:%SZ'), per_page=100))
    runs = read('workflows/' + WORKFLOWS[role] + '/runs?' + query)
    if runs['total_count'] > len(runs['workflow_runs']):
        raise RuntimeError('Cannot safely check the entire slot history')
    for run in runs['workflow_runs']:
        if run['id'] == current_id or run['event'] not in ('schedule', 'workflow_dispatch'):
            continue
        if run['status'] in ('queued', 'pending', 'requested', 'waiting'):
            continue
        history = read('runs/' + str(run['id']) + '/jobs?filter=all&per_page=100')
        if history['total_count'] > len(history['jobs']):
            raise RuntimeError('Cannot safely check all job attempts')
        if any(job['name'] == label and job['conclusion'] != 'skipped' for job in history['jobs']):
            return True
    return False


def decide(role, event, requested, dry_run, now, current_id, read=github):
    if role not in WORKFLOWS or event not in ('schedule', 'workflow_dispatch'):
        raise ValueError('Unexpected timer source or role')
    if event == 'workflow_dispatch' and not requested:
        return role + (' (manual dry run)' if dry_run else ' (manual)')
    slot = latest_slot(role, now)
    if not slot or (requested and requested != stamp(slot)):
        print('Outside the active slot. Skipping stale or early tick.')
        return ''
    label = role + ' ' + stamp(slot) + ' JST' + (' (dry run)' if dry_run else '')
    if claimed(role, slot, label, current_id, read):
        print('Already handled: ' + label)
        return ''
    print('Due: ' + label + ', delay in seconds: ' + str(int((now - slot).total_seconds())))
    return label


if __name__ == '__main__':
    env = os.environ
    if env['GITHUB_REPOSITORY'] != REPO or env['GITHUB_REF'] != 'refs/heads/main':
        raise SystemExit('Unexpected repository or branch')
    result = decide(env['ROLE'], env['GITHUB_EVENT_NAME'], env.get('SCHEDULED_FOR', ''),
                    env.get('DRY_RUN') == 'true', datetime.now(JST), int(env['GITHUB_RUN_ID']))
    with open(env['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
        print('label=' + result, file=output)
