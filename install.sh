#!/bin/bash
# Installs the Beat Markers CEP extension for the current user (macOS).
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/Library/Application Support/Adobe/CEP/extensions/com.goat.beatmarkers"
mkdir -p "$DEST"
rsync -a --delete "$HERE/extension/" "$DEST/"
# Allow unsigned (debug) extensions for every CEP runtime Premiere may use (only if not already on)
for v in 9 10 11 12 13; do
  cur="$(defaults read "com.adobe.CSXS.$v" PlayerDebugMode 2>/dev/null || true)"
  if [ "$cur" != "1" ]; then defaults write "com.adobe.CSXS.$v" PlayerDebugMode 1; echo "Enabled PlayerDebugMode for CSXS.$v"; fi
done
echo "Installed to: $DEST"
echo "First install: restart Premiere Pro, then open Window > Extensions > Beat Markers."
echo "Update: just close and reopen the Beat Markers panel."
