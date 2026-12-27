"""Run the scheduled shell steps with a fixture curl and no credentials or network."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

import yaml

WORKFLOWS = Path(__file__).resolve().parents[2] / '.github/workflows'


def workflow(name):
    return yaml.load((WORKFLOWS / f'{name}.yml').read_text(), Loader=yaml.BaseLoader)


class WorkflowTests(unittest.TestCase):
    def test_release_scope(self):
        release = workflow('deploy-cloudflare-pages')
        self.assertEqual(release['on']['push']['branches'], ['main'])
        deploy = release['jobs']['deploy']
        self.assertEqual(deploy['if'], "github.ref == 'refs/heads/main'")
        self.assertEqual(deploy['environment'], 'production')
        self.assertEqual(deploy['concurrency']['cancel-in-progress'], 'false')
        self.assertNotIn('COLLECT_SECRET', str(release))
        self.assertNotIn('secrets.', str(workflow('portfolio-checks')))
        for name in ['check-ohatsui-today', 'refresh-today-tweets', 'prune-posted-candidates']:
            config = workflow(name)
            role, = config['jobs'].keys() - {'slot'}
            job = config['jobs'][role]
            gate = config['jobs']['slot']
            self.assertEqual(gate['uses'], './.github/workflows/ohatsui-slot.yml')
            self.assertEqual(gate['permissions'], {'actions': 'read', 'contents': 'read'})
            self.assertEqual(gate['with']['role'], role)
            self.assertNotIn('secrets', gate)
            self.assertEqual(config['concurrency'], {'group': name, 'cancel-in-progress': 'false'})
            self.assertEqual(job['needs'], 'slot')
            self.assertIn('needs.slot.outputs.label', job['name'])
            self.assertIn("needs.slot.outputs.label != ''", job['if'])
            self.assertIn("github.run_attempt == '1'", job['if'])
            self.assertEqual(config['on']['workflow_dispatch']['inputs']['scheduled_for']['default'], '')
            key = 'OHATSUI_' + role.upper() + '_SECRET'
            self.assertEqual(job['environment'], {'name': 'ohatsui-' + role, 'deployment': 'false'})
            self.assertEqual(config['on']['workflow_dispatch']['inputs']['dry_run']['type'], 'boolean')
            self.assertNotIn('COLLECT_SECRET', str(config))
            refs = [value for step in job['steps'] for value in step.get('env', {}).values()
                    if 'secrets.' in value and 'DISCORD_WEBHOOK_URL' not in value]
            self.assertEqual(refs, ['$' + '{{ secrets.' + key + ' }}'])
            if role == 'check':
                self.assertIn('!inputs.dry_run', job['steps'][1]['if'])
            self.assertIn("github.ref == 'refs/heads/main'", job['if'])
        gate = workflow('ohatsui-slot')
        self.assertNotIn('secrets.', str(gate))
        self.assertNotIn('environment', gate['jobs']['slot'])
        self.assertEqual(gate['jobs']['slot']['if'], "github.ref == 'refs/heads/main'")

    def shell(self, name, body, status=200, step=0, success=True, dry_run=False):
        jobs = workflow(name)['jobs']
        role, = jobs.keys() - {'slot'}
        job = jobs[role]
        script = job['steps'][step]['run']
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / 'output'
            # A shell function prevents the steps from making actual HTTP requests.
            stub = """
            curl() {
              if [ "$1" = "-q" ]; then
                read -r line
                test "$line" = "Authorization: Bearer fixture-key"
                if [ "$DRY_RUN" = true ]; then
                  [[ "$*" == *refresh-today?dry_run=true ]]
                fi
              fi
              while [ "$#" -gt 0 ]; do
                case "$1" in
                  -o) printf '%s' "$REPLY_BODY" > "$2"; shift ;;
                  -d) printf '%s' "$2" > payload; shift ;;
                esac
                shift
              done
              printf '%s' "$REPLY_STATUS"
            }
            """
            result = subprocess.run(['bash', '-ec', stub + script], cwd=temp, timeout=10,
                env={'PATH': os.defpath, 'GITHUB_OUTPUT': str(output), 'DRY_RUN': str(dry_run).lower(),
                     'OHATSUI_' + role.upper() + '_SECRET': 'fixture-key',
                     'REPLY_BODY': json.dumps(body), 'REPLY_STATUS': str(status),
                     'TODAY': '2026-12-25', 'DISCORD_WEBHOOK_URL': 'https://example.invalid'},
                capture_output=True, text=True)
            self.assertEqual(result.returncode == 0, success, result.stderr)
            for private in ['fixture-key', 'fixture-body']:
                self.assertNotIn(private, result.stdout + result.stderr)
            if (Path(temp) / 'payload').exists():
                return json.loads((Path(temp) / 'payload').read_text())
            return output.read_text() if output.exists() else ''

    def test_no_notification_for_errors_or_stale_data(self):
        name = 'check-ohatsui-today'
        today = datetime.now(ZoneInfo('Asia/Tokyo')).date().isoformat()
        missing = ['ohachoco', 'konchoco', 'konbanchoco']
        empty = dict(date=today, found=False, tweet_count=0, types_found=[], types_missing=missing)
        self.assertEqual(self.shell(name, empty), f'found=false\ntoday={today}\n')
        present = dict(empty, found=True, tweet_count=1, types_found=missing[:1], types_missing=missing[1:])
        self.assertEqual(self.shell(name, present), f'found=true\ntoday={today}\n')
        for body in [dict(empty, date='2000-01-01'), dict(empty, found=True), dict(empty, types_missing=[]),
                     dict(empty, tweet_count='fixture-body'), {'error': 'fixture-body'}]:
            self.assertEqual(self.shell(name, body, success=False), '')
        self.assertEqual(self.shell(name, empty, status=503, success=False), '')
        self.assertIn('2026-12-25', self.shell(name, {}, status=204, step=1)['content'])
        self.shell(name, {}, status=403, step=1, success=False)

    def test_refresh_is_checked_without_logging_posts(self):
        name = 'refresh-today-tweets'
        self.shell(name, {'updated': []})
        self.shell(name, {'updated': [], 'dry_run': True}, dry_run=True)
        self.shell(name, {'updated': []}, dry_run=True, success=False)
        self.shell(name, {'updated': [{'text': 'fixture-body'}]})
        self.shell(name, {'updated': 'fixture-body'}, success=False)
        self.shell(name, {'error': 'fixture-body'}, status=401, success=False)


if __name__ == '__main__':
    unittest.main()
