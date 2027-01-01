#!/usr/bin/env bash
set -euo pipefail

output=${1:?Provide a destination for the example ZIP.}
root=$(cd "$(dirname "$0")/.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT

# Run each PR workflow's verdict with a required integration job and optional E2E.
export CI_EXPECTED='{"integration-tests":true,"e2e-tests":false}'
export CI_FORK_SKIPPED='{}'
export CI_DRAFT=false
for workflow in "$root"/.github/workflows/plugin-pr-ci{,-private-deps}.yml; do
    sed -n "/^            node <<'NODE'$/,/^            NODE$/p" "$workflow" | sed '1d;$d' > "$fixture/verdict.cjs"
    test -s "$fixture/verdict.cjs"
    CI_RESULTS='{"integration-tests":{"result":"success"},"e2e-tests":{"result":"skipped"}}' node "$fixture/verdict.cjs"
    for result in skipped failure missing; do
        results='{"e2e-tests":{"result":"skipped"}}'
        if [[ $result != missing ]]; then
            results=$(jq -c --arg result "$result" '. + {"integration-tests": {result: $result}}' <<< "$results")
        fi
        if CI_RESULTS="$results" node "$fixture/verdict.cjs" > "$fixture/log"; then
            echo "Expected $workflow to reject a $result integration job." >&2
            exit 1
        fi
        grep -Fq "integration-tests: $result (required check failed)" "$fixture/log"
    done
done

# Use a local copy of the broker cache, without a broker token.
cd "$fixture"
mkdir -p example deps/woocommerce/all-plugins
echo '<?php' > example/example.php
zip -q deps/woocommerce/all-plugins/example.zip example/example.php
DEPS="$fixture/deps" RUNNER_TEMP="$fixture" GITHUB_ENV="$fixture/env" PLUGINS='' \
    bash "$root/actions/unpack-private-dependencies/unpack.sh"
cmp example/example.php plugins/example/example.php
cd - > /dev/null
cp "$fixture/plugin-zips/example.zip" "$output"

# Only a development version may have another stable tag than its own.
cd "$fixture"
awk '
    /^      - name: Let a development version have another stable tag$/ { step = 1; next }
    step && /^      - name: / { exit }
    step && /^        run: \|$/ { run = 1; next }
    run && /^          / { print substr($0, 11) }
' "$root/.github/workflows/plugin-check.yml" > stable-tag.sh
test -s stable-tag.sh
for version in 1.3.0-dev '1.3.0-dev */' 1.3.0; do
    printf '<?php\n/**\n * Plugin Name: Example\n * Version: %s\n * Version: 1.0.0-dev\n */\n' "$version" > example/example.php
    : > ignored
    PLUGIN_DIR=example MAIN_FILE=example.php GITHUB_OUTPUT=ignored bash -e stable-tag.sh
    [[ $(cat ignored) == "$([[ $version != *-dev* ]] || echo ignore-code=stable_tag_mismatch)" ]]
done
cd - > /dev/null

# Plain PHPUnit: release, all-plugins and unknown-source plugins fail the leg, and WordPress.org plugins download
# through the action with no cache key, which rejects a pinned version.
cd "$fixture"
awk '
    /^      - name: Require WordPress.org plugins$/ { step = 1; next }
    step && /^      - name: / { exit }
    step && /^        run: \|$/ { run = 1; next }
    run && /^          / { print substr($0, 11) }
' "$root/.github/workflows/plugin-phpunit.yml" > require-wporg.sh
test -s require-wporg.sh
plugins='[{"slug":"wporg-plugin","source":"wordpress.org","suites":["integration"],"dirEnv":"WPORG_PLUGIN_DIR","requireEnv":"WPORG_PLUGIN_REQUIRED","hookOnly":false},{"slug":"release-plugin","source":"release","suites":["unit"]}]'
SUITE=integration PLUGINS="$plugins" bash -e require-wporg.sh
if SUITE=unit PLUGINS="$plugins" bash -e require-wporg.sh > log; then
    echo 'Expected plain PHPUnit to reject a release plugin.' >&2
    exit 1
fi
grep -Fq '::error::release-plugin comes from a private repository: use the -private-deps variant' log
if SUITE=unit PLUGINS='[{"slug":"odd-plugin","source":"elsewhere","suites":["unit"]}]' bash -e require-wporg.sh > log; then
    echo 'Expected plain PHPUnit to reject an unknown source.' >&2
    exit 1
fi
grep -Fqx '::error::Unknown source for odd-plugin.' log

mkdir -p wporg-plugin fake-bin
echo '<?php' > wporg-plugin/wporg-plugin.php
zip -q wporg-plugin.zip wporg-plugin/wporg-plugin.php
cat > fake-bin/curl <<'BASH'
#!/usr/bin/env bash
while [[ $# -gt 0 && $1 != --output ]]; do shift; done
[[ $3 == https://downloads.wordpress.org/plugin/wporg-plugin.latest-stable.zip ]] || exit 1
cp "$FIXTURE/wporg-plugin.zip" "$2"
BASH
chmod +x fake-bin/curl
rm -rf plugins plugin-zips
: > env
PATH="$fixture/fake-bin:$PATH" FIXTURE="$fixture" DEPS='' RUNNER_TEMP="$fixture" GITHUB_ENV="$fixture/env" \
    SUITE=integration PLUGINS="$plugins" VERSIONS='{}' bash "$root/actions/unpack-private-dependencies/unpack.sh"
cmp wporg-plugin/wporg-plugin.php plugins/wporg-plugin/wporg-plugin.php
grep -Fqx "WPORG_PLUGIN_DIR=$fixture/plugins/wporg-plugin" env
grep -Fqx WPORG_PLUGIN_REQUIRED=1 env
if PATH="$fixture/fake-bin:$PATH" FIXTURE="$fixture" DEPS='' RUNNER_TEMP="$fixture" GITHUB_ENV="$fixture/env" \
    SUITE=integration PLUGINS="$plugins" VERSIONS='{"wporg-plugin":"1.0.0"}' \
    bash "$root/actions/unpack-private-dependencies/unpack.sh" > log 2>&1; then
    echo 'Expected a pinned WordPress.org plugin to fail.' >&2
    exit 1
fi
grep -Fq '::error::wporg-plugin: a leg can pin only release plugins.' log
cd - > /dev/null
