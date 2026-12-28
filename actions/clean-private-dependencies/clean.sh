#!/usr/bin/env bash
set -euo pipefail

# The broker can save the cache and stop before it reports the key.
key=${CACHE_KEY:-$CACHE_KEY_PREFIX-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT}
cache_api="repos/$GITHUB_REPOSITORY/actions/caches"

failed=0
delete_cache() {
	local level=$1 endpoint=$2 cache=$3 output
	if output=$(gh api --silent --method DELETE "$endpoint" 2>&1); then
		return 0
	fi
	if [[ $output == *'(HTTP 404)' ]]; then
		printf 'Cache %s is already gone.\n' "$cache"
	else
		printf '%s\n' "$output" >&2
		echo "::$level::Couldn't delete private dependencies cache $cache."
		[[ $level != error ]] || failed=1
	fi
}

delete_cache error "$cache_api?key=$key" "$key"

pattern="^${CACHE_KEY_PREFIX}-([0-9]+)-[0-9]+$"
keep_after=$(($(date +%s) - KEEP_HOURS * 3600))
if caches=$(gh api --paginate --method GET "$cache_api" \
	-f key="$CACHE_KEY_PREFIX-" -F per_page=100 \
	--jq '.actions_caches[] | [.id, .key, (.created_at | sub("\\.[0-9]+"; "") | fromdateiso8601)] | @tsv'); then
	while IFS=$'\t' read -r id old_key created; do
		[[ $id =~ ^[0-9]+$ && $old_key != "$key" && $old_key =~ $pattern ]] || continue
		run_id=${BASH_REMATCH[1]}
		# This run's other caches are from earlier attempts, which have ended. Another run may still need its cache:
		# "Re-run failed jobs" restores the one from an earlier attempt.
		level=error
		if [[ $run_id != "$GITHUB_RUN_ID" ]]; then
			level=warning
			((created <= keep_after)) || continue
			if status=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run_id" --jq .status 2>&1); then
				[[ $status == completed ]] || continue
			elif [[ $status != *'(HTTP 404)' ]]; then
				printf '%s\n' "$status" >&2
				echo "::warning::Couldn't check the run that saved cache $id."
				continue
			fi
		fi
		delete_cache "$level" "$cache_api/$id" "$old_key"
	done <<< "$caches"
else
	echo '::warning::Could not list private dependencies caches.'
fi

exit "$failed"
