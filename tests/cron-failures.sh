#!/usr/bin/env bash
set -euo pipefail

root=$(pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT

# Replay the action's report without calling QIT or exposing its CLI output.
awk '
    /^      - name: Summarize QIT results$/ { step = 1 }
    step && /^        run: / { run = 1; next }
    run && /^          / { print substr($0, 11); next }
    run && NF { exit }
' .github/workflows/plugin-qit.yml > "$fixture/summary.sh"
cd "$fixture"
export GITHUB_STEP_SUMMARY="$fixture/summary" QIT_RESULTS_FILE="$fixture/results.json" QIT_ARTIFACT_URL=''
cat > "$QIT_RESULTS_FILE" <<'JSON'
{"test_runs":[
  {"test_type":"activation","status":"failed","test_summary":"activation-1 registered no test run on QIT. The job log has the error.","outcome":{"stage":"environment","error_code":"environment_failed","rerun_safety":"safe"}},
  {"test_type":"phpstan","status":"failed","test_summary":"The action could not confirm that QIT accepted phpstan-1.","outcome":{"stage":"submission","error_code":"submission_unconfirmed","rerun_safety":"unconfirmed"}},
  {"test_type":"validation","status":"failed","test_run_id":10,"test_summary":"validation-1 has no result from QIT test run 10. The job log has the error.","outcome":{"stage":"result","error_code":"result_timed_out","rerun_safety":"unsafe"}},
  {"test_type":"security","status":"warning","test_run_id":11},
  {"test_type":"woo-api","status":"failed","test_run_id":12,"wordpress_version":"7.2","woocommerce_version":"11.4","php_version":"8.4","ctrf_json":{"results":{"tests":[{"status":"failed","name":"API assertion"}]}}},
  {"test_type":"activation","status":"failed","test_run_id":13,"outcome":{"stage":"tests","error_code":"tests_failed","rerun_safety":"unsafe"},"test_package_selection":{"id":"woocommerce/activation:latest","coverage":"fallback"}},
  {"test_type":"woo-e2e","status":"success","test_run_id":14,"outcome":{"stage":null,"error_code":null,"rerun_safety":null},"test_package_selection":{"id":"woocommerce/woo-e2e:11.4","coverage":"match"}},
  {"test_type":"woo-api","status":"success","test_run_id":15,"test_package_selection":{"id":"woocommerce/woo-api:latest","coverage":"unknown","reason":"no_published_versions"}},
  {"test_type":"woo-e2e","status":"failed","test_run_id":16,"test_package_selection":{"id":null,"coverage":"unknown","reason":"version_not_resolved"}},
  {"test_type":"woo-e2e","status":"failed","test_run_id":17,"test_summary":"Environment failed","test_package_selection":{"id":"woocommerce/woo-e2e:11.4","coverage":"unknown","reason":"installed_version_unknown"}}
]}
JSON
bash -e summary.sh
grep -qF 'activation | failed at environment, no QIT run | - ' summary
grep -qF 'phpstan | registration unconfirmed | - ' summary
grep -qF 'result unavailable | 10' summary
grep -qF 'warning | 11' summary
grep -qF 'failed | 12 | 7.2 | 11.4 | 8.4 | API assertion' summary
grep -qF 'failed | 13 | - | - | - | woocommerce/activation:latest was not written for this WooCommerce version' summary
grep -qF 'success | 14 | - | - | - | - |' summary
grep -qF 'success | 15 | - | - | - | QIT could not check whether woocommerce/woo-api:latest covers this WooCommerce version' summary
grep -qF 'failed | 16 | - | - | - | QIT could not check whether the test package covers this WooCommerce version' summary
grep -qF 'failed | 17 | - | - | - | Environment failed |' summary
: > "$QIT_RESULTS_FILE"
if bash -e summary.sh; then exit 1; fi
grep -qF 'No QIT report' summary

# The stable attempt decides Woo E2E when the requested version has no matching package.
sed -n '/^          - name: Summarize QIT results$/,$p' "$root/.github/workflows/plugin-qit.yml" |
    sed '1,/^            run: |$/d;s/^              //' > cli-summary.sh
export GITHUB_WORKSPACE="$fixture"
export QIT_INPUTS='{"wait":true,"options":"","test-woo-e2e":"true","test-woo-api":"false","test-activation":"false",
    "test-phpcompatibility":"false","test-security":"false","test-phpstan":"false","test-malware":"false",
    "test-plugin-check":"false","test-validation":"false","test-api-fuzz":"false"}'
export QIT_STEPS='{"run-woo-e2e-tests":{"outputs":{"exitcode":"1","nopackage":"true"}},"run-woo-e2e-stable-tests":{"outputs":{"exitcode":"1"}}}'
mkdir qit-results
echo '{"test_run_id":21,"status":"failed","wordpress_version":"7.2","woocommerce_version":"11.4","php_version":"8.4"}' > qit-results/woo-e2e.record.json
if bash -e cli-summary.sh; then exit 1; fi
grep -q 'failed on stable WooCommerce.*Verify registration' summary
jq '.test_run_id = 22' qit-results/woo-e2e.record.json > qit-results/woo-e2e-stable.record.json
: > summary
if bash -e cli-summary.sh; then exit 1; fi
grep -q 'failed on stable WooCommerce' summary
if grep -q 'Verify registration' summary; then exit 1; fi
# A Woo E2E result that no matching package verified says so in the summary too. Both records exist
# from above, so no registration hint follows.
QIT_STEPS='{"run-woo-e2e-tests":{"outputs":{"exitcode":"0"}}}'
: > summary
bash -e cli-summary.sh
grep -qF '| woo-e2e | passed |' summary
QIT_STEPS='{"run-woo-e2e-tests":{"outputs":{"exitcode":"0","stalepackage":"true"}}}'
: > summary
bash -e cli-summary.sh
grep -qF '| woo-e2e | passed; stable WooCommerce not verified (no matching test package) |' summary
QIT_STEPS='{"run-woo-e2e-tests":{"outputs":{"exitcode":"1","unverifiedpackage":"true"}}}'
: > summary
if bash -e cli-summary.sh; then exit 1; fi
grep -qF '| woo-e2e | failed (exit 1); coverage not verified (QIT could not check the test package) |' summary
QIT_STEPS='{"run-woo-e2e-tests":{"outputs":{"exitcode":"0","nopackage":"true"}},"run-woo-e2e-stable-tests":{"outputs":{"exitcode":"0","stalepackage":"true"}}}'
: > summary
bash -e cli-summary.sh
grep -qF '| woo-e2e | passed on stable WooCommerce; requested version not verified (no matching test package); stable WooCommerce not verified (no matching test package) |' summary
QIT_STEPS='{"run-woo-e2e-tests":{"outputs":{"exitcode":"0","nopackage":"true"}},"run-woo-e2e-stable-tests":{"outputs":{"exitcode":"1","unverifiedpackage":"true"}}}'
: > summary
if bash -e cli-summary.sh; then exit 1; fi
grep -qF '| woo-e2e | failed on stable WooCommerce (exit 1); requested version not verified (no matching test package); coverage not verified (QIT could not check the test package) |' summary

# A failed public run has a signed report in QIT's private last-run metadata, not in stdout.
sed -n '/^          - name: Activation test$/,/^          - name: Record activation runtime$/p' "$root/.github/workflows/plugin-qit.yml" |
    sed '1,/^            run: |$/d;$d;s/${{ github.workspace }}/$GITHUB_WORKSPACE/g' > activation.sh
sed -n '/^          - name: Retain QIT run records$/,/^          - name: Upload results$/p' "$root/.github/workflows/plugin-qit.yml" |
    sed '1,/^            run: |$/d;$d;s/^              //' > retain.sh
export QIT_HOME="$fixture/home" PUBLIC_REPO=true
mkdir -p "$QIT_HOME" vendor/bin
cat > vendor/bin/qit <<'MOCK'
#!/usr/bin/env bash
if [[ $1 == run:activation ]]; then
    # A report URL with another ID: the run ID must come from `test_run_id`.
    echo '{"test_run_id":23,"remote_report":"https://example.test/?qit_results=99.signed"}' > "$QIT_HOME/last-run.json"
    echo 'Test failed'
    exit 1
fi
[[ $1 == get && $2 == 23 ]] || exit 2
echo '{"test_run_id":23,"status":"failed","wordpress_version":"7.2","woocommerce_version":"11.4","php_version":"8.4","test_summary":"Activation assertion","test_results_manager_url":"https://example.test/?qit_results=23.signed"}'
exit 1
MOCK
chmod +x vendor/bin/qit
GITHUB_OUTPUT="$fixture/outputs" bash activation.sh > retained.log 2>&1
grep -q 'exitcode=1' outputs
[[ ! -f "$QIT_HOME/last-run.json" ]] || exit 1
bash -eo pipefail retain.sh >> retained.log 2>&1
QIT_INPUTS=$(jq '.["test-activation"]="true" | .["test-woo-e2e"]="false"' <<< "$QIT_INPUTS")
QIT_STEPS='{"run-activation-test":{"outputs":{"exitcode":"1"}}}'
: > summary
if bash -e cli-summary.sh; then exit 1; fi
grep -q 'activation | 23 | failed .*Activation assertion' summary
if grep -rE '(23|99).signed|Verify registration' qit-results retained.log summary; then exit 1; fi

# Woo E2E: which result decides, and what the run says about its test package.
sed -n '/^          - name: Run WC E2E Tests$/,/^          - name: Record Woo E2E runtime$/p' "$root/.github/workflows/plugin-qit.yml" |
    sed '1,/^            run: |$/d;$d;s/${{ github.workspace }}/$GITHUB_WORKSPACE/g' > woo-e2e.sh
sed -n '/^          - name: Run WC E2E Tests on stable WooCommerce$/,/^          - name: Record Woo E2E stable retry runtime$/p' "$root/.github/workflows/plugin-qit.yml" |
    sed '1,/^            run: |$/d;$d;s/${{ github.workspace }}/$GITHUB_WORKSPACE/g' > woo-e2e-stable.sh
sed -n '/^          - name: Echo WC E2E results$/,/^          ##############################$/p' "$root/.github/workflows/plugin-qit.yml" |
    sed '1,/^            run: |$/d;$d;s/^              //;s/${{ github.workspace }}/$GITHUB_WORKSPACE/g' > woo-e2e-echo.sh
# Like QIT CLI 1.4.0, the mock writes the package selection to last-run.json; `-` writes no file.
cat > vendor/bin/qit <<'MOCK'
#!/usr/bin/env bash
[[ $1 == run:woo-e2e ]] || exit 2
if [[ $MOCK_COVERAGE != - ]]; then
    jq -n --arg coverage "$MOCK_COVERAGE" --arg reason "$MOCK_REASON" \
        '{test_run_id: 31, test_package_selection: {id: "woocommerce/core-e2e-tests:11.1", coverage: $coverage,
          reason: (if $reason == "-" then null else $reason end)}}' > "$QIT_HOME/last-run.json"
fi
echo 'Tests passed'
MOCK
# The flag the first step sets. The stable rerun always runs on stable, so where the first step would
# rerun on stable, it warns instead (stalepackage). `-`: no flag, the run's own result decides as usual.
for case in \
    'stable match - -' '10.9.4 match - -' '10.9.4 named named_by_caller -' '10.9.4 nightly unreleased_version -' \
    'stable fallback installed_version_differs stalepackage' 'stable fallback no_package_for_version stalepackage' \
    '10.9.4 fallback no_package_for_version nopackage' 'rc unknown version_not_resolved nopackage' \
    'stable unknown version_not_resolved stalepackage' '10.9.4 unknown no_published_versions unverifiedpackage' \
    'stable unknown no_published_versions unverifiedpackage' '10.9.4 unknown installed_version_unknown -' \
    '10.9.4 unknown woocommerce_supplied_as_artifact -' '10.9.4 - - -'; do
    read -r version coverage reason flag <<< "$case"
    for step in woo-e2e woo-e2e-stable; do
        expected=$flag
        if [[ $step == woo-e2e-stable && $flag == nopackage ]]; then expected=stalepackage; fi
        rm -f "$QIT_HOME"/*.json
        : > outputs
        WC_VERSION_ARG=$version MOCK_COVERAGE=$coverage MOCK_REASON=$reason LOCAL_ADDITIONAL_PLUGINS='' \
            GITHUB_OUTPUT="$fixture/outputs" bash "$step.sh" > /dev/null 2>&1
        grep -qx 'exitcode=0' outputs || { echo "$step, $case: no exit code" >&2; exit 1; }
        if [[ $coverage != - && ! -f "$QIT_HOME/$step.json" ]]; then echo "$step, $case: no $step.json" >&2; exit 1; fi
        if [[ $expected == - ]]; then
            if grep -q 'package=' outputs; then echo "$step, $case: unexpected $(cat outputs)" >&2; exit 1; fi
        elif [[ $(grep -c 'package=' outputs) != 1 ]] || ! grep -qx "$expected=true" outputs; then
            echo "$step, $case: expected $expected, got $(cat outputs)" >&2
            exit 1
        fi
    done
done

# The Echo step, with the step outputs in $STEP_OUTPUTS (shaped like QIT_STEPS) filled in, as GitHub would.
render_echo() {
    python3 -c '
import json, os, re, sys
steps = json.loads(os.environ["STEP_OUTPUTS"])
def value(m):
    return steps.get(m[1], {}).get("outputs", {}).get(m[2], "") or (m[3] or "")
sys.stdout.write(re.sub(r"\$\{\{ steps\.([\w-]+)\.outputs\.(\w+)(?: \|\| .(\w+).)? \}\}", value, open(sys.argv[1]).read()))
' woo-e2e-echo.sh > echo-step.sh
    # shellcheck disable=SC2016 # a literal expression
    if grep -q '\${{' echo-step.sh; then echo 'render_echo left an expression' >&2; exit 1; fi
}
# Writes a run's package selection: name (woo-e2e or woo-e2e-stable), coverage, reason.
selection() {
    jq -n --arg id "woocommerce/core-e2e-tests:$1" --arg coverage "$2" --arg reason "$3" \
        '{test_package_selection: {id: $id, coverage: $coverage, reason: $reason}}' > "$QIT_HOME/$1.json"
}
# Runs the Echo step: STEP_OUTPUTS, WooCommerce asked for. Sets $status; the log is echo.log.
run_echo() {
    STEP_OUTPUTS=$1 render_echo
    status=0
    WC_VERSION_ARG=$2 bash -e echo-step.sh > echo.log 2>&1 || status=$?
}
expect_log() {
    grep -qxF -- "$1" echo.log || { printf 'Expected the line:\n%s\nin:\n' "$1" >&2; cat echo.log >&2; exit 1; }
}
expect_warnings() {
    [[ $(grep -c '^::warning' echo.log) == "$1" ]] || { echo "Expected $1 warning(s) in:" >&2; cat echo.log >&2; exit 1; }
}
touch qit-results/qit-woo-e2e-results.txt qit-results/qit-woo-e2e-stable-results.txt

# A matching package: its own result, no warning.
rm -f "$QIT_HOME"/*.json
selection woo-e2e match null
run_echo '{"run-woo-e2e-tests":{"outputs":{"exitcode":"4"}}}' 10.9.4
[[ $status == 4 ]] || exit 1
expect_warnings 0

# On stable, a mismatched package's own result decides, with a warning; the stable rerun was skipped.
rm -f "$QIT_HOME"/*.json
selection woo-e2e fallback installed_version_differs
run_echo '{"run-woo-e2e-tests":{"outputs":{"exitcode":"0","stalepackage":"true"}},"run-woo-e2e-stable-tests":{"outputs":{"exitcode":"1"}}}' stable
[[ $status == 0 ]] || exit 1
expect_log '::warning title=QIT Woo E2E not verified on stable WooCommerce::QIT ran woocommerce/core-e2e-tests:woo-e2e, which was not written for the stable WooCommerce that was installed. QIT may not have a package for a release this new yet. This result still decides this check.'
expect_warnings 1
selection woo-e2e unknown version_not_resolved
run_echo '{"run-woo-e2e-tests":{"outputs":{"exitcode":"1","stalepackage":"true"}}}' stable
[[ $status == 1 ]] || exit 1
expect_log "::warning title=QIT Woo E2E not verified on stable WooCommerce::QIT could not tell which WooCommerce version 'stable' stands for, so it ran woocommerce/core-e2e-tests:woo-e2e, which may not cover it. This result still decides this check."

# When the QIT Manager does not say which versions have a package, the run's own result decides.
rm -f "$QIT_HOME"/*.json
selection woo-e2e unknown no_published_versions
run_echo '{"run-woo-e2e-tests":{"outputs":{"exitcode":"3","unverifiedpackage":"true"}}}' 10.9.4
[[ $status == 3 ]] || exit 1
expect_log '::warning title=QIT Woo E2E coverage not verified::QIT could not check whether woocommerce/core-e2e-tests:woo-e2e covers WooCommerce 10.9.4. This result still decides this check.'
expect_warnings 1
# Without last-run.json, the warning still reads.
rm -f "$QIT_HOME"/*.json
run_echo '{"run-woo-e2e-tests":{"outputs":{"exitcode":"3","unverifiedpackage":"true"}}}' 10.9.4
[[ $status == 3 ]] || exit 1
expect_log '::warning title=QIT Woo E2E coverage not verified::QIT could not check whether the test package covers WooCommerce 10.9.4. This result still decides this check.'

# A mismatched requested version: the stable rerun decides, and names its own package when it fell back too.
rm -f "$QIT_HOME"/*.json
selection woo-e2e fallback no_package_for_version
selection woo-e2e-stable match null
run_echo '{"run-woo-e2e-tests":{"outputs":{"exitcode":"0","nopackage":"true"}},"run-woo-e2e-stable-tests":{"outputs":{"exitcode":"2"}}}' 10.9.4
[[ $status == 2 ]] || exit 1
expect_log '::warning title=QIT Woo E2E not verified on the requested WooCommerce::QIT ran woocommerce/core-e2e-tests:woo-e2e, which was not written for WooCommerce 10.9.4. The result on stable WooCommerce decides this check.'
expect_warnings 1
rm -f "$QIT_HOME"/*.json
selection woo-e2e unknown version_not_resolved
selection woo-e2e-stable fallback installed_version_differs
run_echo '{"run-woo-e2e-tests":{"outputs":{"exitcode":"1","nopackage":"true"}},"run-woo-e2e-stable-tests":{"outputs":{"exitcode":"0","stalepackage":"true"}}}' rc
[[ $status == 0 ]] || exit 1
expect_log "::warning title=QIT Woo E2E not verified on the requested WooCommerce::QIT could not tell which WooCommerce version 'rc' stands for, so it ran woocommerce/core-e2e-tests:woo-e2e, which may not cover it. The result on stable WooCommerce decides this check."
expect_log '::warning title=QIT Woo E2E not verified on stable WooCommerce either::QIT ran woocommerce/core-e2e-tests:woo-e2e-stable, which was not written for the stable WooCommerce that was installed. QIT may not have a package for a release this new yet. The stable result still decides this check.'
expect_warnings 2
selection woo-e2e-stable unknown no_published_versions
run_echo '{"run-woo-e2e-tests":{"outputs":{"exitcode":"1","nopackage":"true"}},"run-woo-e2e-stable-tests":{"outputs":{"exitcode":"5","unverifiedpackage":"true"}}}' rc
[[ $status == 5 ]] || exit 1
expect_log '::warning title=QIT Woo E2E not verified on stable WooCommerce either::QIT could not check whether woocommerce/core-e2e-tests:woo-e2e-stable covers WooCommerce stable. The stable result still decides this check.'
expect_warnings 2
# The stable rerun did not run: the check fails.
run_echo '{"run-woo-e2e-tests":{"outputs":{"exitcode":"0","nopackage":"true"}}}' 10.9.4
[[ $status == 1 ]] || exit 1
# A package id that is not a plain reference stays out of the workflow command.
for id in 'woocommerce/core-e2e-tests:11.1\n::error::injected' 'woocommerce/core-e2e-tests:11.1\n' 'woocommerce/core-e2e-tests:11.1%0A::error::injected'; do
    jq -n --arg id "$id" '{test_package_selection: {id: ($id | gsub("\\\\n"; "\n")), coverage: "unknown", reason: "no_published_versions"}}' \
        > "$QIT_HOME/woo-e2e.json"
    run_echo '{"run-woo-e2e-tests":{"outputs":{"exitcode":"0","unverifiedpackage":"true"}}}' 10.9.4
    expect_log '::warning title=QIT Woo E2E coverage not verified::QIT could not check whether the test package covers WooCommerce 10.9.4. This result still decides this check.'
    if grep -q '^::error::' echo.log; then exit 1; fi
done
cat > composer <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ "$*" == *--download-only* && "$*" == *--no-scripts* && "$*" == *--no-plugins* ]] || exit 2
echo download >> calls
if [[ $HTTP == once && $(wc -l < calls) -gt 1 ]]; then exit 0; fi
if [[ $HTTP == mixed ]]; then
    echo "Failed to download vendor/private from dist: The URL could not be accessed (HTTP 403)" >&2
    HTTP=504
fi
echo "The file could not be downloaded (HTTP/2 ${HTTP/once/504} )" >&2
# Composer can repeat the exception wrapped across lines for long URLs.
if [[ $HTTP == 504 ]]; then printf 'could not be downlo\naded (HTTP/2 504 )\n' >&2; fi
exit 100
MOCK
cat > ./sleep <<'MOCK'
#!/usr/bin/env bash
echo "$1" >> sleeps
MOCK
chmod +x composer sleep
export PATH="$fixture:$PATH" RUNNER_TEMP="$fixture"
touch composer.lock
download="$root/actions/download-composer-dependencies/download.sh"
HTTP=once bash "$download"
[[ $(wc -l < calls) -eq 2 && $(cat sleeps) == 2 ]] || exit 1
for http in 504 403 mixed; do
    : > calls
    : > sleeps
    status=0
    HTTP=$http bash "$download" || status=$?
    [[ $status == 100 ]] || exit 1
    if [[ $http == 504 ]]; then
        [[ $(wc -l < calls) -eq 3 && $(cat sleeps) == $'2\n4' ]] || exit 1
    else
        [[ $(wc -l < calls) -eq 1 && ! -s sleeps ]] || exit 1
    fi
done
