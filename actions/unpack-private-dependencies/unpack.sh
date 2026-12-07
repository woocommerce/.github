#!/usr/bin/env bash
# Unpacks private plugins from the broker's artifact ($DEPS). See action.yml.
set -euo pipefail

plugins_dir="$RUNNER_TEMP/plugins"
zips_dir="$RUNNER_TEMP/plugin-zips"
mkdir -p "$plugins_dir" "$zips_dir"
{
	echo "WOO_PRIVATE_PLUGINS_DIR=$plugins_dir"
	echo "WOO_PRIVATE_PLUGIN_ZIPS_DIR=$zips_dir"
} >> "$GITHUB_ENV"

slug_re='^[a-z0-9]+(-[a-z0-9]+)*$'

# The newest release older than $2 among those the artifact holds for woocommerce/$1: the broker
# can't list releases, so .github/a8c-apps.json lists the one a below-minimum leg needs.
below() {
	find "$DEPS/woocommerce/$1/releases" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; 2>/dev/null |
		grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | { cat; echo "$2"; } | sort -V -u |
		awk -v minimum="$2" '$0 == minimum { print previous; exit } { previous = $0 }'
}

# Copies $2 to the ZIP folder as $1.zip, then unpacks its $1/ folder, alone, into the plugin folder.
unpack() {
	local slug=$1 src=$2 zip staging
	[[ $slug =~ $slug_re ]] || { echo "::error::Invalid plugin slug '$slug'."; exit 1; }
	zip="$zips_dir/$slug.zip"
	[[ ! -e "$zip" ]] || { echo "::error::$slug is listed twice."; exit 1; }
	cp "$src" "$zip"
	[[ -z $(unzip -Z1 "$zip" | sort | uniq -d) ]] || { echo "::error::$slug.zip has duplicate entries."; exit 1; }
	# Each archive unpacks on its own, and only its <slug>/ folder moves in, so it can't add
	# files to another plugin. unzip stays off stdin: a prompt would read the plugin list.
	staging=$(mktemp -d "$RUNNER_TEMP/plugin.XXXXXX")
	unzip -q "$zip" -d "$staging" < /dev/null
	[[ -d "$staging/$slug" && ! -L "$staging/$slug" && -f "$staging/$slug/$slug.php" && ! -e "$plugins_dir/$slug" ]] ||
		{ echo "::error::$slug.zip needs a $slug/ folder with $slug.php."; exit 1; }
	mv "$staging/$slug" "$plugins_dir/$slug"
	echo "Unpacked $slug."
}

if [[ -z "$PLUGINS" ]]; then
	# E2E: every plugin in the artifact. A release asset counts when it's named after its repo.
	[[ -n "$DEPS" ]] || { echo "::error::No private dependencies artifact to unpack."; exit 1; }
	shopt -s nullglob
	for zip in "$DEPS"/*/all-plugins/*.zip; do
		unpack "$(basename "$zip" .zip)" "$zip"
	done
	for releases in "$DEPS"/*/*/releases; do
		slug=$(basename "$(dirname "$releases")")
		zips=("$releases"/*/"$slug.zip")
		[[ ${#zips[@]} -gt 0 ]] || continue
		if [[ -f "$releases/latest/$slug.zip" ]]; then
			zip="$releases/latest/$slug.zip"
		elif [[ ${#zips[@]} -eq 1 ]]; then
			zip=${zips[0]}
		else
			echo "::error::The artifact has several releases of $slug. Add its latest release to .github/a8c-apps.json, so E2E knows which one to use."
			exit 1
		fi
		unpack "$slug" "$zip"
	done
	exit 0
fi

while IFS= read -r plugin; do
	slug=$(jq -er --arg re "$slug_re" '.slug | select(test($re))' <<< "$plugin")
	version=$(jq -r --arg slug "$slug" '.[$slug] // ""' <<< "$VERSIONS")
	source=$(jq -r .source <<< "$plugin")
	if [[ -n "$version" && "$source" != release ]]; then
		echo "::error::$slug: a leg can pin only release plugins."
		exit 1
	fi
	if [[ "$version" == '<'* ]]; then
		minimum=${version#<}
		version=$(below "$slug" "$minimum")
		[[ -n "$version" ]] || { echo "::error::$slug: no release older than $minimum in the private dependencies artifact. Add the newest one to .github/a8c-apps.json: { \"repo\": \"woocommerce/$slug\", \"release\": \"<tag>\", \"asset\": \"$slug.zip\" }."; exit 1; }
	fi
	[[ -z "$version" || "$version" =~ ^[0-9A-Za-z][0-9A-Za-z.+-]*$ ]] || { echo "::error::Invalid $slug release '$version'."; exit 1; }
	case $source in
		release)
			src="$DEPS/woocommerce/$slug/releases/${version:-latest}/$slug.zip"
			entry="{ \"repo\": \"woocommerce/$slug\", \"release\": \"${version:-latest}\", \"asset\": \"$slug.zip\" }"
			echo "$slug release: ${version:-latest}" | tee -a "$GITHUB_STEP_SUMMARY"
			;;
		all-plugins)
			src="$DEPS/woocommerce/all-plugins/$slug.zip"
			entry="\"$slug\" in the woocommerce/all-plugins entry's slugs"
			;;
		wordpress.org)
			src=$(mktemp "$RUNNER_TEMP/wporg.XXXXXX")
			curl --fail --silent --show-error --location --proto '=https' --output "$src" "https://downloads.wordpress.org/plugin/$slug.latest-stable.zip"
			entry=''
			;;
		*)
			echo "::error::Unknown source for $slug."
			exit 1
			;;
	esac
	if [[ -z "$DEPS" && -n "$entry" ]] || [[ ! -f "$src" ]]; then
		echo "::error::$slug isn't in the private dependencies artifact. Pass the deps job's artifact, and add $entry to .github/a8c-apps.json (with its repoId)."
		exit 1
	fi
	unpack "$slug" "$src"
	if [[ $(jq -r .hookOnly <<< "$plugin") != true ]]; then
		dir_env=$(jq -r .dirEnv <<< "$plugin")
		require_env=$(jq -r .requireEnv <<< "$plugin")
		for name in "$dir_env" "$require_env"; do
			[[ -z "$name" || "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "::error::$slug: dirEnv and requireEnv must be environment variable names."; exit 1; }
		done
		[[ -z "$dir_env" ]] || echo "$dir_env=$plugins_dir/$slug" >> "$GITHUB_ENV"
		# Makes the tests that need the plugin fail, not skip, when it did not load.
		[[ -z "$require_env" ]] || echo "$require_env=1" >> "$GITHUB_ENV"
	fi
done < <(jq -c --arg suite "$SUITE" '.[] | select(.suites | index($suite))' <<< "$PLUGINS")
