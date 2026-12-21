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

# Exercise the resolver's outputs, including a release at the end of a mixed group.
mkdir -p "$RUNNER_TEMP/bin"
cat > "$RUNNER_TEMP/bin/gh" <<'STUB'
#!/usr/bin/env bash
case "$*" in
    "api graphql --paginate --slurp "*) cat "$RUNNER_TEMP/queue.json" ;;
    "api --paginate repos/woocommerce/plugin/issues/1/labels --jq .[].name") ;;
    "api --paginate repos/woocommerce/plugin/issues/2/labels --jq .[].name") echo "no changelog" ;;
    *) echo "Unexpected gh arguments: $*" >&2; exit 1 ;;
esac
STUB
chmod +x "$RUNNER_TEMP/bin/gh"
jq -n --arg base "$base" --arg feature "$feature" --arg docs "$docs" --arg release "$release" '
    def entry($number; $parent; $head; $branch): {
        baseCommit: {oid: $parent}, headCommit: {oid: $head},
        pullRequest: {number: $number, baseRefName: "trunk", headRefName: $branch, headRepository: {nameWithOwner: "woocommerce/plugin"}}
    };
    [{data: {repository: {mergeQueue: {entries: {nodes: [
        entry(1; $base; $feature; "feature"),
        entry(2; $feature; $docs; "docs"),
        entry(3; $docs; $release; "release/1.2.3")
    ]}}}}}]' > "$RUNNER_TEMP/queue.json"

resolve_group() {
    jq -n --arg base "$1" --arg head "$release" \
        '{merge_group: {base_ref: "refs/heads/trunk", base_sha: $base, head_sha: $head}}' > "$RUNNER_TEMP/event.json"
    : > "$RUNNER_TEMP/group"
    PATH="$RUNNER_TEMP/bin:$PATH" GITHUB_REPOSITORY=woocommerce/plugin READ_CHANGELOG_LABELS=true \
        GITHUB_EVENT_PATH="$RUNNER_TEMP/event.json" GITHUB_OUTPUT="$RUNNER_TEMP/group" \
        node "$root/actions/read-merge-group/queue.cjs"
    MERGE_GROUP_ENTRIES=$(sed -n 's/^entries=//p' "$RUNNER_TEMP/group")
}

export MERGE_GROUP_ENTRIES
resolve_group "$docs"
grep -qx 'check-changelog=false' "$RUNNER_TEMP/group"
jq -e 'map(.changelog) == ["skip"]' <<< "$MERGE_GROUP_ENTRIES" > /dev/null

resolve_group "$base"
grep -qx 'check-changelog=true' "$RUNNER_TEMP/group"
jq -e 'map(.changelog) == ["require", "optional", "skip"]' <<< "$MERGE_GROUP_ENTRIES" > /dev/null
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
