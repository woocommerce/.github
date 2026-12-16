#!/usr/bin/env bash
set -euo pipefail

action_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
path_list=$(mktemp)
trap 'rm -f -- "$path_list"' EXIT

git diff --name-only -z --diff-filter=ACM "$1" -- '*.php' > "$path_list"
files=()
while IFS= read -r -d '' file; do
    files+=( "$file" )
done < "$path_list"

if [ "${#files[@]}" -eq 0 ]; then
    echo "No PHP files changed."
    exit 0
fi

bash "$action_dir/version_updated.sh" "${files[@]}"
