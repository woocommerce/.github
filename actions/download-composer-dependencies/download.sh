#!/usr/bin/env bash
set -euo pipefail

[[ -f composer.lock ]] || exit 0
log=$(mktemp "$RUNNER_TEMP/composer-download.XXXXXX")
trap 'rm -f "$log"' EXIT

# Keep plugin installation and script execution in the caller's single install.
for attempt in 1 2 3; do
    if composer install --download-only --no-plugins --no-scripts --prefer-dist --no-progress --no-ansi --no-interaction > "$log" 2>&1; then
        exit 0
    else
        status=$?
    fi
    cat "$log" >&2
    # Composer downloads in parallel. A permanent failure rules out retrying the batch.
    transient='HTTP/[0-9.]+ (502|503|504)\b'
    if (( status != 100 )) || ! grep -Eq "could not be downloaded \($transient" "$log" ||
        grep -Ev "$transient" "$log" | grep -E 'Failed to download |HTTP(/[0-9.]+)? [45][0-9]{2}\b' >/dev/null; then
        exit "$status"
    fi
    printf 'Composer dependency download returned HTTP 5xx (attempt %s/3).\n' "$attempt" >> "$GITHUB_STEP_SUMMARY"
    if (( attempt == 3 )); then exit "$status"; fi
    sleep "$(( attempt * 2 ))"
done
