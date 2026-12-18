#!/usr/bin/env bash
set -euo pipefail

action_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(pwd)
checkout=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/merge-group.XXXXXX")
trap 'git -C "$root" worktree remove --force "$checkout"' EXIT

# Keep the caller's checkout at the event SHA. Validate each queued tree against
# its predecessor so one pull request cannot satisfy or waive another's check.
git -c core.hooksPath=/dev/null worktree add --quiet --detach "$checkout" HEAD
if [[ "$1" == changelog ]]; then
    ln -s "$root/vendor" "$checkout/vendor"
fi
cd "$checkout"

entries=$(jq -ce '.[]' <<< "$MERGE_GROUP_ENTRIES")
while IFS= read -r entry; do
    base=$(jq -r '.base' <<< "$entry")
    head=$(jq -r '.head' <<< "$entry")
    number=$(jq -r '.number' <<< "$entry")
    git merge-base --is-ancestor "$base" "$head"
    if [[ "$1" == version ]]; then
        if [[ $(jq -r '.release' <<< "$entry") == true ]]; then
            echo "PR #$number: release branch, version tags may use the release version."
            continue
        fi
        git -c core.hooksPath=/dev/null switch --quiet --detach "$head"
        echo "PR #$number: checking version tags."
        bash "$action_dir/../check-version/check_changed_versions.sh" "$base..HEAD"
    else
        mode=$(jq -r '.changelog' <<< "$entry")
        echo "PR #$number: changelog validation mode is $mode."
        case "$mode" in
            skip) continue ;;
            optional) options=( --optional ) ;;
            require) options=() ;;
            *) echo "::error::Unknown changelog validation mode."; exit 1 ;;
        esac
        git -c core.hooksPath=/dev/null switch --quiet --detach "$head"
        bash "$action_dir/../check-changelog/check_changelog.sh" ${options[@]+"${options[@]}"} "$base"
    fi
done <<< "$entries"
