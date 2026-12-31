#!/usr/bin/env bash
# Finds the commit to release for patch version $1 and checks that what someone approved is what landed.
# Central opens a preparation PR (prepare/X.Y.Z-<base>) into release/X.Y. The commit it was merged as is the
# release: the branch's tip, or the version's tag if an earlier build already tagged it. With $2, the
# commit must be that one. Central checks this again, and that its own app opened the PR.
# Writes commit and pull-request to GITHUB_OUTPUT.
# Needs GH_TOKEN (contents and pull requests read) and GITHUB_REPOSITORY.
set -euo pipefail

version=$1
expected=${2:-}
line=release/${version%.*}
again="Press Prepare release for $version again in Releases V2, then have someone approve its new PR and merge it."

fail() {
    echo "::error::$1"
    exit 1
}

# Prints the commit that a ref such as tags/1.2.3 points at, or nothing if there's no such ref.
commit_at() {
    gh api "repos/$GITHUB_REPOSITORY/git/matching-refs/$1" |
        jq -r --arg ref "refs/$1" '.[] | select(.ref == $ref) | if .object.type == "commit" then .object.sha else error("Not a commit") end'
}

# Prints a commit's tree and parents.
contents() {
    gh api "repos/$GITHUB_REPOSITORY/git/commits/$1" | jq -er '[.tree.sha, .parents[].sha] | join(" ")'
}

commit=$(commit_at "tags/$version") || fail "Could not read tag $version."
if [[ -n "$commit" ]]; then
    again="$version is already tagged, so it can't be prepared again. See the troubleshooting table in release-central's README."
else
    commit=$(commit_at "heads/$line") || fail "Could not read $line."
fi
[[ "$commit" =~ ^[a-f0-9]{40}$ ]] || fail "$line doesn't exist."
if [[ -n "$expected" && "$commit" != "$expected" ]]; then
    fail "$version is at $commit now, not at $expected, which this build checked. $again"
fi

pulls=$(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls?state=closed&base=$line&per_page=100") ||
    fail "Could not list the pull requests into $line."
pr=$(jq -s --arg repo "$GITHUB_REPOSITORY" --arg line "$line" --arg version "$version" '
    [.[][] | select(.merged_at != null and .base.ref == $line and .head.repo.full_name == $repo) |
        select(.head.ref | startswith("prepare/\($version)-") and (ltrimstr("prepare/\($version)-") | test("^[a-f0-9]{12}$")))] |
    sort_by(.merged_at) | last // {}
' <<< "$pulls")
jq -e --arg commit "$commit" '.merge_commit_sha == $commit and .user.type == "Bot"' <<< "$pr" > /dev/null ||
    fail "$commit isn't the merge of a $version preparation PR that central opened. Anything merged into $line after that PR needs a new one. $again"
number=$(jq -er .number <<< "$pr")
head=$(jq -er .head.sha <<< "$pr")
merged_at=$(jq -er .merged_at <<< "$pr")
prepared_on=$(jq -er '.head.ref[-12:]' <<< "$pr")

# The approved commit sat directly on the commit that the merge landed on, so nothing else got in.
landed=$(contents "$commit") || fail "Could not read $commit."
approved=$(contents "$head") || fail "Could not read $head."
read -r landed_tree landed_on _ <<< "$landed"
read -r approved_tree approved_on others <<< "$approved"
if [[ "$landed_on" != "$prepared_on"* || "$landed_tree $landed_on" != "$approved_tree $approved_on" || -n "$others" ]]; then
    fail "Pull request #$number landed as $commit, which isn't what was approved at $head: $line changed after it was prepared, or the PR did. $again"
fi

# A merged PR can't be approved for its release any more.
bash "$(dirname "${BASH_SOURCE[0]}")/check_approval.sh" "$number" "$head" "$merged_at" || {
    echo "$again"
    exit 1
}

{
    echo "commit=$commit"
    echo "pull-request=$number"
} >> "$GITHUB_OUTPUT"
