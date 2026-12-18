#!/bin/sh
# Usage: lid-hold.sh hold <pi-pid> | lid-hold.sh sweep
set -u

state="$HOME/Library/Caches/pi-caffeinate"
mkdir -p "$state"

locked() {
  lockf -k "$state/lock" /bin/sh "$0" "$@"
}

case "$1" in
  hold)
    lease="$state/lease.$$"
    stop=
    trap 'stop=1' TERM
    touch "$lease"
    locked acquire || {
      status=$?
      rm -f "$lease"
      exit "$status"
    }
    while [ -z "$stop" ] && ps -o stat= -p "$2" | grep -q '^[^T]'; do
      sleep 5
    done
    rm -f "$lease"
    locked release
    ;;
  sweep)
    locked release
    ;;
  acquire)
    pmset -g | grep -q 'SleepDisabled[[:space:]]*1' && exit 0
    sudo -n /usr/bin/pmset -a disablesleep 1 || exit 3
    touch "$state/owner"
    ;;
  release)
    [ -f "$state/owner" ] || exit 0
    for lease in "$state"/lease.*; do
      [ -f "$lease" ] || continue
      kill -0 "${lease##*.}" 2>/dev/null && exit 0
      rm -f "$lease"
    done
    sudo -n /usr/bin/pmset -a disablesleep 0 && rm "$state/owner"
    ;;
esac
