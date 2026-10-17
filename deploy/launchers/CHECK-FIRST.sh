#!/usr/bin/env bash
# Double-click / single-command launcher. Asks for the root password if needed.
cd "$(dirname "$0")" || exit 1
if [[ "$(id -u)" == "0" ]]; then
  exec ./deploy/install.sh --check
fi
echo
echo "  Sphurana needs administrator rights to check this machine."
echo "  Enter this machine's password if you are asked for one."
echo
exec sudo ./deploy/install.sh
