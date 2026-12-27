"""Report timer health without sending local paths, logs or backup contents."""
import argparse
from datetime import datetime, timedelta
import json
from pathlib import Path
import subprocess

from clock_slots import JST, REPO, WORKFLOWS, latest_slot, stamp


def unit_ok(unit):
    return subprocess.run(
        ['systemctl', '--user', 'is-active', '--quiet', unit + '.timer'], timeout=5,
    ).returncode == 0 and subprocess.check_output(
        ['systemctl', '--user', 'show', '--property=Result', '--value', unit + '.service'],
        text=True, timeout=5,
    ).strip() == 'success'


def check_clock(now, home):
    if not unit_ok('ohatsui-clock'):
        return False
    for role in WORKFLOWS:
        slot = latest_slot(role, now - timedelta(minutes=8))
        if slot and (home / '.local/state/ohatsui-clock' / role).read_text().strip() < stamp(slot):
            return False
    return True


def check_backup(now, home):
    if not unit_ok('ohatsui-backup'):
        return False
    receipt = json.loads((home / '.local/share/ohatsui-backup/verified.json').read_text())
    age = now - datetime.fromisoformat(receipt['verified_utc'])
    return timedelta(0) <= age <= timedelta(hours=7, minutes=30)


def inspect(check, now, home):
    try:
        return check(now, home)
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError):
        return False


def report(now, home, dry_run):
    return {'ref': 'main', 'inputs': {
        'dry_run': dry_run, 'from_timer': True,
        'clock_ok': inspect(check_clock, now, home),
        'backup_ok': inspect(check_backup, now, home),
    }}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--dry-run', action='store_true', help='check on GitHub without alerting or saving state')
    parser.add_argument('--local', action='store_true', help='print checks locally without dispatch')
    args = parser.parse_args()
    payload = report(datetime.now(JST), Path.home(), args.dry_run)
    if args.local:
        print(json.dumps(payload['inputs']))
    else:
        path = 'repos/' + REPO + '/actions/workflows/ohatsui-health.yml/dispatches'
        subprocess.run(['/usr/bin/gh', 'api', '--hostname', 'github.com', path,
                        '--method', 'POST', '--input', '-'], input=json.dumps(payload),
                       text=True, stdout=subprocess.DEVNULL, timeout=25, check=True)
