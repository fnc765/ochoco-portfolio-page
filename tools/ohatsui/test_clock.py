"""Offline tests for timer selection, GitHub job history and the local dispatch log."""
from datetime import datetime, timedelta, timezone
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

from clock_slots import JST, WORKFLOWS, decide, latest_slot, stamp
from dispatch import dispatch, tick


def at(hour, minute=0):
    return datetime(2026, 12, 27, hour, minute, tzinfo=JST)


def history(jobs=(), event='workflow_dispatch'):
    def read(path):
        if path.startswith('workflows/'):
            return {'total_count': 2, 'workflow_runs': [
                {'id': 1, 'event': event, 'status': 'completed'},
                {'id': 2, 'event': 'workflow_dispatch', 'status': 'in_progress'},
            ]}
        if path.startswith('runs/1/jobs?filter=all'):
            return {'total_count': len(jobs), 'jobs': jobs}
        raise AssertionError(path)
    return read


class ClockTests(unittest.TestCase):
    def setUp(self):
        capture = patch('sys.stdout', new=io.StringIO())
        capture.start()
        self.addCleanup(capture.stop)

    def test_jst_windows(self):
        self.assertEqual(latest_slot('check', at(11).astimezone(timezone.utc)), at(11))
        self.assertIsNone(latest_slot('check', at(10, 59)))
        self.assertEqual(latest_slot('check', at(23, 59)), at(11))
        self.assertIsNone(latest_slot('refresh', at(5, 59)))
        self.assertIsNone(latest_slot('prune', at(6, 9)))
        self.assertEqual(latest_slot('refresh', at(6)), at(6))
        self.assertEqual(latest_slot('prune', at(6, 10)), at(6, 10))
        self.assertEqual(latest_slot('prune', at(7, 9)), at(6, 10))
        self.assertEqual(latest_slot('prune', at(23, 59)), at(23, 10))
        for role in WORKFLOWS:
            self.assertIsNone(latest_slot(role, at(0)))

    def test_late_backup_uses_current_slot(self):
        self.assertEqual(decide('refresh', 'schedule', '', False, at(15, 55), 2, history()),
                         'refresh 2026-12-27T15:00 JST')
        self.assertEqual(decide('check', 'schedule', '', False, at(17, 1), 2, history()),
                         'check 2026-12-27T11:00 JST')
        self.assertEqual(decide('check', 'schedule', '', False, at(1), 2, self.fail), '')
        for bad in ['2026-12-26T11:00', '2026-12-27T10:00', 'bad\nlabel=oops']:
            self.assertEqual(decide('check', 'workflow_dispatch', bad, False, at(11), 2, self.fail), '')

    def test_both_orders_and_uncertain_side_effects(self):
        label = 'check 2026-12-27T11:00 JST'
        for result in ['success', 'failure', 'cancelled', None]:
            jobs = [{'name': label, 'conclusion': result}]
            self.assertEqual(decide('check', 'schedule', '', False, at(17), 2, history(jobs)), '')
            self.assertEqual(decide('check', 'workflow_dispatch', stamp(at(11)), False,
                                    at(11, 20), 2, history(jobs, 'schedule')), '')
        self.assertEqual(decide('check', 'schedule', '', False, at(17), 2,
                                history([{'name': label, 'conclusion': 'skipped'}])), label)

    def test_manual_and_dry_run_are_separate(self):
        slot = stamp(at(9, 10))
        manual = decide('prune', 'workflow_dispatch', '', True, at(0), 2, self.fail)
        dry = decide('prune', 'workflow_dispatch', slot, True, at(9, 11), 2, history())
        jobs = [{'name': name, 'conclusion': 'success'} for name in [manual, dry]]
        self.assertEqual(decide('prune', 'schedule', '', False, at(9, 27), 2, history(jobs)),
                         'prune ' + slot + ' JST')
        self.assertEqual(decide('prune', 'workflow_dispatch', slot, True, at(9, 12), 2, history(jobs)), '')

    def test_incomplete_history_fails_closed(self):
        with self.assertRaises(RuntimeError):
            decide('check', 'schedule', '', False, at(12), 1, lambda _: dict(total_count=100, workflow_runs=[]))
        with self.assertRaises(subprocess.TimeoutExpired):
            decide('check', 'schedule', '', False, at(12), 1, Mock(side_effect=subprocess.TimeoutExpired('gh', 25)))

    def test_one_day_and_repeated_ticks(self):
        with tempfile.TemporaryDirectory() as tmp:
            send = Mock()
            for h in range(24):
                for m in [0, 10]:
                    for _ in range(2):
                        self.assertTrue(tick(at(h, m), Path(tmp), send=send))
            self.assertEqual(send.call_count, 37)
            self.assertEqual(sum(c.args[0] == 'check' for c in send.call_args_list), 1)
            send.assert_any_call('check', '2026-12-27T11:00', False)
            send.assert_any_call('prune', '2026-12-27T23:10', False)

    def test_retry_only_failed_dispatch_and_no_replay(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            send = Mock(side_effect=[subprocess.TimeoutExpired('gh', 25), None, None, None])
            tick(at(8), path, initialize=True, send=send)
            tick(at(8), path, send=send)
            send.assert_not_called()
            with patch('sys.stderr', new=io.StringIO()):
                self.assertFalse(tick(at(15, 22), path, send=send))
            self.assertTrue(tick(at(15, 23), path, send=send))
            self.assertEqual([c.args[0] for c in send.call_args_list], ['refresh', 'prune', 'check', 'refresh'])
            self.assertEqual((path / 'refresh').read_text(), '2026-12-27T15:00')
            self.assertTrue(tick(at(16, 42), path, dry_run=True, send=Mock()))
            self.assertEqual((path / 'refresh').read_text(), '2026-12-27T15:00')
            self.assertTrue(tick(at(6) + timedelta(days=1), path, send=Mock()))
            self.assertEqual((path / 'refresh').read_text(), '2026-12-28T06:00')

    def test_dispatch_pins_main_and_sends_no_app_credentials(self):
        with patch('dispatch.subprocess.run') as run:
            dispatch('prune', stamp(at(6, 10)), True)
            args = run.call_args.args[0]
            self.assertIn('repos/fnc765/ochoco-portfolio-page/actions/workflows/prune-posted-candidates.yml/dispatches', args)
            self.assertEqual(json.loads(run.call_args.kwargs['input']), {
                'ref': 'main', 'inputs': {'scheduled_for': '2026-12-27T06:10', 'dry_run': 'true'}})


if __name__ == '__main__':
    unittest.main()
