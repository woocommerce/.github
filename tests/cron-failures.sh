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
  {"test_type":"woo-e2e","status":"success","test_run_id":14,"outcome":{"stage":null,"error_code":null,"rerun_safety":null},"test_package_selection":{"id":"woocommerce/woo-e2e:11.4","coverage":"match"}}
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

# A Woo E2E package written for another WooCommerce: rerun on stable, unless the run was on stable.
sed -n '/^          - name: Run WC E2E Tests$/,/^          - name: Record Woo E2E runtime$/p' "$root/.github/workflows/plugin-qit.yml" |
    sed '1,/^            run: |$/d;$d;s/${{ github.workspace }}/$GITHUB_WORKSPACE/g' > woo-e2e.sh
sed -n '/^          - name: Echo WC E2E results$/,/^          ##############################$/p' "$root/.github/workflows/plugin-qit.yml" |
    sed '1,/^            run: |$/d;$d;s/^              //;s/${{ github.workspace }}/$GITHUB_WORKSPACE/g' > woo-e2e-echo.sh
cat > vendor/bin/qit <<'MOCK'
#!/usr/bin/env bash
[[ $1 == run:woo-e2e ]] || exit 2
jq -n --arg reason "$MOCK_REASON" '{test_run_id: 31, test_package_selection: {id: "woocommerce/core-e2e-tests:11.1", coverage: "fallback", reason: $reason}}' > "$QIT_HOME/last-run.json"
echo 'Tests passed'
MOCK
for case in 'stable installed_version_differs stalepackage' '10.9.4 no_package_for_version nopackage'; do
    read -r version reason flag <<< "$case"
    : > outputs
    WC_VERSION_ARG=$version MOCK_REASON=$reason LOCAL_ADDITIONAL_PLUGINS='' GITHUB_OUTPUT="$fixture/outputs" bash woo-e2e.sh > /dev/null 2>&1
    grep -qx 'exitcode=0' outputs
    grep -qx "$flag=true" outputs
    [[ $(grep -c 'package=true' outputs) == 1 ]] || exit 1
done
# On stable, the run's own result decides, with a warning; the stable rerun was skipped.
sed -e "s/\${{ steps.run-woo-e2e-tests.outputs.nopackage }}//;s/\${{ steps.run-woo-e2e-tests.outputs.stalepackage }}/true/" \
    -e "s/\${{ steps.run-woo-e2e-stable-tests.outputs.exitcode || '1' }}/1/;s/\${{ steps.run-woo-e2e-tests.outputs.exitcode || '1' }}/0/" \
    woo-e2e-echo.sh > stale-echo.sh
touch qit-results/qit-woo-e2e-results.txt
WC_VERSION_ARG=stable bash -e stale-echo.sh > echo.log
grep -q '::warning title=QIT Woo E2E package older than stable WooCommerce::woocommerce/core-e2e-tests:11.1 was not written' echo.log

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
