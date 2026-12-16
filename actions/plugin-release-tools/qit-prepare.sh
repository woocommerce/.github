#!/usr/bin/env bash

set -euo pipefail

report_path() {
    jq -er --arg key "$2" '
        .test.results[$key] | strings |
        select(test("^(\\./)?[a-zA-Z0-9._/-]+$") and
               (startswith("/") | not) and
               (split("/") | all(. != "..")))
    ' "$1/qit-test.json"
}

build_archive() {
    local scratch package archive digest ctrf blob
    scratch=$(mktemp -d "$RUNNER_TEMP/qit-package.XXXXXX")
    package=$(TMPDIR="$scratch" node tests/qit/build.cjs)
    package=$(realpath -- "$package")
    if [[ "$package" != "$scratch/"* || ! -d "$package" ]]; then
        echo "::error::The QIT builder must write a fresh package inside TMPDIR." >&2
        exit 1
    fi

    if ! jq -e --arg package "$PLUGIN_SLUG/e2e" '
        .package == $package and .package_type == "test" and .test_type == "e2e" and
        ((.subpackages // {}) | length == 0)
    ' "$package/qit-test.json" > /dev/null; then
        echo "::error::Expected a single QIT test package named $PLUGIN_SLUG/e2e." >&2
        exit 1
    fi
    if ! ctrf=$(report_path "$package" ctrf-json) || ! blob=$(report_path "$package" blob-dir); then
        echo "::error::The QIT manifest needs relative paths for the CTRF and Playwright blob reports." >&2
        exit 1
    fi
    if [[ -e "$package/$ctrf" || -e "$package/$blob" ]] ||
        [[ -n $(find "$package" \( -type l -o -name .git -o -name vendor -o -name node_modules -o -name '.env*' -o -name .npmrc -o -name auth.json \) -print -quit) ]]; then
        echo "::error::The package directory contains reports, dependencies, links, or local configuration." >&2
        exit 1
    fi

    archive="$scratch/qit-package.zip"
    (cd "$package" && zip -q -r "$archive" .)
    if [[ $1 == check ]]; then
        # Discover tests and exercise the real reporters without starting a store or authenticating to QIT.
        unzip -q "$archive" -d "$scratch/check"
        local script scripts root=$PWD
        if [[ -f tests/qit/package.cjs ]]; then
            node - "$scratch/check" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { files = [], toolingFiles = [] } = require('./tests/qit/package.cjs');
const required = toolingFiles.map(name => 'tooling/' + name);
for (const file of files) {
    const tracked = execFileSync('git', ['ls-files', '-z', '--', file], { encoding: 'utf8' }).split('\0').filter(Boolean);
    if (!tracked.length) throw new Error('Missing QIT fixture: ' + file);
    required.push(...tracked);
}
for (const file of required) {
    if (!fs.statSync(path.join(process.argv[2], file), { throwIfNoEntry: false })?.isFile()) throw new Error('Missing QIT fixture: ' + file);
}
NODE
        fi
        cd "$scratch/check"
        if ! scripts=$(jq -er '.test.phases | select(.run | length > 0) | .[][] | split(" ") | map(select(startswith("./"))) | first // error("Expected a phase script")' qit-test.json); then
            echo "::error::The QIT package needs runnable phase scripts." >&2
            exit 1
        fi
        while IFS= read -r script; do
            if [[ "$script" != ./* || "$script" == *..* || ! -s "$script" ]]; then
                echo "::error::Invalid or missing QIT phase script: $script" >&2
                exit 1
            fi
            bash -n "$script"
        done <<< "$scripts"
        bash -n provision.sh
        if [[ -f run-env.sh ]]; then bash -n run-env.sh; fi
        npm ci --ignore-scripts --no-audit --no-fund
        export QIT_SITE_URL=https://qit.invalid
        local list=(node node_modules/@playwright/test/cli.js test --config tests/e2e/playwright.qit.config.cjs --list)
        "${list[@]}"
        # Discovery writes a CTRF report without executing tests, so zero counts are valid.
        if [[ ! -f "$ctrf" || ! -s "$ctrf" || ! -d "$blob" ]] ||
            ! jq -e '.reportFormat == "CTRF" and (.results.tests | type == "array") and
                (.results.summary | [.tests, .passed, .failed, .skipped] | all(type == "number"))' "$ctrf" > /dev/null ||
            [[ -z $(find "$blob" -type f -name '*.zip' -size +0c -print -quit) ]]; then
            echo "::error::Playwright did not write both reports at the paths declared in qit-test.json." >&2
            exit 1
        fi
        # Checkout uses a separately seeded store. Discover it separately without running setup.
        if jq -e '(.config.woo.e2e.projects // []) | index("checkout")' "$root/package.json" >/dev/null; then
            TEST_MODE=checkout "${list[@]}" --project=checkout --reporter=list
        fi
        return
    fi
    digest=$(sha256sum -- "$archive")
    printf 'archive=%s\nsha256=%s\n' "$archive" "${digest%% *}" >> "$GITHUB_OUTPUT"
}

test_archive() {
    local package ctrf blob exit_status=0 merged expected_status result_state failed log versions
    local woo=${QIT_WC_VERSION:-stable}
    printf '%s  %s\n' "$PACKAGE_SHA256" "$PACKAGE_ARCHIVE" | sha256sum --check -
    printf '%s  %s\n' "$CANDIDATE_SHA256" "$CANDIDATE_ZIP" | sha256sum --check -
    package=$(realpath -- "$(mktemp -d "$RUNNER_TEMP/qit-test.XXXXXX")")

    # Match the registry downloader, which extracts with PHP and makes .sh files executable.
    php -r '
        $zip = new ZipArchive();
        if ( $zip->open( $argv[1] ) !== true || ! $zip->extractTo( $argv[2] ) ) {
            exit( 1 );
        }
    ' "$PACKAGE_ARCHIVE" "$package"
    find "$package" -type f -name '*.sh' -exec chmod 0755 '{}' +

    ctrf=$(report_path "$package" ctrf-json)
    blob=$(report_path "$package" blob-dir)
    log=$(mktemp "$RUNNER_TEMP/qit-run.XXXXXX")
    qit run:e2e "$PLUGIN_SLUG" --zip="$CANDIDATE_ZIP" --test-package="$package" \
        --wp="${QIT_WP_VERSION:-stable}" --woo="$woo" --php=8.4 --no-interaction 2>&1 | tee "$log" || exit_status=$?
    # QIT falls back to the stable WordPress when no RC is out, but stops for WooCommerce.
    if (( exit_status != 0 )) && [[ $woo == rc ]] && grep -qF 'No WooCommerce RC version available.' "$log"; then
        echo "::notice::No WooCommerce release candidate is available, so QIT runs the tests on the WooCommerce nightly build."
        woo=nightly exit_status=0
        qit run:e2e "$PLUGIN_SLUG" --zip="$CANDIDATE_ZIP" --test-package="$package" \
            --wp="${QIT_WP_VERSION:-stable}" --woo="$woo" --php=8.4 --no-interaction 2>&1 | tee "$log" || exit_status=$?
    fi

    # upload-artifact rejects '.' path segments. The package code could also write to $GITHUB_OUTPUT
    # or replace a report with a link, so the checked paths are written last and stay in the package.
    ctrf=$(realpath -m -- "$package/$ctrf")
    blob=$(realpath -m -- "$package/$blob")
    if [[ $ctrf != "$package/"* || $blob != "$package/"* ]] ||
        [[ -n $(find "$blob" -type l -print -quit 2> /dev/null) ]]; then
        echo "::error::The QIT reports must stay inside the package, without links." >&2
        exit 1
    fi
    printf 'ctrf=%s\nblob-dir=%s\n' "$ctrf" "$blob" >> "$GITHUB_OUTPUT"

    local ctrf_state=missing blob_state=missing
    if [[ -s "$ctrf" ]]; then ctrf_state=present; fi
    if [[ -d "$blob" && -n $(find "$blob" -type f -name '*.zip' -size +0c -print -quit) ]]; then blob_state=present; fi
    printf 'QIT browser reports: CTRF %s, blob %s.\n' "$ctrf_state" "$blob_state" >> "$GITHUB_STEP_SUMMARY"

    expected_status=passed
    if (( exit_status != 0 )); then
        expected_status=failed
    fi
    if (( exit_status > 1 )) ||
        ! jq -e --argjson exit "$exit_status" '
            .results.summary | .passed + .failed > 0 and
            (if $exit == 0 then .failed == 0 else .failed > 0 end)
        ' "$ctrf" > /dev/null ||
        [[ $blob_state == missing ]]; then
        # The CLI's error can include signed URLs and response bodies. Keep only the response code.
        jq -r '.outcome | select(.stage == "download" and (.http_status | type == "number")) | "Download failed: HTTP \(.http_status)"' \
            "$QIT_HOME/last-run.json" >> "$GITHUB_STEP_SUMMARY" 2>/dev/null || true
        echo "::error::QIT must run browser tests and generate both reports." >&2
        exit 1
    fi

    # A failed assertion is still a usable package. Setup and teardown must complete.
    merged=$(jq -er --arg slug "$PLUGIN_SLUG" --arg status "$expected_status" --arg package "$package" '
        select(.environment.sut.slug == $slug and .status == $status and
               (.test_packages | length == 1 and .[0].path == $package)) |
        .artifacts.reports[] | select(.type == "ctrf") | .path
    ' "$QIT_HOME/last-run.json")
    failed=$(jq -er '.results.summary.failed' "$ctrf")
    if ! jq -e --argjson failed "$failed" '
        .results.summary.failed == $failed and
        (.results.tests | (type == "array") and any(.[]; .extra.isLifecycle == true) and
         all(.[]; .extra.isLifecycle != true or .status == "passed"))
    ' "$merged" > /dev/null; then
        echo "::error::The merged QIT results must account for the browser tests and successful lifecycle phases." >&2
        exit 1
    fi

    result_state=$(jq -er '.results.summary | "\(.passed) passed, \(.failed) failed, \(.skipped) skipped"' "$ctrf")
    versions=$(jq -r --arg woo "$woo" '
        "WordPress \(.environment.wordpress_version // "unknown") and WooCommerce \(.environment.woocommerce_version // $woo)"
    ' "$QIT_HOME/last-run.json")
    if (( exit_status != 0 )) && [[ ${REQUIRE_PASS:-false} != true ]]; then
        echo "::warning::QIT generated both reports with browser test failures. $result_state"
    fi
    printf '%s  %s\n' "$PACKAGE_SHA256" "$PACKAGE_ARCHIVE" | sha256sum --check -
    printf 'QIT package validation for `%s/e2e` on %s completed with %s.\n' "$PLUGIN_SLUG" "$versions" "$result_state" >> "$GITHUB_STEP_SUMMARY"
    if [[ ${REQUIRE_PASS:-false} == true ]] && (( exit_status != 0 )); then
        echo "::error::The QIT browser tests failed. $result_state"
        exit 1
    fi
}

case "${1:-}" in
    changed)
        # Compare the queued commit to its event base, or the PR merge commit to its first parent.
        git diff-tree -r --quiet --no-renames "${2:-HEAD^}" HEAD -- tests/qit tests/e2e tests/fixtures tests/integration/fixtures.php tests/_support tests/_data tests/upgrade \
            bin/hooks/e2e-prepare.sh bin/configure_wp_env.sh .wp-env.test.json package.json pnpm-lock.yaml || {
            [[ $? == 1 ]] || exit 1
            echo 'changed=true' >> "$GITHUB_OUTPUT"
        }
        ;;
    build|check)
        pnpm install --frozen-lockfile --ignore-scripts
        build_archive "$1"
        ;;
    test) test_archive ;;
    *) echo "Pass changed, build, check or test." >&2; exit 1 ;;
esac
