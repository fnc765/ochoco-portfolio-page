"""Entirely offline fixtures. Never dispatch work or send a real notification."""
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import yaml

import health
import heartbeat
from clock_slots import JST, REPO, WORKFLOWS, stamp


def at(hour, minute=0):
    return datetime(2026, 12, 28, hour, minute, tzinfo=JST)


GOOD = {'clock_ok': True, 'backup_ok': True}


class Runs:
    def __init__(self):
        self.jobs = {role: [] for role in WORKFLOWS}

    def add(self, role, slot, conclusion='success', suffix=''):
        self.jobs[role].append(dict(name=f'{role} {stamp(slot)} JST' + suffix, conclusion=conclusion))

    def __call__(self, path):
        for index, (role, filename) in enumerate(WORKFLOWS.items(), 1):
            if path.startswith('workflows/' + filename + '/runs?branch=main&'):
                return dict(total_count=1, workflow_runs=[dict(id=index, event='workflow_dispatch')])
            if path.startswith(f'runs/{index}/jobs?filter=all'):
                jobs = self.jobs[role]
                return dict(total_count=len(jobs), jobs=jobs)
        raise AssertionError(path)


class HealthTests(unittest.TestCase):
    def test_repeat_failure_then_recovery(self):
        runs = Runs()
        runs.add('refresh', at(6), 'failure')
        runs.add('refresh', at(6), 'skipped')
        runs.add('refresh', at(6), suffix=' (dry run)')
        runs.add('prune', at(6, 10))
        state, notices = health.assess({}, at(6, 14), GOOD, runs)
        self.assertEqual(state['active'], ['refresh'])
        self.assertIn('/actions/runs/1>', notices[0])
        self.assertEqual(health.assess(state, at(6, 44), GOOD, runs)[1], [])
        runs.add('refresh', at(7), 'cancelled')
        state, notices = health.assess(state, at(7, 14), GOOD, runs)
        self.assertEqual(notices, [])
        runs.add('prune', at(7, 10))
        runs.add('refresh', at(8))
        state, notices = health.assess(state, at(8, 14), GOOD, runs)
        self.assertEqual(state['active'], [])
        self.assertEqual(len(notices), 1)
        self.assertIn('復旧', notices[0])

    def test_dry_manual_and_skipped_are_not_success(self):
        runs = Runs()
        runs.add('refresh', at(6), 'skipped')
        runs.add('refresh', at(6), suffix=' (dry run)')
        runs.jobs['refresh'].append(dict(name='refresh (manual)', conclusion='success'))
        runs.add('prune', at(6, 10), None)
        state, notices = health.assess({}, at(6, 29), GOOD, runs)
        self.assertEqual(notices, [])
        state, notices = health.assess(state, at(6, 30), GOOD, runs)
        self.assertEqual(state['active'], ['refresh'])
        self.assertIn('30分', notices[0])
        runs.add('refresh', at(6))
        state, notices = health.assess(state, at(6, 44), GOOD, runs)
        self.assertEqual(len(notices), 2)
        self.assertEqual(state['active'], ['prune'])
        self.assertIn('/actions/runs/2>', notices[1])

    def test_missing_daily_check_and_midnight(self):
        runs = Runs()
        runs.add('refresh', at(11))
        runs.add('prune', at(11, 10))
        runs.add('check', at(11), suffix=' (dry run)')
        state, _ = health.assess({}, at(11, 44), GOOD, runs)
        self.assertEqual(state['active'], ['check'])
        runs.add('check', at(11))
        self.assertEqual(health.assess(state, at(11, 45), GOOD, runs)[0]['active'], [])
        yesterday = at(23) - timedelta(days=1)
        runs.add('refresh', yesterday)
        self.assertEqual(health.assess({}, at(0, 4), GOOD, runs)[0]['active'], ['prune'])
        self.assertEqual(health.assess({}, at(4), GOOD, runs)[0]['active'], [])

    def test_timer_backup_and_independent_silence(self):
        state, changes = health.assess({}, at(1), GOOD, Runs())
        self.assertEqual(changes, [])
        self.assertEqual(health.assess(state, at(2, 14), None, Runs())[1], [])
        state, changes = health.assess(state, at(2, 15), None, Runs())
        self.assertEqual(state['active'], ['heartbeat'])
        self.assertEqual(health.assess(state, at(2, 45), None, Runs())[1], [])
        bad = dict(clock_ok=False, backup_ok=False)
        state, changes = health.assess(state, at(3), bad, Runs())
        self.assertEqual(state['active'], ['backup', 'clock'])
        self.assertEqual(len(changes), 3)
        self.assertEqual(health.assess(state, at(3, 30), None, Runs())[1], [])
        self.assertEqual(len(health.assess(state, at(3, 44), GOOD, Runs())[1]), 2)

    def test_history_errors_do_not_mimic_missing_slots(self):
        def broken(_):
            raise subprocess.TimeoutExpired('fixture-secret', 1)
        state, changes = health.assess({}, at(6, 44), GOOD, broken)
        self.assertEqual(state['active'], ['history'])
        self.assertNotIn('fixture-secret', json.dumps(changes))
        self.assertEqual(health.assess(state, at(6, 45), GOOD, broken)[1], [])
        runs = Runs()
        state, changes = health.assess(state, at(6, 46), GOOD, runs)
        self.assertEqual(state['active'], ['prune', 'refresh'])

    @patch('heartbeat.unit_ok', return_value=True)
    def test_local_health_only_sends_booleans(self, unit):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            flags = lambda: heartbeat.report(at(6, 14), home, True)['inputs']
            self.assertFalse(flags()['backup_ok'])
            self.assertFalse(flags()['clock_ok'])
            receipt = home / '.local/share/ohatsui-backup/verified.json'
            receipt.parent.mkdir(parents=True)
            receipt.write_text(json.dumps(dict(verified_utc=at(6).isoformat(), private='fixture')))
            clock = home / '.local/state/ohatsui-clock/refresh'
            clock.parent.mkdir(parents=True)
            clock.write_text(stamp(at(6)))
            self.assertEqual(flags(), dict(GOOD, dry_run=True, from_timer=True))
            receipt.write_text(json.dumps(dict(verified_utc=(at(6)-timedelta(hours=8)).isoformat())))
            self.assertFalse(flags()['backup_ok'])
            unit.return_value = False
            self.assertFalse(flags()['clock_ok'])

    def test_no_secret_on_investigation_and_no_ack_on_delivery_failure(self):
        file = Path(__file__).resolve().parents[2] / '.github/workflows/ohatsui-health.yml'
        flow = yaml.load(file.read_text(), Loader=yaml.BaseLoader)
        self.assertEqual(flow['permissions'], {'actions': 'read', 'contents': 'read'})
        self.assertEqual(flow['on']['workflow_dispatch']['inputs']['dry_run']['default'], 'true')
        job = flow['jobs']['monitor']
        self.assertIn("github.ref == 'refs/heads/main'", job['if'])
        self.assertNotIn('environment', job)
        *inspect, notify, save = job['steps']
        self.assertNotIn('secrets.', str(inspect))
        self.assertEqual(list(notify['env']), ['DISCORD_WEBHOOK_URL'])
        self.assertIn('!inputs.dry_run', notify['if'])
        self.assertIn('!inputs.dry_run', save['if'])
        self.assertIn('success()', save['if'])
        payload = health.payload(['🔴 失敗'] * 600, at(11))
        self.assertLess(len(payload['content']), 2000)
        self.assertEqual(payload['allowed_mentions']['parse'], [])
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, 'ohatsui-notice.json').write_text(json.dumps(payload))
            stub = '''curl() {
              [[ "$*" == *wait=true* && "$*" == *ohatsui-notice.json* ]] || return 1
              printf '%s' "$CODE"
            }
            '''
            for code in ('200', '403', '429', '503', '000'):
                result = subprocess.run(['bash', '-ec', stub + notify['run']], capture_output=True,
                    env={'PATH': os.defpath, 'CODE': code, 'RUNNER_TEMP': tmp,
                         'DISCORD_WEBHOOK_URL': 'https://example.invalid/fixture-secret'})
                self.assertEqual(result.returncode == 0, code == '200')
                self.assertNotIn(b'fixture-secret', result.stdout + result.stderr)


if __name__ == '__main__':
    unittest.main()
