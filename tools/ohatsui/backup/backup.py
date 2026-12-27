"""Encrypted, local Ohatsui snapshots. Cloudflare is never a restore destination."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile

from cloud import require
from snapshot import capture, digest, verify

DATA = Path.home() / '.local/share/ohatsui-backup'
PASSWORD = Path.home() / '.config/ochoco-portfolio-page/backup-password'
TAG = 'ohatsui-v1'
KEEP = ['--keep-last', '8', '--keep-daily', '14', '--keep-weekly', '8', '--keep-monthly', '6']


class Repository:
    def __init__(self, data=DATA, password=PASSWORD):
        self.data = data
        self.repo = data / 'repository'
        self.password = password

    def restic(self, *args, cwd=None):
        require(self.password.is_file() and not self.password.is_symlink()
                and self.password.stat().st_mode & 0o077 == 0, 'Missing or insecure password file')
        # Do not inherit someone else's RESTIC_* hooks, include rules or remotes.
        env = {'PATH': os.environ['PATH'], 'HOME': str(Path.home()), 'GOMAXPROCS': '2'}
        result = subprocess.run(['restic', '--no-cache', '--json', '-r', str(self.repo),
                                 '--password-file', str(self.password), *args],
                                cwd=cwd, env=env, capture_output=True, timeout=1800)
        if result.returncode:
            raise RuntimeError('restic ' + args[0] + ' failed, exit ' + str(result.returncode))
        return result.stdout

    def init(self):
        require(not self.password.exists() and not self.repo.exists(), 'Refusing to replace a repo or password')
        self.password.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with self.password.open('x') as f:
            os.fchmod(f.fileno(), 0o600)
            print(secrets.token_urlsafe(48), file=f)
            f.flush()
            os.fsync(f.fileno())
        self.restic('init', '--repository-version', '2')

    @contextmanager
    def locked(self):
        self.data.mkdir(mode=0o700, parents=True, exist_ok=True)
        require(not self.data.is_symlink() and self.data.stat().st_mode & 0o077 == 0,
                'Insecure backup directory')
        with (self.data / '.lock').open('a') as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def snapshots(self):
        entries = json.loads(self.restic('snapshots', '--tag', TAG))
        return sorted(entries, key=lambda item: item['time'])

    def restore(self, snapshot, target):
        require(snapshot == 'latest' or re.fullmatch('[0-9a-f]{8,64}', snapshot), 'Invalid snapshot ID')
        target.mkdir(mode=0o700, parents=True, exist_ok=False)
        self.restic('restore', snapshot, '--target', str(target), '--verify', '--tag', TAG)
        return verify(target)

    def backup(self, temp):
        previous = self.snapshots()
        # The user runtime filesystem has limited space. Release the source
        # staging tree before extracting a second full copy for verification.
        temp.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=temp) as workspace:
            stage = Path(workspace) / 'data'
            if previous:
                self.restore(previous[-1]['id'], stage)
            else:
                stage.mkdir()
            counts = capture(stage)
            index_hash = digest(stage / 'snapshot.json')
            require(shutil.disk_usage(self.data).free > counts['bytes'] + 1024**3, 'Low backup disk space')
            output = self.restic('backup', '--tag', TAG, '--host', 'ohatsui', '--force',
                                 'tweets.sqlite', 'snapshot.json', 'r2', cwd=stage)
        summary = json.loads(output.splitlines()[-1])
        require(summary.get('message_type') == 'summary' and summary.get('snapshot_id'),
                'No new restic snapshot')
        saved = summary['snapshot_id']
        # Check an independent extraction. A second successful read of the source
        # would say nothing about the recoverability of the encrypted archive.
        target = temp / 'drill'
        require(self.restore(saved, target) == counts and digest(target / 'snapshot.json') == index_hash,
                'Restore drill mismatch')
        receipt = dict(verified_utc=datetime.now(timezone.utc).isoformat(), snapshot=saved, **counts)
        record = self.data / 'verified.json'
        temp_record = record.with_suffix('.new')
        temp_record.write_text(json.dumps(receipt) + '\n')
        temp_record.replace(record)
        print('Verified restore:', json.dumps(receipt), flush=True)
        if len(previous) >= 8 and not counts['uncached_posts']:
            # This is a dedicated local repository. Never expire remote objects.
            self.restic('forget', '--tag', TAG, '--host', 'ohatsui', '--group-by', 'host,tags',
                        *KEEP, '--prune')
        return receipt


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='cmd', required=True)
    for name in ('init', 'run', 'list', 'check'):
        commands.add_parser(name)
    recover = commands.add_parser('restore')
    recover.add_argument('target', type=Path, help='New directory for local extraction')
    recover.add_argument('--snapshot', default='latest')
    args = parser.parse_args()
    store = Repository()
    with store.locked():
        if args.cmd == 'init':
            store.init()
        elif args.cmd == 'list':
            for item in store.snapshots():
                print(item['time'], item['short_id'])
        elif args.cmd == 'restore':
            print('Verified:', store.restore(args.snapshot, args.target.absolute()))
        elif args.cmd == 'check':
            store.restic('check', '--read-data')
            print('Encrypted archive passed restic check --read-data')
        elif args.cmd == 'run':
            config = json.loads((store.data / 'source.json').read_text())
            os.environ['DB_ID'] = config['database']
            os.environ['CLOUDFLARE_ACCOUNT_ID'] = config['account']
            with tempfile.TemporaryDirectory(dir=os.environ.get('RUNTIME_DIRECTORY', '/dev/shm')) as tmp:
                store.backup(Path(tmp))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        # Do not send R2 keys, SQL text, account identifiers or CLI responses to journald.
        safe = str(error) if type(error) in (ValueError, RuntimeError) else type(error).__name__
        print('Ohatsui backup failed:', safe, file=sys.stderr)
        sys.exit(1)
