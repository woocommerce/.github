#!/usr/bin/env bash
set -euo pipefail

check() {
    local actual
    actual=$(WORKFLOWS="$1" PRODUCT="$2" PHP="$3" bash actions/refine-pr-changes/filter.sh)
    [[ "$actual" == "$(printf 'workflows=%s\nproduct=%s' "$4" "$5")" ]] || {
        printf 'Unexpected filters for %s and %s:\n%s\n' "$1" "$2" "$actual" >&2
        exit 1
    }
}

check '[".github/PULL_REQUEST_TEMPLATE.md",".github/ISSUE_TEMPLATE.md"]' '[]' false false false
check '[".github/ISSUE_TEMPLATE/config.yml"]' '[".github/ISSUE_TEMPLATE/config.yml"]' false false false
check '[".github/ISSUE_TEMPLATE/config.yml"]' '[".github/ISSUE_TEMPLATE/config.yml","assets/main.js"]' false false true
for file in workflows/ci.yml actions/build/action.yml paths-filter.yml product-filter.yml a8c-apps.json; do
    check "[\".github/PULL_REQUEST_TEMPLATE.md\",\".github/$file\"]" '[]' false true true
done
# Only skip the browser if PHPStan is already scheduled.
check '[]' '["phpstan-baseline.neon"]' true false false
check '[]' '["phpstan-baseline.neon"]' false false true
check '[]' '["phpstan-baseline.neon","plugin.php"]' true false true
check 'null' '[]' false true true
check '[]' 'null' true false true
