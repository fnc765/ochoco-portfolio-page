#!/bin/sh
# Keep this timer independent of the dispatch and backup timers.
set -eu
umask 077
cd "$(dirname "$0")"
lib="$HOME/.local/lib/ohatsui-health"
units="$HOME/.config/systemd/user"
/usr/bin/gh api --hostname github.com repos/fnc765/ochoco-portfolio-page/actions/workflows/ohatsui-health.yml --jq .state | grep -qx active
systemd-analyze --user verify ohatsui-health.timer ohatsui-health.service
mkdir -p "$lib" "$units"
for file in clock_slots.py heartbeat.py; do
    install -m 600 "$file" "$lib/$file.next"
    mv -f "$lib/$file.next" "$lib/$file"
done
for file in ohatsui-health.service ohatsui-health.timer; do
    install -m 600 "$file" "$units/$file.next"
    mv -f "$units/$file.next" "$units/$file"
done
systemctl --user daemon-reload
systemctl --user enable ohatsui-health.timer
systemctl --user restart ohatsui-health.timer
systemctl --user list-timers --all ohatsui-health.timer
