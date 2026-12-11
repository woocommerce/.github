#!/usr/bin/env bash

set -euo pipefail

fail() {
    printf '::error::%s\n' "$1" >&2
    exit 1
}

if [[ ! "$PLUGIN_SLUG" =~ ^[a-z0-9][a-z0-9-]*$ ||
      ! "$RELEASE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ||
      ! "$SOURCE_SHA" =~ ^[a-f0-9]{40}$ ||
      ! "$PACKAGE_SHA256" =~ ^[a-f0-9]{64}$ ]]; then
    fail "Expected a package namespace, release version, source commit, and SHA-256 digest."
fi
case "${RELEASE_TARGET:-woocommerce.com}" in
    woocommerce.com)
        [[ ${PRODUCT_ID:-} =~ ^[1-9][0-9]*$ ]] || fail "Expected a WooCommerce.com product ID."
        version_script=deploy.sh
        release_host=WooCommerce.com
        ;;
    wordpress.org)
        [[ ${WP_ORG_SLUG:-} =~ ^[a-z0-9-]+$ ]] || fail "Expected a WordPress.org plugin slug."
        version_script=wporg-deploy.sh
        release_host=WordPress.org
        ;;
    *) fail "Expected a WooCommerce.com or WordPress.org release target." ;;
esac
printf '%s  %s\n' "$PACKAGE_SHA256" "$PACKAGE_ARCHIVE" | sha256sum --check -
package="$PLUGIN_SLUG/e2e"
if ! unzip -p "$PACKAGE_ARCHIVE" qit-test.json | jq -e --arg package "$package" '
    .package == $package and .package_type == "test" and .test_type == "e2e" and
    ((.subpackages // {}) | length == 0)
' > /dev/null; then
    fail "The archive does not contain a single test package named $package."
fi

registry_digest() {
    local identifier=$1 page=1 pages=1 response digest
    while (( page <= pages )); do
        # The CLI writes a progress line before the JSON. A failed list request cannot prove absence.
        response=$(qit package:list --namespace="$PLUGIN_SLUG" --limit=100 --page="$page" \
            --format=json --no-interaction --no-ansi | sed -n '/^{/,$p') || return 1
        pages=$(jq -er --argjson page "$page" '
            select(.success == true and .page == $page and (.packages | type == "array")) |
            .total_pages | numbers | select(. >= 0 and . == floor)
        ' <<< "$response") || return 1
        digest=$(jq -er --arg id "$identifier" '
            [.packages[] | select(.package_id == $id)] |
            if length == 0 then ""
            elif length == 1 and (.[0].checksum | strings | test("^[a-f0-9]{64}$"))
            then .[0].checksum
            else error("Invalid QIT registry entry for " + $id)
            end
        ' <<< "$response") || return 1
        if [[ -n "$digest" ]]; then
            printf '%s\n' "$digest"
            return
        fi
        (( page += 1 ))
    done
}

scratch=$(mktemp -d "$RUNNER_TEMP/qit-registry.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

verify_download() {
    local identifier=$1 destination
    local archives
    destination=$(mktemp -d "$scratch/download.XXXXXX")
    qit package:download "$identifier" --output-dir="$destination" \
        --no-extract --no-install --no-interaction
    shopt -s nullglob
    archives=("$destination"/*.zip)
    if (( ${#archives[@]} != 1 )); then
        fail "Expected one ZIP from QIT for $identifier."
    fi
    printf '%s  %s\n' "$PACKAGE_SHA256" "${archives[0]}" | sha256sum --check -
}

numbered="$package:$RELEASE_VERSION"
digest=$(registry_digest "$numbered") || fail "Could not check the QIT registry for $numbered."
if [[ -z "$digest" ]]; then
    qit package:publish "$PACKAGE_ARCHIVE" "$RELEASE_VERSION" --no-interaction
elif [[ "$digest" != "$PACKAGE_SHA256" ]]; then
    fail "$numbered already exists with a different digest."
fi
verify_download "$numbered"
printf 'Verified QIT package `%s` from commit `%s`, SHA-256 `%s`.\n' \
    "$numbered" "$SOURCE_SHA" "$PACKAGE_SHA256" >> "$GITHUB_STEP_SUMMARY"

latest="$package:latest"
digest=$(registry_digest "$latest") || fail "Could not check the QIT registry for $latest."

# Check the live release immediately before promotion so an older retry cannot move latest.
tools=$(dirname -- "${BASH_SOURCE[0]}")
current=$(bash "$tools/$version_script" current-version) || fail "Could not verify the current $release_host release."
if [[ "$current" != "$RELEASE_VERSION" ]]; then
    if [[ $(printf '%s\n' "$current" "$RELEASE_VERSION" | sort -V | tail -n 1) != "$current" ]]; then
        fail "$release_host has not confirmed $RELEASE_VERSION as the current release."
    fi
    printf '%s offers %s. Skipped promotion of %s to `:latest`.\n' \
        "$release_host" "$current" "$numbered" >> "$GITHUB_STEP_SUMMARY"
    exit 0
fi

if [[ "$digest" != "$PACKAGE_SHA256" ]]; then
    qit package:publish "$PACKAGE_ARCHIVE" latest --no-interaction
fi
verify_download "$latest"
printf 'Verified QIT package `%s` with the same digest.\n' "$latest" >> "$GITHUB_STEP_SUMMARY"
