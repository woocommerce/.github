#!/usr/bin/env bash
# Checks that commit $2 is release PR $1's head, that a reviewer approves it there, and that the PR
# meets the trunk merge requirements. Central also checks who approved before it deploys.
# Needs GH_TOKEN (pull requests read) and GITHUB_REPOSITORY.
set -euo pipefail

number=$1
sha=$2

for attempt in 1 2 3; do
    state=$(gh pr view "$number" --repo "$GITHUB_REPOSITORY" --json state,isDraft,baseRefName,headRefOid,mergeStateStatus,reviewDecision)
    if [[ $(jq -r .mergeStateStatus <<< "$state") != UNKNOWN || "$attempt" == 3 ]]; then
        break
    fi
    sleep 3
done
jq -e --arg sha "$sha" '
    .state == "OPEN" and .isDraft == false and .baseRefName == "trunk" and .headRefOid == $sha and
    (.mergeStateStatus == "CLEAN" or .mergeStateStatus == "UNSTABLE") and
    .reviewDecision == "APPROVED"
' <<< "$state" > /dev/null ||
    { echo "::error::The release PR must be open into trunk at $sha, be approved and meet the trunk merge requirements. GitHub reports: $(jq -c . <<< "$state")"; exit 1; }

# reviewDecision covers the PR, not a commit: also require a reviewer's latest review to approve this head.
gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$number/reviews?per_page=100" |
    jq -es --arg sha "$sha" '
        [.[][] | select(.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED")] |
        group_by(.user.id) | map(max_by(.submitted_at)) |
        any(.state == "APPROVED" and .commit_id == $sha)
    ' > /dev/null ||
    { echo "::error::No reviewer's latest review approves the release PR at $sha."; exit 1; }
