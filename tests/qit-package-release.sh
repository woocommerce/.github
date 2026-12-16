#!/usr/bin/env bash

set -euo pipefail

tools=$(cd "${1:-actions/plugin-release-tools}" && pwd -P)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
cd -P "$fixture"
fixture=$PWD

expect_failure() {
    local expected=$1 output
    shift
    if output=$("$@" 2>&1) || [[ "$output" != *"$expected"* ]]; then
        printf 'Expected failure mentioning %s:\n%s\n' "$expected" "$output" >&2
        exit 1
    fi
}

mkdir -p mock-bin tests/qit runner qit-home registry
export PATH="$fixture/mock-bin:$PATH"
export RUNNER_TEMP="$fixture/runner" QIT_HOME="$fixture/qit-home"
export GITHUB_OUTPUT="$fixture/outputs" GITHUB_STEP_SUMMARY="$fixture/summary"
export PLUGIN_SLUG=woocommerce-example RELEASE_VERSION=2.3.4 PRODUCT_ID=123 RELEASE_TARGET=woocommerce.com
export SOURCE_SHA=1234567890123456789012345678901234567890
export CANDIDATE_ZIP="$fixture/candidate.zip"
export REGISTRY="$fixture/registry" QIT_CALLS="$fixture/qit-calls"
printf 'candidate archive\n' > "$CANDIDATE_ZIP"
digest=$(sha256sum "$CANDIDATE_ZIP")
export CANDIDATE_SHA256=${digest%% *}

cat > mock-bin/pnpm <<'MOCK'
#!/usr/bin/env bash
[[ "$*" == "install --frozen-lockfile --ignore-scripts" ]]
MOCK

cat > tests/qit/build.cjs <<'MOCK'
const fs = require( 'node:fs' );
const path = require( 'node:path' );
const stage = fs.mkdtempSync( path.join( process.env.TMPDIR, 'fixture-' ) );
const results = { 'ctrf-json': process.env.CTRF_PATH || '././results/./ctrf.json', 'blob-dir': process.env.BLOB_PATH || './results/blob' };
if ( process.env.OMIT_BLOB === 'true' ) {
    delete results['blob-dir'];
}
fs.writeFileSync( path.join( stage, 'qit-test.json' ), JSON.stringify( {
    package: 'woocommerce-example/e2e',
    package_type: 'test',
    test_type: 'e2e',
    test: { results, phases: { run: [ 'host: bash ./run.sh' ] } },
} ) );
fs.writeFileSync( path.join( stage, 'setup.sh' ), '#!/usr/bin/env bash\ntrue\n', { mode: 0o755 } );
if ( process.env.WITH_RUNNER ) {
    fs.copyFileSync( path.join( stage, 'setup.sh' ), path.join( stage, 'run.sh' ) );
    fs.copyFileSync( path.join( stage, 'setup.sh' ), path.join( stage, 'provision.sh' ) );
    fs.mkdirSync( path.join( stage, 'tests/upgrade' ), { recursive: true } );
    fs.copyFileSync( path.join( stage, 'run.sh' ), path.join( stage, 'tests/upgrade/run.sh' ) );
}
process.stdout.write( stage + '\n' );
MOCK

cat > mock-bin/qit <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail

case "$1" in
    run:e2e)
        echo e2e >> "$RUNNER_TEMP/runs"
        # Like QIT CLI 1.4.0: last-run.json is removed when a run starts, and says where it failed.
        rm -f "$QIT_HOME/last-run.json"
        if [[ ${SMOKE_MODE:-pass} == download-fail ]]; then
            echo 'The file could not be downloaded from https://example.com/secret (HTTP 504)'
            # The test package runs on this runner and can rewrite last-run.json.
            jq -n --argjson status "${MOCK_HTTP_STATUS:-504}" \
                '{outcome: {stage: "download", error_code: "download_failed", http_status: $status, rerun_safety: "safe"}}' \
                > "$QIT_HOME/last-run.json"
            exit 1
        fi
        [[ "$*" == *"--zip=$CANDIDATE_ZIP"* ]]
        if [[ ${NO_WC_RC:-false} == true && "$*" == *" --woo=rc "* ]]; then
            printf 'In VersionResolver.php line 18:\n  No WooCommerce RC version available.\n' >&2
            exit 1
        fi
        [[ "$*" == *"--wp=${EXPECT_WP:-stable} --woo=${EXPECT_WC:-stable} "* ]]
        package=
        for argument in "$@"; do
            case "$argument" in
                --test-package=*) package=${argument#*=} ;;
            esac
        done
        [[ -x "$package/setup.sh" ]]
        if [[ ${SMOKE_MODE:-pass} == setup-fail ]]; then
            exit 1
        fi

        passed=1 failed=0 lifecycle=passed state=passed exit_status=0
        if [[ ${SMOKE_MODE:-pass} != pass ]]; then
            passed=0 failed=1 state=failed exit_status=1
        fi
        if [[ ${SMOKE_MODE:-pass} == teardown-fail ]]; then
            lifecycle=failed
        fi
        mkdir -p "$package/results/blob"
        jq -n --argjson passed "$passed" --argjson failed "$failed" \
            '{results: {summary: {$passed, $failed, skipped: 0}}}' > "$package/results/ctrf.json"
        if [[ ${SMOKE_MODE:-pass} != missing-blob ]]; then
            (cd "$package" && zip -q results/blob/report.zip qit-test.json)
        fi
        if [[ ${SMOKE_MODE:-pass} == linked-report ]]; then
            ln -s "$QIT_HOME" "$package/results/blob/home"
        fi
        # Package code can write step outputs too.
        printf 'blob-dir=%s\n' "$QIT_HOME" >> "$GITHUB_OUTPUT"
        merged="$QIT_HOME/merged.json"
        jq -n --argjson failed "$failed" --arg lifecycle "$lifecycle" --arg mode "${SMOKE_MODE:-pass}" '
            {results: {summary: {$failed}, tests: [{status: $lifecycle, extra: {isLifecycle: ($mode != "missing-lifecycle")}}]}}
        ' > "$merged"
        jq -n --arg slug "$PLUGIN_SLUG" --arg status "$state" --arg path "$merged" --arg package "$package" '
            {$status, environment: {sut: {$slug}}, test_packages: [{path: $package}], artifacts: {reports: [{type: "ctrf", $path}]}}
        ' > "$QIT_HOME/last-run.json"
        exit "$exit_status"
        ;;
    package:list)
        if [[ ${LIST_FAIL:-false} == true ]]; then
            printf '%s\n' '{"success":false,"error":"Registry unavailable"}'
            exit 1
        fi
        [[ "$*" == *"--namespace=$PLUGIN_SLUG"* ]]
        page=1
        for argument in "$@"; do
            case "$argument" in
                --page=*) page=${argument#*=} ;;
            esac
        done
        shopt -s nullglob
        printf '%s\n' 'Fetching available packages...'
        for archive in "$REGISTRY"/*.zip; do
            tag=${archive##*/}
            tag=${tag%.zip}
            hash=$(sha256sum "$archive")
            jq -cn --arg id "$PLUGIN_SLUG/e2e:$tag" --arg checksum "${hash%% *}" '{package_id: $id, $checksum}'
        done | jq -s --argjson page "$page" '
            {success: true, $page, total_pages: 2, packages: (if $page == 1 then [] else . end)}
        '
        ;;
    package:publish)
        [[ "$2" == "$PACKAGE_ARCHIVE" ]]
        printf '%s\n' "$3" >> "$QIT_CALLS"
        cp "$2" "$REGISTRY/$3.zip"
        ;;
    package:download)
        [[ "$*" == *"--no-extract --no-install"* ]]
        identifier=$2
        tag=${identifier##*:}
        destination=
        for argument in "$@"; do
            case "$argument" in
                --output-dir=*) destination=${argument#*=} ;;
            esac
        done
        cp "$REGISTRY/$tag.zip" "$destination/package.zip"
        if [[ ${CORRUPT_DOWNLOAD:-false} == true ]]; then
            printf 'corrupt\n' >> "$destination/package.zip"
        fi
        ;;
    *)
        printf 'Unexpected QIT call: %s\n' "$*" >&2
        exit 2
        ;;
esac
MOCK

cat > mock-bin/curl <<'MOCK'
#!/usr/bin/env bash
set -eu
case ${!#} in
    https://woocommerce.com/wp-json/helper/1.0/info)
        [[ "$*" == *"product_id=$PRODUCT_ID"* ]]
        jq -cn --arg version "${MARKETPLACE_VERSION:-$RELEASE_VERSION}" '{$version}'
        ;;
    https://api.wordpress.org/plugins/info/1.2/)
        [[ "$*" == *"--proto =https --tlsv1.2"* ]]
        [[ "$*" == *"request[slug]=wporg-example"* ]]
        jq -cn --arg version "${WPORG_VERSION:-$RELEASE_VERSION}" '{$version}'
        ;;
    *) exit 2 ;;
esac
MOCK

cat > mock-bin/npm <<'MOCK'
#!/usr/bin/env bash
set -e
[[ "$*" == "ci --ignore-scripts --no-audit --no-fund" ]]
mkdir -p node_modules/@playwright/test
cat > node_modules/@playwright/test/cli.js <<'NODE'
const fs = require('node:fs');
if (!process.argv.includes('--list')) process.exit(1);
fs.mkdirSync('results/blob', { recursive: true });
fs.writeFileSync('results/ctrf.json', process.env.CTRF_REPORT || JSON.stringify({
    reportFormat: 'CTRF', results: { summary: { tests: 0, passed: 0, failed: 0, skipped: 0 }, tests: [] },
}));
fs.writeFileSync('results/blob/report.zip', 'blob');
NODE
MOCK

chmod +x mock-bin/*

# Only changes to package inputs should start the PR check.
git init --quiet
git -c user.name=Test -c user.email=test@example.test commit -qm Base --allow-empty
git add tests/qit/build.cjs
git -c user.name=Test -c user.email=test@example.test commit -qm Builder
GITHUB_OUTPUT=selection bash "$tools/qit-prepare.sh" changed
grep -qx 'changed=true' selection
git add candidate.zip
git -c user.name=Test -c user.email=test@example.test commit -qm Unrelated
GITHUB_OUTPUT=unrelated bash "$tools/qit-prepare.sh" changed
[[ ! -s unrelated ]]

# The QIT selector must cover this fixture even when the product filter excludes integration tests.
mkdir -p tests/integration
touch tests/integration/fixtures.php
git add tests/integration/fixtures.php
git -c user.name=Test -c user.email=test@example.test commit -qm Fixture
GITHUB_OUTPUT=fixture-only bash "$tools/qit-prepare.sh" changed
grep -qx 'changed=true' fixture-only

# The PR filter checkout cannot fetch missing blobs after checkout drops its credentials.
printf '\n' >> tests/qit/build.cjs
git -c user.name=Test -c user.email=test@example.test commit -qm Edit -- tests/qit/build.cjs
git config uploadpack.allowFilter true
git clone -q --depth=2 --filter=blob:none --sparse "file://$fixture" sparse
(
    cd sparse
    git sparse-checkout set .github
    git rev-list --objects --missing=print HEAD | grep -Fxq "?$(git rev-parse HEAD^:tests/qit/build.cjs)"
    GIT_NO_LAZY_FETCH=1 GITHUB_OUTPUT=selection bash "$tools/qit-prepare.sh" changed
    grep -qx 'changed=true' selection
)

# The PR check needs neither registry credentials nor live stores. This fixture omits run.sh.
expect_failure 'Invalid or missing QIT phase script: ./run.sh' bash "$tools/qit-prepare.sh" check
expect_failure 'needs relative paths' env OMIT_BLOB=true bash "$tools/qit-prepare.sh" check
echo '{}' > package.json
mkdir -p tests/upgrade
touch tests/upgrade/run.sh tests/upgrade/data.php
git add tests/upgrade/run.sh
echo "module.exports = { files: ['tests/upgrade'] };" > tests/qit/package.cjs
WITH_RUNNER=true bash "$tools/qit-prepare.sh" check
[[ ! -s "$GITHUB_OUTPUT" ]]
expect_failure 'both reports' env WITH_RUNNER=true CTRF_PATH=./results/blob bash "$tools/qit-prepare.sh" check
expect_failure 'both reports' env WITH_RUNNER=true BLOB_PATH=./results/blob/report.zip bash "$tools/qit-prepare.sh" check
expect_failure 'both reports' env WITH_RUNNER=true CTRF_REPORT='{}' bash "$tools/qit-prepare.sh" check
# The package still has the directory and run.sh, but is missing this tracked file.
git add tests/upgrade/data.php
expect_failure 'Missing QIT fixture: tests/upgrade/data.php' env WITH_RUNNER=true bash "$tools/qit-prepare.sh" check
echo "module.exports = { files: ['missing.php'] };" > tests/qit/package.cjs
expect_failure 'Missing QIT fixture: missing.php' env WITH_RUNNER=true bash "$tools/qit-prepare.sh" check
expect_failure 'needs relative paths' env OMIT_BLOB=true bash "$tools/qit-prepare.sh" build
bash "$tools/qit-prepare.sh" build
PACKAGE_ARCHIVE=$(sed -n 's/^archive=//p' "$GITHUB_OUTPUT")
PACKAGE_SHA256=$(sed -n 's/^sha256=//p' "$GITHUB_OUTPUT")
export PACKAGE_ARCHIVE PACKAGE_SHA256
bash "$tools/qit-prepare.sh" test
SMOKE_MODE=assertion-fail bash "$tools/qit-prepare.sh" test
QIT_WP_VERSION=rc QIT_WC_VERSION=rc EXPECT_WP=rc EXPECT_WC=rc REQUIRE_PASS=true bash "$tools/qit-prepare.sh" test
# Without a WooCommerce RC, the tests run on the WooCommerce nightly build.
: > "$GITHUB_STEP_SUMMARY"
NO_WC_RC=true QIT_WP_VERSION=rc QIT_WC_VERSION=rc EXPECT_WP=rc EXPECT_WC=nightly REQUIRE_PASS=true bash "$tools/qit-prepare.sh" test
grep -qF 'WooCommerce nightly completed with 1 passed' "$GITHUB_STEP_SUMMARY"
expect_failure 'browser tests failed' env SMOKE_MODE=assertion-fail REQUIRE_PASS=true GITHUB_OUTPUT="$fixture/fail-outputs" bash "$tools/qit-prepare.sh" test
# A failed run still gets normalized report paths, written after the package code ran, for the upload step.
package_dir=$(sed -n 's|^ctrf=\(/.*\)/results/ctrf\.json$|\1|p' "$fixture/fail-outputs")
[[ $package_dir == "$RUNNER_TEMP"/qit-test.* ]]
[[ $(sed -n 's/^blob-dir=//p' "$fixture/fail-outputs" | tail -n 1) == "$package_dir/results/blob" ]]
expect_failure 'stay inside the package' env SMOKE_MODE=linked-report bash "$tools/qit-prepare.sh" test
expect_failure 'must run browser tests' env SMOKE_MODE=setup-fail bash "$tools/qit-prepare.sh" test
expect_failure 'must run browser tests' env SMOKE_MODE=missing-blob bash "$tools/qit-prepare.sh" test
grep -qF 'CTRF present, blob missing' "$GITHUB_STEP_SUMMARY"
: > "$RUNNER_TEMP/runs"
expect_failure 'must run browser tests' env SMOKE_MODE=download-fail bash "$tools/qit-prepare.sh" test
[[ $(cat "$RUNNER_TEMP/runs") == e2e ]]
grep -qF 'Download failed: HTTP 504' "$GITHUB_STEP_SUMMARY"
if grep -qF 'example.com/secret' "$GITHUB_STEP_SUMMARY"; then exit 1; fi
# Only a number reaches the summary.
: > "$GITHUB_STEP_SUMMARY"
expect_failure 'must run browser tests' env SMOKE_MODE=download-fail MOCK_HTTP_STATUS='"504 https://example.com/secret"' bash "$tools/qit-prepare.sh" test
if grep -qE 'Download failed|example.com/secret' "$GITHUB_STEP_SUMMARY"; then exit 1; fi
expect_failure 'successful lifecycle phases' env SMOKE_MODE=teardown-fail bash "$tools/qit-prepare.sh" test
expect_failure 'successful lifecycle phases' env SMOKE_MODE=missing-lifecycle bash "$tools/qit-prepare.sh" test

bash "$tools/qit-publish.sh"
[[ $(cat "$QIT_CALLS") == "$RELEASE_VERSION"$'\nlatest' ]]
cmp "$PACKAGE_ARCHIVE" "$REGISTRY/latest.zip"
: > "$QIT_CALLS"
bash "$tools/qit-publish.sh"
[[ ! -s "$QIT_CALLS" ]]
expect_failure 'Could not check the QIT registry' env LIST_FAIL=true bash "$tools/qit-publish.sh"
[[ ! -s "$QIT_CALLS" ]]
printf 'conflict\n' > "$REGISTRY/$RELEASE_VERSION.zip"
expect_failure 'already exists with a different digest' bash "$tools/qit-publish.sh"
[[ ! -s "$QIT_CALLS" ]]

rm -- "$REGISTRY/$RELEASE_VERSION.zip"
MARKETPLACE_VERSION=2.3.5 bash "$tools/qit-publish.sh"
[[ $(cat "$QIT_CALLS") == "$RELEASE_VERSION" ]]

: > "$QIT_CALLS"
rm -- "$REGISTRY/$RELEASE_VERSION.zip"
expect_failure 'checksum did NOT match' env CORRUPT_DOWNLOAD=true bash "$tools/qit-publish.sh"
[[ $(cat "$QIT_CALLS") == "$RELEASE_VERSION" ]]
rm -- "$REGISTRY/$RELEASE_VERSION.zip" "$REGISTRY/latest.zip"
: > "$QIT_CALLS"
expect_failure 'Expected a WooCommerce.com or WordPress.org release target' env RELEASE_TARGET=unknown bash "$tools/qit-publish.sh"
expect_failure 'Expected a WooCommerce.com or WordPress.org release target' env RELEASE_TARGET= bash "$tools/qit-publish.sh"
expect_failure 'Expected a WooCommerce.com product ID' env PRODUCT_ID= bash "$tools/qit-publish.sh"
expect_failure 'Expected a WordPress.org plugin slug' env RELEASE_TARGET=wordpress.org WP_ORG_SLUG= bash "$tools/qit-publish.sh"
[[ ! -s "$QIT_CALLS" ]]
export RELEASE_TARGET=wordpress.org WP_ORG_SLUG=wporg-example
# A distinct WordPress.org slug confirms the deployment without changing the QIT namespace.
MARKETPLACE_VERSION=2.3.3 bash "$tools/qit-publish.sh"
[[ $(cat "$QIT_CALLS") == "$RELEASE_VERSION"$'\nlatest' ]]
cmp "$REGISTRY/$RELEASE_VERSION.zip" "$REGISTRY/latest.zip"
: > "$QIT_CALLS"
printf 'newer release archive\n' > "$REGISTRY/latest.zip"
WPORG_VERSION=2.3.5 bash "$tools/qit-publish.sh"
grep -qxF 'newer release archive' "$REGISTRY/latest.zip"
grep -qF 'WordPress.org offers 2.3.5. Skipped promotion' "$GITHUB_STEP_SUMMARY"
expect_failure 'WordPress.org has not confirmed' env WPORG_VERSION=2.3.3 bash "$tools/qit-publish.sh"
expect_failure 'Could not verify the current WordPress.org release' env WPORG_VERSION=unknown bash "$tools/qit-publish.sh"
[[ ! -s "$QIT_CALLS" ]]
printf 'QIT package release checks passed.\n'
