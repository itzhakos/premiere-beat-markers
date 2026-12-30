#!/bin/bash
# Cuts a release: stamps the version, runs the tests, uploads BeatMarkers-<version>.zip to a
# GitHub release and points the Homebrew cask at it.
#
#   scripts/release.sh 1.2.0
#
# Needs: git, gh (logged in), node, zip. The working tree must be clean.
set -euo pipefail

V="${1:?usage: scripts/release.sh <version, for example 1.2.0>}"
[[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Version must look like 1.2.0" >&2; exit 1; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC_REPO="${BEATMARKERS_REPO:-itzhakos/premiere-beat-markers}"          # source code
REL_REPO="${BEATMARKERS_RELEASES_REPO:-$SRC_REPO}"                      # where the zip is published
TAP_REPO="${BEATMARKERS_TAP_REPO:-itzhakos/homebrew-beat-markers}"      # Homebrew tap
TAP_DIR="${BEATMARKERS_TAP_DIR:-$ROOT/../homebrew-beat-markers}"        # local clone of the tap
TRAILER="${RELEASE_COMMIT_TRAILER:-}"                                   # optional extra commit-message line
BUNDLE_ID="com.goat.beatmarkers"
cd "$ROOT"

commit() { # commit <repo dir> <message> <files...>
  local dir="$1" msg="$2"; shift 2
  if [ -n "$TRAILER" ]; then git -C "$dir" commit -q -m "$msg" -m "$TRAILER" -- "$@"
  else git -C "$dir" commit -q -m "$msg" -- "$@"; fi
}

[ -z "$(git status --porcelain)" ] || { echo "Commit or stash your changes first." >&2; exit 1; }
if git rev-parse -q --verify "refs/tags/v$V" >/dev/null; then echo "Tag v$V already exists." >&2; exit 1; fi

echo "1/5 Stamping version $V"
sed -i '' -E "s/(ExtensionBundleVersion=\")[^\"]+/\1$V/; s/(<Extension Id=\"[^\"]+\" Version=\")[^\"]+/\1$V/" extension/CSXS/manifest.xml
sed -i '' -E "s/(<span class=\"ver\">v)[^<]+/\1$V/" extension/index.html
sed -i '' -E "s/(version: ')[^']+/\1$V/" extension/js/beat-engine.js

echo "2/5 Running tests"
node test/test-engine.js >/dev/null || { echo "Tests failed; nothing was published." >&2; git checkout -- extension; exit 1; }

echo "3/5 Committing, tagging and pushing"
STAMPED=(extension/CSXS/manifest.xml extension/index.html extension/js/beat-engine.js)
if [ -n "$(git status --porcelain)" ]; then commit "$ROOT" "Beat Markers $V" "${STAMPED[@]}"; fi
git tag "v$V"
git push -q origin HEAD "v$V"

echo "4/5 Building and uploading the zip"
rm -rf dist && mkdir -p "dist/stage/$BUNDLE_ID"
# .debug only opens a local remote-debugging port for development; it does not ship.
rsync -a --exclude .DS_Store --exclude .debug extension/ "dist/stage/$BUNDLE_ID/"
ZIP="dist/BeatMarkers-$V.zip"
(cd dist/stage && zip -q -r -X "../BeatMarkers-$V.zip" "$BUNDLE_ID")
SHA="$(shasum -a 256 "$ZIP" | cut -d' ' -f1)"
gh release create "v$V" "$ZIP" --repo "$REL_REPO" --title "Beat Markers $V" \
  --notes "${RELEASE_NOTES:-Install or update with Homebrew: \`brew install --cask ${TAP_REPO%%/*}/beat-markers/beat-markers\`}" >/dev/null

echo "5/5 Updating the Homebrew cask"
[ -d "$TAP_DIR/.git" ] || gh repo clone "$TAP_REPO" "$TAP_DIR" -- -q
git -C "$TAP_DIR" pull -q --ff-only
sed -i '' -E "s/^  version \".*\"/  version \"$V\"/; s/^  sha256 \".*\"/  sha256 \"$SHA\"/" "$TAP_DIR/Casks/beat-markers.rb"
commit "$TAP_DIR" "beat-markers $V" Casks/beat-markers.rb
git -C "$TAP_DIR" push -q

echo "Released $V (sha256 $SHA)."
echo "Update a Mac with: brew update && brew upgrade --cask beat-markers"
