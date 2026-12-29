#!/usr/bin/env bash
set -euo pipefail

# Video Saver Linux installer — launches our custom Setup Wizard before installing
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -x "$HERE/VideoSaver" ]]; then
  echo "Error: VideoSaver executable not found in $HERE" >&2
  exit 1
fi

if [[ "${1:-}" == "--no-launch" || "${1:-}" == "--silent" ]]; then
  exec "$HERE/VideoSaver" --silent-install --installer-source "$HERE" --no-launch
fi

exec "$HERE/VideoSaver" --setup --installer-source "$HERE"
