#!/usr/bin/env bash
# Checks that someone with write access approves commit $2 of pull request $1, and that nobody with write
# access requests changes. With $3, a time such as 2026-01-31T12:00:00Z, they also have to approve it by then.
# Central checks more about who approved before it deploys.
# Needs GH_TOKEN (pull requests read) and GITHUB_REPOSITORY.
set -euo pipefail

number=$1
sha=$2
before=${3:-9999}

# Prints each reviewer's latest decision. Changes requested come first: they block, whoever approved.
reviews=$(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$number/reviews?per_page=100") ||
    { echo "::error::Could not read the reviews of pull request #$number."; exit 1; }
decisions=$(jq -rs --arg sha "$sha" --arg before "$before" '
    [.[][] | select(.user != null) | select(.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED")] |
    sort_by(.id) | group_by(.user.id) |
    (.[] | last | select(.state == "CHANGES_REQUESTED") | "changes \(.user.type) \(.user.id) \(.user.login)"),
    # What someone decided in the second of the merge can have come first, so it counts unless it approves.
    (.[] | select(last.state == "APPROVED") | map((.submitted_at // "9999") as $at |
        select($at < $before or ($at == $before and .state != "APPROVED"))) | last |
        select(.state == "APPROVED" and .commit_id == $sha) | "approved \(.user.type) \(.user.id) \(.user.login)")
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
        *) echo "::error::$reviewer requested changes on pull request #$number. They need to approve it, or someone needs to dismiss their review."; exit 1 ;;
    esac
done <<< "$decisions"
echo "::error::Pull request #$number needs an approval at $sha from someone with write access${3:+, given before it was merged}."
exit 1
