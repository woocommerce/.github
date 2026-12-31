#!/usr/bin/env bash
# Checks that commit $2 is release PR $1's head, that someone with write access approves it there, and
# that the PR meets the trunk merge requirements. Central checks more about who approved before it deploys.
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

# Prints each reviewer's latest decision. Changes requested come first: they block, whoever approved.
reviews=$(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$number/reviews?per_page=100") ||
    { echo "::error::Could not read the reviews of the release PR."; exit 1; }
decisions=$(jq -rs --arg sha "$sha" '
    [.[][] | select(.user != null) | select(.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED")] |
    sort_by(.id) | group_by(.user.id) | map(last) |
    (.[] | select(.state == "CHANGES_REQUESTED") | "changes \(.user.type) \(.user.id) \(.user.login)"),
    (.[] | select(.state == "APPROVED" and .commit_id == $sha) | "approved \(.user.type) \(.user.id) \(.user.login)")
' <<< "$reviews")

# Anyone can review a public repository's PR, so only people with write access count. The answer must be
# about the reviewer's account, in case their login changed hands. A bot's access isn't looked up: its
# approval doesn't count and its change request blocks.
while read -r verdict type id reviewer; do
    [[ -n "$reviewer" ]] || continue
    permission=
    if [[ "$type" == User ]]; then
        permission=$(gh api "repos/$GITHUB_REPOSITORY/collaborators/$reviewer/permission" |
            jq -er --argjson id "$id" 'select(.user.id == $id) | .permission') ||
            { echo "::error::Could not read $reviewer's access to $GITHUB_REPOSITORY."; exit 1; }
    fi
    case "$verdict:$permission" in
        approved:admin | approved:write) exit 0 ;;
        approved:* | changes:read | changes:none) ;;
        *) echo "::error::$reviewer requested changes on the release PR. They need to approve it, or someone needs to dismiss their review."; exit 1 ;;
    esac
done <<< "$decisions"
echo "::error::The release PR needs an approval at $sha from someone with write access."
exit 1
