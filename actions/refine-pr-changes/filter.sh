#!/usr/bin/env bash
set -euo pipefail

jq -nr '
    def metadata:
        test("^\\.github/(CODEOWNERS|(ISSUE_TEMPLATE|PULL_REQUEST_TEMPLATE)(\\.md|/[^/]+\\.(md|ya?ml)))\\z"; "i");
    def changed:
        . == null or any(.[]; metadata | not);
    (env.WORKFLOWS | fromjson | changed) as $all |
    (env.PRODUCT | fromjson |
        if env.PHP == "true" and . != null then . - ["phpstan-baseline.neon"] else . end |
        changed) as $product |
    "workflows=\($all)", "product=\($all or $product)"
'
