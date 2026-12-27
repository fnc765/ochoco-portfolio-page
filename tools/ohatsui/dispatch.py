"""Dispatch on the user's clock using the local GitHub CLI login only."""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import subprocess
import sys

from clock_slots import JST, REPO, WORKFLOWS, latest_slot, stamp


def dispatch(role, scheduled_for, dry_run):
    payload = {'ref': 'main', 'inputs': {'scheduled_for': scheduled_for,
                                        'dry_run': 'true' if dry_run else 'false'}}
    path = 'repos/' + REPO + '/actions/workflows/' + WORKFLOWS[role] + '/dispatches'
    subprocess.run(['/usr/bin/gh', 'api', '--hostname', 'github.com', path,
                    '--method', 'POST', '--input', '-'], input=json.dumps(payload),
                   text=True, stdout=subprocess.DEVNULL, timeout=25, check=True)


def tick(now, directory, *, initialize=False, dry_run=False, send=dispatch):
    success = True
    for role in WORKFLOWS:
        slot = latest_slot(role, now)
        if slot is None:
            continue
        scheduled_for = stamp(slot)
        file = directory / role
        if not dry_run and file.exists() and file.read_text().strip() >= scheduled_for:
            continue
        # Set the cutover boundary once. An upgrade must not hide a missed run.
        if initialize:
            if not file.exists():
                file.write_text(scheduled_for)
            continue
        try:
            send(role, scheduled_for, dry_run)
        except (OSError, subprocess.SubprocessError):
            print('Dispatch failed:', role, scheduled_for, file=sys.stderr)
            success = False
            continue
        print('Dispatched:', role, scheduled_for, 'JST', '(dry run)' if dry_run else '')
        if not dry_run:
            temp = file.with_suffix('.next')
            temp.write_text(scheduled_for)
            temp.replace(file)
    return success


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--initialize', action='store_true')
    modes.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    # StateDirectory is created and protected by systemd. No tokens are written.
    state = Path(os.environ['STATE_DIRECTORY'])
    if not tick(datetime.now(JST), state, initialize=args.initialize, dry_run=args.dry_run):
        sys.exit(1)
