#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT

cd "$fixture"
git init --quiet
git config user.name Tester
git config user.email test@example.com
export GITHUB_ACTIONS=true
export GITHUB_ENV="$fixture/github-env"
export GITHUB_OUTPUT="$fixture/outputs"
export GITHUB_REF_NAME='gh-readonly-queue/trunk/pr-3'
export GITHUB_BASE_REF=''
export RUNNER_TEMP="$fixture/runner"
mkdir -p "$RUNNER_TEMP" changelog vendor/bin
printf '*.log\n/vendor/\n/runner/\n' > .gitignore
printf '{}\n' > package.json
printf 'Project documentation.\n' > README.md
git add .
git commit --quiet -m Base
base=$(git rev-parse HEAD)

printf '<?php\n/** @version x.x.x */\nclass Added {}\n' > plugin.php
cat > changelog/new-feature <<'ENTRY'
Significance: patch
Type: fix

Valid entry.
ENTRY
mkdir -p tests/e2e
touch tests/e2e/example.spec.js
git add .
git commit --quiet -m Feature
feature=$(git rev-parse HEAD)

printf '\nUpdated documentation.\n' >> README.md
git add README.md
git commit --quiet -m Documentation
docs=$(git rev-parse HEAD)

sed 's/x\.x\.x/1.2.3/' plugin.php > updated.php
mv updated.php plugin.php
git add plugin.php
git rm --quiet changelog/new-feature
git commit --quiet -m Release
release=$(git rev-parse HEAD)

cat > vendor/bin/changelogger <<'PHP'
<?php
$entry = file_get_contents( 'changelog/' . basename( end( $argv ) ) );
exit( $entry !== false && strpos( $entry, 'Valid entry.' ) !== false ? 0 : 1 );
PHP
chmod +x vendor/bin/changelogger

validator="$root/actions/read-merge-group/validate.sh"
expect_failure() {
    if "$@"; then
        echo "Expected failure: $*" >&2
        exit 1
    fi
}

export MERGE_GROUP_ENTRIES
MERGE_GROUP_ENTRIES=$(jq -nc --arg base "$base" --arg feature "$feature" --arg docs "$docs" --arg release "$release" '[
    { number: 1, base: $base, head: $feature, release: false, changelog: "require" },
    { number: 2, base: $feature, head: $docs, release: false, changelog: "optional" },
    { number: 3, base: $docs, head: $release, release: true, changelog: "skip" }
]')
bash "$validator" version
bash "$validator" changelog
test "$(git rev-parse HEAD)" = "$release"

# An earlier PR's fragment cannot satisfy another PR that needs an entry.
MERGE_GROUP_ENTRIES=$(jq -c '.[1].changelog = "require"' <<< "$MERGE_GROUP_ENTRIES")
expect_failure bash "$validator" changelog

# A version waiver applies only to release entries.
MERGE_GROUP_ENTRIES=$(jq -c '.[2].release = false' <<< "$MERGE_GROUP_ENTRIES")
expect_failure bash "$validator" version

# The label waives the entry requirement, but an invalid added entry still fails.
mkdir -p changelog
printf 'Invalid.\n' > changelog/bad
git add changelog/bad
git commit --quiet -m 'Invalid optional changelog'
bad=$(git rev-parse HEAD)
MERGE_GROUP_ENTRIES=$(jq -nc --arg base "$release" --arg head "$bad" '[
    { number: 4, base: $base, head: $head, changelog: "optional" }
]')
expect_failure bash "$validator" changelog
test "$(git rev-parse HEAD)" = "$bad"
test "$(git worktree list --porcelain | grep -c '^worktree ')" = 1

# A QIT change in the first entry is visible across the queue's whole range.
touch "$GITHUB_OUTPUT"
bash "$root/actions/plugin-release-tools/qit-prepare.sh" changed
test ! -s "$GITHUB_OUTPUT"
bash "$root/actions/plugin-release-tools/qit-prepare.sh" changed "$base"
grep -qx 'changed=true' "$GITHUB_OUTPUT"

# A skipped version job is a PR-only exemption. Queue exemptions run inside the job.
verdict="$root/actions/check-pr-results/action.yml"
sed -n '/^      run: |$/,$p' "$verdict" | sed '1d;s/^        //' > "$fixture/check-results.sh"
CI_RESULT=success VERSION_RESULT=skipped EVENT_NAME=pull_request bash "$fixture/check-results.sh"
CI_RESULT=success VERSION_RESULT=success EVENT_NAME=merge_group bash "$fixture/check-results.sh"
expect_failure env CI_RESULT=success VERSION_RESULT=skipped EVENT_NAME=merge_group bash "$fixture/check-results.sh"
