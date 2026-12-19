#!/usr/bin/env bash
# Startup smoke test for a Fedora/openSUSE RPM. Intended to run inside a Fedora container
# (or on a Fedora host) where dnf can resolve the package dependencies.
# Usage: smoke-rpm.sh <rpm> [seconds]
set -euo pipefail

rpm=${1:?usage: smoke-rpm.sh <rpm> [seconds]}
secs=${2:-8}
[[ -f $rpm ]] || { echo "File not found: $rpm" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
rpm=$(cd "$(dirname "$rpm")" && pwd)/$(basename "$rpm")

if command -v dnf >/dev/null; then
  dnf install -y -q "$rpm" xorg-x11-server-Xvfb dbus-daemon dbus-tools >/dev/null
elif command -v zypper >/dev/null; then
  zypper --non-interactive --quiet install "$rpm" xvfb-run dbus-1-daemon >/dev/null
else
  echo "dnf or zypper is required (run this in a Fedora/openSUSE container)" >&2
  exit 2
fi

bash "$here/smoke.sh" /usr/bin/xaxa-terminal "$secs"
