#!/usr/bin/env bash

set -euo pipefail

shared_root=$(cd "$(dirname "$0")/.." && pwd)
actions="$shared_root/actions"
parser="$actions/read-pr-versions/parse-commit-message-args.js"
version_check="$actions/check-version/version_updated.sh"
changelog_check="$actions/check-changelog/check_changelog.sh"

expect_failure() {
    local output
    if output=$("$@" 2>&1); then
        printf '%s\n' "$output"
        echo "Expected failure: $*" >&2
        exit 1
    fi
}

subject='Check versions --test-wc-version=9.7.0-rc.1 --test-wp-version=nightly --test-php-version=8.4 --test-php-version=8.5'
[[ $(node "$parser" "$subject" wc-version __default__) == '9.7.0-rc.1' ]]
[[ $(node "$parser" "$subject" wp-version __default__) == 'nightly' ]]
[[ $(node "$parser" "$subject" php-version __default__) == '8.4' ]]
[[ $(node "$parser" 'No override' wc-version __default__) == '__default__' ]]
expect_failure node "$parser" "$subject"

fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
cd -P "$fixture"
git init --quiet --initial-branch=trunk
git -c user.name=Test -c user.email=test@example.test commit --quiet --allow-empty -m Base
git update-ref refs/remotes/origin/trunk HEAD
git switch --quiet --create change

# Coverage belongs to the individual test leg, including integration-only legs.
coverage="$actions/report-coverage/summary.py"
mkdir coverage
echo '{"config":{"wooLocalCi":{"jsCoverage":true}},"scripts":{"test:js":"vitest run"}}' > package.json
export PHP_COVERAGE=true
echo '<coverage><project><metrics statements="4" coveredstatements="1"/></project></coverage>' > coverage/clover.xml
[[ $(python3 "$coverage" coverage-php-integration success) == 'PHP line coverage: 1/4 (25.0%)' ]]
[[ $(python3 "$coverage" coverage-php-integration failure) == 'PHP line coverage: 1/4 (25.0%)' ]]
[[ $(python3 "$coverage" coverage-js success) == 'JS line coverage: 1/4 (25.0%)' ]]
echo '<coverage><project><metrics statements="0" coveredstatements="0"/></project></coverage>' > coverage/clover.xml
expect_failure python3 "$coverage" coverage-php-integration success
[[ $(PHP_COVERAGE=false python3 "$coverage" coverage-php-unit success) == 'PHP line coverage: no statements' ]]
: > coverage/clover.xml
expect_failure python3 "$coverage" coverage-php-unit success
PHP_COVERAGE=false python3 "$coverage" coverage-php-unit success
echo '<?xml version="1.0" encoding="bogus"?><coverage/>' > coverage/clover.xml
expect_failure python3 "$coverage" coverage-php-unit success
python3 "$coverage" coverage-php-unit failure
for invalid_metrics in '<metrics statements="4" coveredstatements="9"/>' ''; do
    printf '<coverage><project>%s</project></coverage>\n' "$invalid_metrics" > coverage/clover.xml
    if coverage_error=$(python3 "$coverage" coverage-php-unit success 2>&1); then
        echo "Invalid Clover metrics should fail the job." >&2
        exit 1
    fi
    if [[ $coverage_error != *'::error::PHP coverage:'*'has invalid metrics.' ]]; then
        printf '%s\n' "$coverage_error" >&2
        exit 1
    fi
done
rm coverage/clover.xml
if python3 "$coverage" coverage-php-unit success > coverage-summary 2>/dev/null; then
    echo "Missing PHP coverage should fail the job." >&2
    exit 1
fi
grep -q 'coverage/clover.xml is missing' coverage-summary
python3 "$coverage" coverage-php-unit failure
unset PHP_COVERAGE
PHP_COVERAGE=false python3 "$coverage" coverage-php-unit success

expect_failure python3 "$coverage" coverage-js success
python3 "$coverage" coverage-js failure
python3 "$coverage" coverage-js skipped
echo '{"config":{"wooLocalCi":{"jsCoverage":true}}}' > package.json
expect_failure python3 "$coverage" coverage-js success
echo '{"config":{"wooLocalCi":{"jsCoverage":false}},"scripts":{"test:js":"vitest --coverage"}}' > package.json
python3 "$coverage" coverage-js success
echo '{"scripts":{"test:js":"vitest --coverage --coverage.reporter=text"}}' > package.json
python3 "$coverage" coverage-js success
echo '{"scripts":{"test:js":"vitest"}}' > package.json
python3 "$coverage" coverage-js success
for package_json in '{"config":null}' '{"config":{"wooLocalCi":true}}'; do
    echo "$package_json" > package.json
    if config_error=$(python3 "$coverage" coverage-js success 2>&1); then
        echo "Malformed coverage config should fail the job." >&2
        exit 1
    fi
    if [[ $config_error != '::error::package.json config'*' must be an object.' ]]; then
        printf '%s\n' "$config_error" >&2
        exit 1
    fi
done
rm package.json

# Run the actual reusable workflow's prepare step against both runner interfaces.
awk '
    /^      - name: Setup Environment$/ { step = 1; next }
    step && /^      - name: / { exit }
    step && /^        run: \|$/ { run = 1; next }
    run && /^          / { print substr($0, 11) }
' "$shared_root/.github/workflows/plugin-e2e.yml" > prepare-e2e.sh
test -s prepare-e2e.sh
mkdir -p bin
touch candidate.zip
cat > bin/e2e.sh <<'BASH'
set -u
[[ $1 == prepare && $PHP_VERSION == "$EXPECTED_PHP" ]] || exit 1
if [[ -n "$EXPECTED_PHP" ]]; then
    [[ ${E2E_PHP_VERSION:-} == "$EXPECTED_PHP" ]] || exit 1
else
    [[ -z ${E2E_PHP_VERSION+x} ]] || exit 1
fi
BASH
for php_version in '' 8.2; do
    env -u E2E_PHP_VERSION PHP_VERSION="$php_version" EXPECTED_PHP="$php_version" E2E_PLUGIN_ZIP="$fixture/candidate.zip" bash -e prepare-e2e.sh
done

# Run the artifact-expiry step against an API response that is briefly unavailable.
awk '
    /^      - name: Get the download expiry date$/ { step = 1; next }
    step && /^      - name: / { exit }
    step && /^        run: \|$/ { run = 1; next }
    run && /^          / { print substr($0, 11) }
' "$shared_root/.github/workflows/plugin-test-the-build.yml" > get-download-expiry.sh
test -s get-download-expiry.sh
mkdir -p fake-bin
cat > fake-bin/gh <<'BASH'
#!/usr/bin/env bash
count=0
if [[ -f $GH_CALLS ]]; then
    read -r count < "$GH_CALLS"
fi
count=$((count + 1))
printf '%s\n' "$count" > "$GH_CALLS"
if ((count < 3)); then
    exit 1
fi
printf '%s\n' '2026-12-31'
BASH
cat > fake-bin/sleep <<'BASH'
#!/usr/bin/env bash
exit 0
BASH
chmod +x fake-bin/gh fake-bin/sleep
export GH_CALLS="$fixture/gh-calls"
export GITHUB_OUTPUT="$fixture/expiry-output"
export GITHUB_REPOSITORY='woocommerce/example'
export ARTIFACT_ID=123
PATH="$fixture/fake-bin:$PATH" bash -e get-download-expiry.sh
grep -qFx '3' "$GH_CALLS"
grep -qFx 'date=2026-12-31' "$GITHUB_OUTPUT"

# Only a newer PR head supersedes the comment, even if the merge commit has changed.
awk '
    /^      - name: Find and update the preview comment$/ { step = 1; next }
    step && /^        run: \|$/ { run = 1; next }
    run && /^          / { print substr($0, 11) }
' "$shared_root/.github/workflows/plugin-test-the-build.yml" > post-preview.sh
cat > fake-bin/gh <<'BASH'
#!/usr/bin/env bash
case "$*" in
    *"--jq .head.sha") echo current ;;
    *"--method POST"*) touch "$RUNNER_TEMP/posted" ;;
    *"--paginate"*) ;;
    *) exit 1 ;;
esac
BASH
for head in older current; do
    PATH="$fixture/fake-bin:$PATH" PR_NUMBER=1 COMMENT=YQ== RUNNER_TEMP="$fixture" PR_HEAD_SHA="$head" GITHUB_SHA=merge bash -e post-preview.sh
    [[ "$head" == current ]] || test ! -f posted
done
test -f posted

printf '<?php\n/** @version x.x.x */\nfinal class Updated {}\n' > 'Updated class.php'
printf '<?php\nenum Missing {}\n' > 'Missing version.php'
GITHUB_ACTIONS=false bash "$version_check" 'Updated class.php'
expect_failure env GITHUB_ACTIONS=false bash "$version_check" 'Missing version.php'

# The branches on which release-central only writes versions are skipped, but not a fork's (no name).
sed -n '/^      run: |$/,$p' "$actions/check-version/action.yml" | sed '1d; s/^        //' > "$fixture/check-version.sh"
git add 'Missing version.php'
git -c user.name=Test -c user.email=test@example.test commit --quiet -m 'Add a class'
for branch in prepare/1.2.0-0123456789ab update-trunk/1.3.0-dev; do
    OWN_BRANCH="$branch" BASE_REF=trunk bash -e "$fixture/check-version.sh"
done
for branch in '' fix/prepare/1; do
    if OWN_BRANCH="$branch" BASE_REF=trunk GITHUB_ACTIONS=false GITHUB_ACTION_PATH="$actions/check-version" \
        bash -e "$fixture/check-version.sh" > log 2>&1; then
        echo "Expected the check to run on '$branch'." >&2
        exit 1
    fi
    grep -qFx 'Missing version.php' log
done
rm log
git reset --quiet HEAD~

mkdir -p changelog vendor/bin
printf '{}\n' > package.json
export GITHUB_ENV="$fixture/github-env"
export GITHUB_REF_NAME='1/merge'
export GITHUB_BASE_REF=trunk
expect_failure env GITHUB_ACTIONS=true bash "$version_check" 'Missing version.php'
grep -qFx 'FAILED_FILES=Missing version.php ' "$GITHUB_ENV"

# The docblock before the first class, interface, trait or enum must hold the tag.
# A file with no such declaration passes.
version_case() {
    printf '<?php\n%b\n' "$3" > "$2.php"
    if [[ $1 == passes ]]; then
        GITHUB_ACTIONS=true bash "$version_check" "$2.php"
    else
        expect_failure env GITHUB_ACTIONS=true bash "$version_check" "$2.php"
    fi
}
tagged='/**\n * @version x.x.x\n */'
untagged='/**\n * @version 1.0.0\n */'
version_case passes 'tagged class' "$tagged\nclass Foo {}"
version_case fails 'untagged class' "$untagged\nclass Foo {}"
version_case passes 'tag in the file header' "$tagged\n\n$untagged\nclass Foo {}"
version_case fails 'tag only on a later class' "$untagged\nclass One {}\n$tagged\nclass Two {}"
version_case fails 'tag only after the class' "$untagged\nclass Foo {\n\t$tagged\n\tpublic function a() {}\n}"
version_case fails 'abstract' "$untagged\nabstract class Foo {}\n$tagged"
version_case fails 'final' "$untagged\nfinal class Foo {}\n$tagged"
version_case fails 'interface' "$untagged\ninterface Foo {}\n$tagged"
version_case fails 'trait' "$untagged\ntrait Foo {}\n$tagged"
version_case fails 'enum' "$untagged\nenum Foo {}\n$tagged"
version_case fails 'indented, tab after class' "if ( true ) {\n\t$untagged\n\tclass\tFoo_2 {}\n}\n$tagged"
version_case passes 'no declaration' "$untagged\nfunction foo() {}"

# Verify the wrapper invokes Changelogger on each selected file.
cat > vendor/bin/changelogger <<'PHP'
<?php
$expected = array( 'validate' );
if ( getenv( 'GITHUB_ACTIONS' ) === 'true' ) {
    $expected[] = '--gh-action';
}
$expected[] = '--basedir=' . getcwd();
$expected[] = 'changelog/entry';
exit( array_slice( $argv, 1 ) === $expected ? 0 : 1 );
PHP
chmod +x vendor/bin/changelogger
GITHUB_ACTIONS=true bash "$changelog_check" --optional
expect_failure env GITHUB_ACTIONS=true bash "$changelog_check"

printf 'Significance: patch\nType: fix\n\nOne line.\n' > changelog/entry
GITHUB_ACTIONS=false bash "$changelog_check" origin/trunk
GITHUB_ACTIONS=true bash "$changelog_check" --optional
git add changelog/entry
GITHUB_ACTIONS=false bash "$changelog_check"
expect_failure env GITHUB_ACTIONS=true bash "$changelog_check"
git -c user.name=Test -c user.email=test@example.test commit --quiet -m Entry
GITHUB_ACTIONS=true bash "$changelog_check"
GITHUB_ACTIONS=true bash "$changelog_check" --all

# Install the same scripts using only Composer. The changelog check still uses package.json to find the plugin root.
SHARED_ROOT="$shared_root" php <<'PHP' > composer.json
<?php
echo json_encode(
    array(
        'repositories' => array(
            array(
                'type' => 'path',
                'url' => getenv( 'SHARED_ROOT' ),
                'options' => array(
                    'symlink' => false,
                    'versions' => array( 'woocommerce/extension-checks' => '1.0.0' ),
                ),
            ),
            array( 'packagist.org' => false ),
        ),
        'require-dev' => array( 'woocommerce/extension-checks' => '1.0.0' ),
    )
);
PHP
COMPOSER_HOME="$fixture/composer-home" COMPOSER_DISABLE_NETWORK=1 composer update --no-interaction --no-progress
GITHUB_ACTIONS=false ./vendor/bin/check_changelog.sh --all

printf 'Extra line.\n' >> changelog/entry
expect_failure env GITHUB_ACTIONS=true bash "$changelog_check" --optional
expect_failure env GITHUB_ACTIONS=true bash "$changelog_check" --all
expect_failure env GITHUB_ACTIONS=false ./vendor/bin/check_changelog.sh --optional

rm package.json
GITHUB_ACTIONS=false ./vendor/bin/version_updated.sh 'Updated class.php'
expect_failure env GITHUB_ACTIONS=false ./vendor/bin/version_updated.sh 'Missing version.php'
