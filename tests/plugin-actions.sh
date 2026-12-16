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
