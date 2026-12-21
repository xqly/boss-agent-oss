#!/usr/bin/env bash
# The Android app's releases (ADR-0048), for .github/workflows/android.yml.
#
#   android-release.sh package <apk> <dir>   checks that <apk> is signed, and puts it in <dir> as
#                                           boss-<name>.apk beside boss-android.json, which says
#                                           what it is; then says whether it would be published.
#   android-release.sh publish <dir>         publishes <dir> as the Release android-<name>, unless
#                                           the newest Release already has the same app.
#
# <name> is 0.<the number of commits on main>, the app's own versionName; its versionCode is that
# number. The app's content is the tree of apps/android/ and each catalog's `app` group, the words
# it is built with: a change elsewhere, the page's words included, makes no new release.
# Run from the repository's root, with GH_TOKEN and GH_REPO set for gh.
set -euo pipefail

json=boss-android.json

# The newest Release's number, or nothing when there is none.
newest() {
  gh api "repos/$GH_REPO/releases?per_page=100" \
    --jq '[.[] | select(.draft | not) | .tag_name | select(test("^android-0\\.[0-9]+$")) | ltrimstr("android-0.") | tonumber] | max // empty'
}

# Whether the package described in $1 is to be published; says why not.
wanted() {
  local code content latest previous
  code=$(jq -r .code "$1")
  content=$(jq -r .content "$1")
  latest=$(newest)
  if [ -z "$latest" ]; then
    echo "There is no Release of the app yet."
    return 0
  fi
  if [ "$latest" -ge "$code" ]; then
    echo "android-0.$latest is as new as this build."
    return 1
  fi
  previous=$(gh release download "android-0.$latest" --repo "$GH_REPO" --pattern "$json" --output - 2>/dev/null | jq -r '.content // empty' || true)
  if [ "$previous" = "$content" ]; then
    echo "The app is the same as in android-0.$latest."
    return 1
  fi
  echo "The app has changed since android-0.$latest."
}

case "${1:-}" in
  package)
    apk=$2 dir=$3
    apksigner=$(find "$ANDROID_HOME/build-tools" -mindepth 2 -maxdepth 2 -name apksigner -type f | sort -V | tail -n 1)
    if [ -z "$apksigner" ]; then
      echo "There is no apksigner in $ANDROID_HOME/build-tools." >&2
      exit 1
    fi
    if ! certs=$("$apksigner" verify --print-certs "$apk" 2>&1); then
      printf '%s\n' "$certs" >&2
      echo "$apk is not signed." >&2
      exit 1
    fi
    printf '%s\n' "$certs"
    if ! grep -q 'certificate DN: ' <<< "$certs"; then
      echo "apksigner names no signer of $apk." >&2
      exit 1
    fi
    code=$(git rev-list --count HEAD)
    name="0.$code"
    content=$({
      git rev-parse HEAD:apps/android
      for catalog in packages/i18n/locales/*.json; do
        printf '%s\n' "${catalog##*/}"
        jq -cS '.app // {}' "$catalog"
      done
    } | sha256sum | cut -d ' ' -f 1)
    mkdir -p "$dir"
    cp "$apk" "$dir/boss-$name.apk"
    jq -n --argjson code "$code" --arg name "$name" --arg commit "$(git rev-parse HEAD)" \
      --arg sha256 "$(sha256sum "$apk" | cut -d ' ' -f 1)" --argjson size "$(stat -c %s "$apk")" --arg content "$content" \
      '{code: $code, name: $name, commit: $commit, sha256: $sha256, size: $size, content: $content}' > "$dir/$json"
    cat "$dir/$json"
    echo "signed=true" >> "${GITHUB_OUTPUT:-/dev/null}"
    wanted "$dir/$json" || true
    ;;
  publish)
    dir=$2
    if ! wanted "$dir/$json"; then exit 0; fi
    name=$(jq -r .name "$dir/$json")
    commit=$(jq -r .commit "$dir/$json")
    gh release create "android-$name" "$dir/boss-$name.apk" "$dir/$json" --repo "$GH_REPO" \
      --target "$commit" --title "Android $name" --notes "The Boss Agent Android app, built from $commit."
    ;;
  *)
    echo "usage: android-release.sh package <apk> <dir> | publish <dir>" >&2
    exit 2
    ;;
esac
