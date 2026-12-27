#!/bin/sh
# Install locally. An encrypted repository is initialized only on first setup.
set -eu
umask 077
cd "$(dirname "$0")"
lib="$HOME/.local/lib/ohatsui-backup"
units="$HOME/.config/systemd/user"
export PATH="$lib:$HOME/.npm-global/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
command -v restic >/dev/null
command -v cf >/dev/null
systemd-analyze --user verify ohatsui-backup.timer ohatsui-backup.service
mkdir -p "$lib" "$units"
for file in cloud.py snapshot.py backup.py; do
    install -m 600 "$file" "$lib/$file.next"
    mv -f "$lib/$file.next" "$lib/$file"
done
for file in ohatsui-backup.service ohatsui-backup.timer; do
    install -m 600 "$file" "$units/$file.next"
    mv -f "$units/$file.next" "$units/$file"
done
cd "$lib"
/usr/bin/python3 -B -E -s - <<'PY'
import json
import os
import subprocess
from backup import Repository
from cloud import check_bindings


def variable(path):
    return subprocess.check_output(['gh', 'api', 'repos/fnc765/ochoco-portfolio-page/' + path,
                                    '--jq', '.value'], text=True).strip()


store = Repository()
with store.locked():
    config = store.data / 'source.json'
    if config.exists():
        source = json.loads(config.read_text())
    else:
        source = dict(account=variable('actions/variables/CF_ACCOUNT_ID'),
                      database=variable('environments/production/variables/CF_D1_DATABASE_ID'))
    os.environ.update(CLOUDFLARE_ACCOUNT_ID=source['account'], DB_ID=source['database'])
    check_bindings()
    if not store.repo.exists() and not store.password.exists():
        store.init()
    store.snapshots()
    if not config.exists():
        with config.open('x') as f:
            json.dump(source, f)
PY
systemctl --user daemon-reload
systemctl --user enable ohatsui-backup.timer
systemctl --user restart ohatsui-backup.timer
systemctl --user list-timers --all ohatsui-backup.timer
