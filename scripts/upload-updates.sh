#!/usr/bin/env bash
# Signs and uploads the in-app update of every built brand (UPD1). Run by the "upload" job of
# .github/workflows/publish-installer.yml, inside the GitHub Environment "public-installer", AFTER the
# public installer upload. Needs: pnpm + the pinned wrangler (root install) and the pinned Tauri CLI.
#
# Environment:
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   R2 access
#   TAURI_PRIVATE_KEY, TAURI_PRIVATE_KEY_PASSWORD the PRIVATE update key and its password, from the
#                                                 environment secrets TAURI_SIGNING_PRIVATE_KEY and
#                                                 TAURI_SIGNING_PRIVATE_KEY_PASSWORD
#   RELEASES_LIVE      "true" (repository variable) once updates are being published to real tills:
#                      a missing secret or public key then FAILS the run. Unset, it is a warning
#                      and the run stays green (the setup phase, docs/hosting/CLOUDFLARE.md).
#   R2_BUCKET, BASE_URL, REPUBLISH, UPDATES_IN (where the update-<brand> artifacts were downloaded)
#   UPDATE_PUBKEY_FILE the PUBLIC update key the apps trust (default apps/desktop/updater/pubkey.txt)
#
# Release gate: every brand's update must carry the start-up check of its exact installer
# (launch-check.json, publish-installer.yml); one missing or not matching stops the whole run before
# anything is signed or uploaded.
set -euo pipefail

BASE_URL="${BASE_URL:-https://downloads.dawatill.app}"
UPDATES_IN="${UPDATES_IN:-updates-in}"
PUBKEY_FILE="${UPDATE_PUBKEY_FILE:-apps/desktop/updater/pubkey.txt}"
summary() { echo "$*" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }

# Not set up yet: a warning while releases are not live, a failure once they are.
not_ready() { # message
  if [ "${RELEASES_LIVE:-}" = "true" ]; then
    echo "::error::$1 Releases are live (RELEASES_LIVE=true), so this run FAILS instead of silently publishing nothing."
    summary "In-app updates: FAILED, $1"
    exit 1
  fi
  echo "::warning::$1"
  summary "In-app updates: not published. $1"
  exit 0
}

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] || [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  not_ready "Cloudflare secrets are not set, so the in-app update files were NOT published."
fi
if [ -z "${TAURI_PRIVATE_KEY:-}" ]; then
  not_ready "TAURI_SIGNING_PRIVATE_KEY is not set (GitHub Environment 'public-installer'), so the in-app update files were built but NOT published. Follow docs/hosting/CLOUDFLARE.md, 'In-app updates', then run this workflow again."
fi
if [ -z "${TAURI_PRIVATE_KEY_PASSWORD:-}" ]; then
  echo "::error::TAURI_SIGNING_PRIVATE_KEY_PASSWORD is empty. The update key must have a password (docs/hosting/CLOUDFLARE.md, 'In-app updates'). Nothing was published."
  exit 1
fi
if [ ! -s "$PUBKEY_FILE" ]; then
  not_ready "$PUBKEY_FILE is empty: the apps built in this run have no updater, so signed updates would be useless. Add the PUBLIC key (the .pub file) there first. Nothing was published."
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

# The release gate, for EVERY brand first: nothing is signed or uploaded unless each installer was
# started on Windows and is byte for byte the one about to be published.
for dir in "${dirs[@]}"; do
  dir="${dir%/}"
  if ! node scripts/publish-updates.mjs check-launch --meta "$dir/update-meta.json" --check "$dir/launch-check.json"; then
    echo "::error::$(basename "$dir"): the start-up check of its exact installer is missing or does not match. Nothing was published."
    exit 1
  fi
done

for dir in "${dirs[@]}"; do
  dir="${dir%/}"
  meta="$dir/update-meta.json"
  brand="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$meta','utf8')).brand)")"
  version="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$meta','utf8')).version)")"
  file="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$meta','utf8')).file)")"
  # The feed the app was compiled with: the brand name, or a channel kept outside the repository
  # (docs/pilot/BRAND_OVERRIDE.md), which is masked in this public log.
  channel="$(node -e "const m=JSON.parse(require('fs').readFileSync('$meta','utf8')); console.log(m.channel || m.brand)")"
  if [ "$channel" != "$brand" ]; then
    echo "::add-mask::$channel"
    echo "::add-mask::$file"
  fi
  feed_url="$BASE_URL/updates/$channel/latest.json"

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
  node scripts/publish-updates.mjs check-key --pubkey "$PUBKEY_FILE" --sig "$dir/$file.sig"
  node scripts/publish-updates.mjs feed --meta "$meta" --sig "$dir/$file.sig" --base-url "$BASE_URL" --out "$dir/latest.json"

  # The installer first, the feed LAST, so the feed never points at a file that is not there yet.
  put "updates/$channel/$version/$file" "$dir/$file" application/octet-stream "no-cache"
  put "updates/$channel/latest.json" "$dir/latest.json" application/json "no-cache"
  echo "Published the $brand $version update."
  if [ "$channel" = "$brand" ]; then
    summary "- **$brand $version**: published to $feed_url"
  else
    summary "- **$brand $version**: published to its own (private) channel"
  fi
done
