#!/usr/bin/env bash
set -euo pipefail

# Match the prefix passed to the broker in plugin-trunk-ci-private-deps.yml.
prefix=trunk-private-dependencies
key=${DEPENDENCIES_CACHE_KEY:-$prefix-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT}
cache_api="repos/$GITHUB_REPOSITORY/actions/caches"

delete_cache() {
	local endpoint=$1 cache=$2 output
	if output=$(gh api --silent --method DELETE "$endpoint" 2>&1); then
		return 0
	fi
	if [[ $output == *'(HTTP 404)' ]]; then
		printf 'Cache %s is already gone.\n' "$cache"
	else
		printf '%s\n' "$output" >&2
		echo "::error::Couldn't delete private dependencies cache $cache."
		return 1
	fi
}

failed=0
query=$(jq -rn --arg key "$key" --arg ref "$GITHUB_REF" '"key=\($key | @uri)&ref=\($ref | @uri)"')
delete_cache "$cache_api?$query" "$key" || failed=1

# Only this namespace uses the all-jobs retry policy. Check the original attempt before deleting.
pattern="^${prefix}-([0-9]+)-([0-9]+)$"
if caches=$(gh api --paginate --method GET "$cache_api" \
	-f key="$prefix-" -F per_page=100 --jq '.actions_caches[] | [.id, .key] | @tsv'); then
	while IFS=$'\t' read -r id old_key; do
		[[ $id =~ ^[0-9]+$ && $old_key != "$key" && $old_key =~ $pattern ]] || continue
		run_id=${BASH_REMATCH[1]}
		attempt=${BASH_REMATCH[2]}
		if status=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run_id/attempts/$attempt" --jq .status); then
			if [[ $status == completed ]]; then
				delete_cache "$cache_api/$id" "$old_key" || failed=1
			fi
		else
			echo "::warning::Couldn't verify the run attempt for cache $id."
		fi
	done <<< "$caches"
else
	echo '::warning::Could not list trunk dependency caches.'
fi

exit "$failed"
