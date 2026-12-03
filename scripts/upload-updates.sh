#!/usr/bin/env bash
# Signs and uploads the in-app update of every built brand (UPD1). Run by the "upload" job of
# .github/workflows/publish-installer.yml, inside the GitHub Environment "public-installer", AFTER the
# public installer upload. Needs: pnpm + the pinned wrangler (root install) and the pinned Tauri CLI.
#
# Environment:
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   R2 access (missing: skipped with a warning)
#   TAURI_PRIVATE_KEY, TAURI_PRIVATE_KEY_PASSWORD the PRIVATE update key and its password, from the
#                                                 environment secrets TAURI_SIGNING_PRIVATE_KEY and
#                                                 TAURI_SIGNING_PRIVATE_KEY_PASSWORD (missing: skipped
#                                                 with a warning, the run stays green)
#   R2_BUCKET, BASE_URL, REPUBLISH, UPDATES_IN (where the update-<brand> artifacts were downloaded)
set -euo pipefail

BASE_URL="${BASE_URL:-https://downloads.dawatill.app}"
UPDATES_IN="${UPDATES_IN:-updates-in}"
summary() { echo "$*" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] || [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  echo "::warning::Cloudflare secrets are not set, so the in-app update files were NOT published."
  exit 0
fi
if [ -z "${TAURI_PRIVATE_KEY:-}" ]; then
  echo "::warning::TAURI_SIGNING_PRIVATE_KEY is not set (GitHub Environment 'public-installer'), so the in-app update files were built but NOT published. Follow docs/hosting/CLOUDFLARE.md, 'In-app updates', then run this workflow again."
  summary "In-app updates: not published (no TAURI_SIGNING_PRIVATE_KEY yet)."
  exit 0
fi
if [ -z "${TAURI_PRIVATE_KEY_PASSWORD:-}" ]; then
  echo "::error::TAURI_SIGNING_PRIVATE_KEY_PASSWORD is empty. The update key must have a password (docs/hosting/CLOUDFLARE.md, 'In-app updates'). Nothing was published."
  exit 1
fi
if [ ! -s apps/desktop/updater/pubkey.txt ]; then
  echo "::warning::apps/desktop/updater/pubkey.txt is empty: the apps built in this run have no updater, so signed updates would be useless. Add the PUBLIC key (the .pub file) there first. Nothing was published."
  summary "In-app updates: not published (no public key in the repository yet)."
  exit 0
fi
export TAURI_PRIVATE_KEY TAURI_PRIVATE_KEY_PASSWORD

put() { # key, file, content-type, cache-control
  pnpm exec wrangler r2 object put "$R2_BUCKET/$1" --remote --file "$2" \
    --content-type "$3" --cache-control "$4"
}

shopt -s nullglob
dirs=("$UPDATES_IN"/update-*/)
if [ "${#dirs[@]}" -eq 0 ]; then
  echo "::error::No update files were downloaded from the build job."
  exit 1
fi

for dir in "${dirs[@]}"; do
  dir="${dir%/}"
  meta="$dir/update-meta.json"
  brand="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$meta','utf8')).brand)")"
  version="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$meta','utf8')).version)")"
  file="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$meta','utf8')).file)")"
  feed_url="$BASE_URL/updates/$brand/latest.json"

  # Only a definite 404 means "nothing published yet"; any other failure stops the run rather than guess.
  code="$(curl -sS --max-time 20 -o "published-$brand.json" -w '%{http_code}' "$feed_url" || true)"
  if [ "$code" = "404" ]; then
    rm -f "published-$brand.json"
    published="none"
  elif [ "$code" = "200" ]; then
    published="published-$brand.json"
  else
    echo "::error::Could not check the '$brand' feed (HTTP '$code'). Run the workflow again; nothing was uploaded for it."
    exit 1
  fi
  if ! result="$(node scripts/publish-updates.mjs decide --published "$published" --version "$version" --republish "${REPUBLISH:-false}" 2>"reason-$brand.txt")"; then
    echo "::error::$brand: $(cat "reason-$brand.txt"). Nothing was uploaded."
    exit 1
  fi
  if [ "$result" != "publish=true" ]; then
    echo "::notice::$brand $version not uploaded. $(cat "reason-$brand.txt")"
    summary "- **$brand $version**: not uploaded. $(cat "reason-$brand.txt")"
    continue
  fi

  # Sign here, never in the Windows job. stdin is closed so a wrong password fails instead of waiting.
  pnpm --filter @dawa/desktop exec tauri signer sign "$PWD/$dir/$file" < /dev/null > /dev/null
  node scripts/publish-updates.mjs check-key --pubkey apps/desktop/updater/pubkey.txt --sig "$dir/$file.sig"
  node scripts/publish-updates.mjs feed --meta "$meta" --sig "$dir/$file.sig" --base-url "$BASE_URL" --out "$dir/latest.json"

  # The installer first, the feed LAST, so the feed never points at a file that is not there yet.
  put "updates/$brand/$version/$file" "$dir/$file" application/octet-stream "no-cache"
  put "updates/$brand/latest.json" "$dir/latest.json" application/json "no-cache"
  echo "Published the $brand $version update."
  summary "- **$brand $version**: published to $feed_url"
done
