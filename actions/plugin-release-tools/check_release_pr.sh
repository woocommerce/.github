#!/usr/bin/env bash
# Checks that commit $2 is X.Y.0 release PR $1's head, that someone with write access approves it there, and
# that the PR meets the trunk merge requirements. For patches, see check_patch_release.sh.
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
# GitHub gives no review decision, even on an approved PR, when trunk's rules require no approval.
jq -e --arg sha "$sha" '
    .state == "OPEN" and .isDraft == false and .baseRefName == "trunk" and .headRefOid == $sha and
    (.mergeStateStatus == "CLEAN" or .mergeStateStatus == "UNSTABLE") and
    (.reviewDecision == "" or .reviewDecision == "APPROVED")
' <<< "$state" > /dev/null ||
    { echo "::error::The release PR must be open into trunk at $sha and meet the trunk merge requirements. GitHub reports: $(jq -c . <<< "$state")"; exit 1; }

bash "$(dirname "${BASH_SOURCE[0]}")/check_approval.sh" "$number" "$sha"
