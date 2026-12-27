#!/bin/sh
# Install a reviewed snapshot. Never run code from a mutable Git checkout on a timer.
set -eu
umask 077
cd "$(dirname "$0")"
lib="$HOME/.local/lib/ohatsui-clock"
units="$HOME/.config/systemd/user"
test -x /usr/bin/gh
test -x /usr/bin/python3
/usr/bin/gh api --hostname github.com repos/fnc765/ochoco-portfolio-page/actions/workflows/check-ohatsui-today.yml --jq .state | grep -qx active
systemd-analyze --user verify ohatsui-clock.timer ohatsui-clock.service
mkdir -p "$lib" "$units"
for file in clock_slots.py dispatch.py; do
    install -m 600 "$file" "$lib/$file.next"
    mv -f "$lib/$file.next" "$lib/$file"
done
for file in ohatsui-clock.service ohatsui-clock.timer; do
    install -m 600 "$file" "$units/$file.next"
    mv -f "$units/$file.next" "$units/$file"
done
systemctl --user daemon-reload
systemd-run --user --collect --wait --pipe --quiet -p StateDirectory=ohatsui-clock \
    -p StateDirectoryMode=0700 -p UMask=0077 /usr/bin/python3 -B -E -s "$lib/dispatch.py" --initialize
systemctl --user enable ohatsui-clock.timer
systemctl --user restart ohatsui-clock.timer
systemctl --user list-timers --all ohatsui-clock.timer
