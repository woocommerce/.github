# WooCommerce extension workflows

Plugin repositories keep the event triggers, required checks, and repository settings. The reusable workflows in [`.github/workflows/`](.github/workflows/) run CI, package candidates, and publish releases. The composites in [`actions/`](actions/) handle shared steps such as reading plugin configuration and verifying ZIPs.

## Caller contracts

| Plugin caller | Trigger | Shared workflow |
| --- | --- | --- |
| `ci.yml` | Pull request | `plugin-pr-ci.yml` |
| `ci-trunk.yml` | Push to the default branch | `plugin-trunk-ci.yml` or `plugin-trunk-ci-private-deps.yml` |
| `ci-cron.yml` and `ci-cron-qit.yml` | Schedule or manual dispatch | `plugin-cron-ci.yml` and `plugin-cron-qit.yml` |
| `manual-ci.yml` | Manual dispatch | `plugin-test-runner.yml` or `plugin-test-runner-private-deps.yml` |
| `release-start.yml` | Manual dispatch | `plugin-release-start.yml` or `plugin-release-start-central.yml` |
| `ci-release-smoke-test.yml` | Release branch push | `plugin-release-smoke-test.yml` |
| `ci-release.yml` | Manual dispatch | `plugin-release.yml` or `plugin-release-central.yml` |
| `test-the-build.yml` | Pull request, including drafts | `plugin-test-the-build.yml` |

`plugin-pr-ci-private-deps.yml` is `plugin-pr-ci.yml` with the integration suite's and E2E's private plugins and PHPStan's private stubs taken from the [private dependencies broker](https://github.com/Automattic/a8c-workflows/blob/trunk/docs/private-dependencies.md), through `plugin-phpunit-private-deps.yml`, `plugin-e2e-private-deps.yml` and `plugin-phpstan-private-deps.yml`. The plain workflows take no token: they install only public stubs and WordPress.org plugins. When a run needs a private plugin, trusted runs fail and untrusted runs skip the tests that need it. To use `plugin-pr-ci-private-deps.yml`:

- List each release and all-plugins plugin in `.github/a8c-apps.json`: a release entry for `latest`, or the tag a leg pins, with the asset `<slug>.zip`. For a `below-minimum` leg, list the newest release below the minimum: the workflow picks the newest one listed.
- With `config.woo.capabilities.integration`, ready same-repository PRs run PHP integration legs without `scheduledOnly` on PHP or workflow changes. Include source, fixtures, dependency manifests and suite configuration in the `php` filter. For the same changes on a ready fork PR, Check results warns that the eligible legs were skipped. The broker uses `config.woo.pullRequests.privatePlugins` for E2E only. The standard `plugin-pr-ci.yml` requires it for PHP integrations too.
- With `config.woo.e2e.privatePlugins`, every plugin in the cache is unpacked before `bin/e2e.sh prepare`. Make `bin/hooks/e2e-prepare.sh` take them from `$WOO_PRIVATE_PLUGINS_DIR/<slug>/` or `$WOO_PRIVATE_PLUGIN_ZIPS_DIR/<slug>.zip` when they're set, instead of downloading them.
- With private PHPStan stubs, list the `woocommerce/all-plugins` release `latest` with the asset `php-stubs.zip`; its grant goes in `all-plugins`' own `.github/a8c-apps.json`, which only the `all-plugins-repo-grants` team can change. In `tools/php-stubs/composer.json`, replace the `all-plugins` `vcs` repository with a `path` repository at `package` (the workflow unzips the stubs there), and ignore `tools/php-stubs/package/`:

  ```json
  { "type": "path", "url": "package", "options": { "symlink": false, "versions": { "woocommerce/php-stubs": "dev-stubs" } } }
  ```

- Get the grants and the broker's app, and grant the `ci` job `id-token: write` and `actions: write`.
- When PHPStan, the integration suite or E2E fails in a pull request run, rerun it with **Re-run failed jobs** within 6 hours: the run keeps its private dependencies cache for that. Rerun anything else with **Re-run all jobs**.

`plugin-cron-ci-private-deps.yml` does the same for `plugin-cron-ci.yml`, for PHPStan, PHPUnit, the integration suite and E2E. Its PHPUnit and integration legs include the `scheduledOnly` ones, so list the plugin versions those pin too. Grant the `cron` job `id-token: write` and `actions: write`. Move both callers together: once `tools/php-stubs` uses the `path` repository, the plain cron workflow's PHPStan can't install the stubs. Rerun a failed cron run with **Re-run all jobs**: its cache is deleted when it ends.

`plugin-test-runner-private-deps.yml` is the broker-backed manual Test Runner. Keep the existing dispatch inputs and run name, give the `tests` job `contents: read`, `id-token: write`, and `actions: write`. The runner downloads private dependencies for the selected PHP or E2E jobs and deletes their cache after the tests. QIT-only and Plugin Check runs do not call the broker. List the unit suite's private plugins in `.github/a8c-apps.json` too: PR CI's unit suite doesn't use the broker, so a repo onboarded only for PR CI may list just its integration and E2E plugins. If the consumer sets `downloadWorkflows`, keep `Automattic/a8c-workflows/.github/workflows/private-dependencies.yml` in it. Use **Re-run all jobs** to retry a manual run that used the broker.

`Required checks`, `Check changelog`, and `Validate @version Tag` are the plugin branch protection contexts. Keep their names stable. The aggregate PR check expects each applicable job to succeed and fails on drafts.

To send the final required verdict to Slack, call `plugin-pr-notify.yml` in a job that needs the `Required checks` job. Keep `if: ${{ always() }}` on `Required checks` so that it reports a failure when CI fails. Give the notification job `if: ${{ !cancelled() }}` so it also runs after a failed verdict, and pass the required job's `.result` as `result`. Move both the channel and webhook from the PR CI job to the notification job. If both jobs have these settings, they can send two messages on every eligible run. When only version validation fails, those messages report opposite verdicts. The shared notification workflow skips drafts, forks, cancelled runs and Dependabot.

### Local CI receipts

Both shared PR workflows support `gh local-ci` on same-repository pull requests. Before opting in, verify that a separate workflow runs the plugin's full CI suite without receipts on every push to the base branch or as a required merge-queue check. Run spelling, PHP and JavaScript checks, PHPStan, workflow lint, PHPUnit, integration tests, the package build, Plugin Check, and E2E as applicable to the plugin. A base-branch run tests the commit that landed. A merge-queue run tests the candidate before it lands.

Keep `plugin-pr-ci.yml` and `plugin-pr-ci-private-deps.yml` on the `pull_request` trigger. They use pull request metadata to select jobs, so adding a `push` or `merge_group` trigger can skip suites such as integration tests and E2E with private plugins. If you use a merge queue, make sure the branch's required checks report on `merge_group`.

To opt in, give the caller job the display name `CI`, set `with.local-ci-receipts: true`, grant it `checks: read`, and add an enabled `.github/local-ci.json` on the plugin's base branch.

Require the caller's aggregate `Required checks` job and run PR CI on `ready_for_review`. Draft runs fail that required check. Marking the PR ready runs the applicable jobs that drafts defer. Workflow changes run all applicable jobs in Actions without receipts.

A receipt must come from the Woo Local CI Checks App and match the job, config, PR head commit, and PR base commit. The App identifies the publisher application. The client supplies the claimed author, so the verifier trusts authorized App users with write access to the repository. It checks that the claim names the PR author and that the author still has write access. An accepted passing receipt can satisfy a PR check on its own. The separate workflow runs the check independently.

Keep your branch up to date with the PR base before recording receipts. Actions runs the check when the receipt's base SHA differs from the event's base SHA or the PR head tree differs from the tree Actions checks out.

Set `LOCAL_CI_RECEIPTS_DISABLED=1` on the plugin repository to stop substitutions. Trigger a fresh PR workflow run and verify that the affected checks run in Actions. Reruns can retain the original workflow inputs, and rerunning only failed jobs can reuse the previous receipt decision. A new run also picks up changes to `enabled` in the base branch config.

Set a rule's `sampleRate` to an integer from 0 to 100. Actions reruns that percentage of jobs with passing receipts and compares the results. The sample bucket is deterministic and predictable from the PR head and job name. Use it to measure whether local and Actions results agree.

Markdown-only JavaScript jobs can use a receipt. A job that runs frontend unit tests can use a receipt only when `package.json` sets `config.wooLocalCi.jsCoverage` to `false`. Use `false` for suites that produce no coverage report. Other frontend test jobs run in Actions and can upload the report. Set `config.wooLocalCi.jsCoverage` to `true` to require a usable `coverage/clover.xml` after successful frontend unit tests. Both PR workflows can accept PHPStan receipts for plugins with public stubs or no stub manifest. Broker-backed stubs and custom Composer repositories still require Actions.

The `qit-package` rule covers `CI / QIT package / check`. It validates package contents, test discovery and reports. The live QIT run, Plugin Check, E2E and publishing still use the artifacts built in Actions.

A `phpunit` rule must name an entry in `docker.images` that specifies an image to pull or a build context for the selected PHP runtime. The CLI selects the image. Actions checks the configuration hash and Docker mode, but v1 receipt metadata does not identify the image that actually ran.

The workflow resolves the PHPUnit matrix in Actions and matches each receipt against the full `CI / PHP / <label>` name, including versions, environment and script. `latest` in a label means the version at the time of the local run, so an old receipt can stand in for a newer release. Only ordinary pull request unit legs using the standard installer without coverage or plugin overrides can substitute. Version overrides, custom provisioning, integration suites and coverage reports still run in Actions. Sampled jobs run the full suite for that leg, including the repository hook.

For PR CI verdicts, set `with.slack-channel` and forward `secrets.SLACK_WEBHOOK_URL` on the job that calls `plugin-pr-notify.yml`. For other workflows that support Slack notifications, set them on the corresponding caller job. Leaving the channel blank disables delivery, including translation failure alerts. For a Slack app incoming webhook, supply a webhook URL already bound to the same channel. Legacy webhooks can use the channel supplied by the caller.

Set capabilities, versions, packaging options, and release product IDs in `package.json` under `config.woo`. The [configuration action](actions/read-plugin-config/action.yml) validates those settings with the WooCommerce reader and schema from one reviewed commit. The reader runs with Bash and jq before plugin dependency installation. Repository-specific setup belongs in the documented `bin/hooks/` scripts and package commands. These run in the checkout that supplies the candidate code.

First make Composer’s `test:php` run only the WordPress and WooCommerce suite, without calling `test:php:unit` or `test:php:isolated`. Then set `"test:php:unit": "@test:php"` in `scripts`. Both PHPUnit workflows then select `test:php` by default. The exact string alias is the opt-in. Without it the default remains `test:php:unit`. Before opting in, check `bin/hooks/php-tests.sh` for conditions on `WOO_PHPUNIT_SCRIPT`. For legs without an explicit `script`, opting in changes the value passed to the hook from `test:php:unit` to `test:php`. Update those conditions so the hook still runs the intended tests. Before removing the alias, set `"script": "test:php"` on each leg that relies on it and check older workflow pins, local readers and hooks for callers of the old command. Each newly explicit leg adds ` / test:php` to its job name. Update any required status checks that use the old names. PHP lint runs `test:php:isolated` separately when enabled.

For a database-free PHPUnit leg in `plugin-phpunit.yml` or `plugin-phpunit-private-deps.yml`, add `"provision": "hook", "env": { "WOO_PHPUNIT_COMPOSER_ONLY": "1" }` to the leg. This skips Node.js, WP-CLI, MySQL and `bin/hooks/php-tests-provision.sh`. The flag has no effect on a default `install` leg.

PR CI reads configuration from the merge commit and version overrides from the PR head subject. A reusable job can accept the PR's configuration for that event commit. A job that checks out a different ref reads configuration from that ref. Pass artifact IDs, source SHAs, and checksums from build jobs to consumers so they verify the right ZIP.

Set `config.woo.zip.phpCompatibility.testVersion` to a PHP range such as `7.4-8.5` to scan the production ZIP with PHPCompatibilityWP before the build uploads it. The shared rules include bundled dependencies. Set `config.woo.zip.phpCompatibility.ignore` to a comma-separated list of PHPCS patterns for explicit exclusions, such as a dependency's version-guarded files. A plugin can supply `config.woo.zip.phpCompatibility.ruleset` to use its own PHPCS ruleset and locked `tools/php-quality` dependencies. Set the PHP range in that ruleset or in `testVersion`.

The preview workflow verifies the production ZIP and renders `tests/playground/comment.md` from the tested PR commit in the run summary. It also updates the PR comment on same-repository PRs, except Dependabot PRs. The template can use `$README_URL`, `$PLUGIN_SLUG`, `$PR_NUMBER`, and `$GITHUB_RUN_ID`. The GitHub download uses `$BUILD_URL` and `$BUILD_EXPIRES`.

Public repositories can pass `playground-files` to package the listed PHP fixtures alongside the ZIP. Put the browser blueprint in `tests/playground/blueprint-browser.json` with `__ARTIFACT_URL__` as the `unzip` step's `zipFile.url` and use `$PLAYGROUND_URL` in the comment. The proxy link includes the workflow name, so keep the caller named `Test the build`.

To share a PR ZIP, keep `Test the build` as the caller and move the PR CI trigger types, `ci`, version check and `Required checks` jobs into that workflow. Keep per-PR concurrency and the preview's actor exclusions. Allow every triggering action to prepare a preview, including edits and draft transitions that can cancel a previous run.

- On ready PRs eligible for previews, a read-only `package` job calls `plugin-build-zip.yml` with `artifact-name: preview-candidate-zip` so a fallback CI build can use its own artifact name.
- Use `plugin-pr-ci-private-deps.yml` for `ci`. Both `ci` and `preview` need the package job and pass `pr-candidate: ${{ needs.package.result == 'success' && toJSON(needs.package.outputs) || '' }}`.
- Run `ci` with `if: ${{ !cancelled() }}` so it still reports independent checks and builds when needed if the package failed or was skipped.
- Run `preview` with `!cancelled() && (needs.package.result == 'success' || needs.package.result == 'skipped')` alongside the actor check. Drafts get a standalone preview.

Keep the version check's `contents: read` permission and give comment write permission to the preview caller alone. CI verifies the shared ZIP without running its build steps again. The shared ZIP must be from this workflow run and match the PR merge commit. Do not pass it to release jobs or combine it with `checkout-ref`.

## Default-branch CI

Call the trunk workflow on every push to the plugin's default branch. Each run checks the pushed SHA without local receipts or PR path filters and uses the regular PHP test matrix. PHP lint passes the previous branch tip to `composer check:php` and tries to fetch it if checkout missed it. If that commit is unavailable, for example after recreating the branch, checks that need a comparison base can fail. The `Check results` job fails when an applicable check fails, is cancelled, or skips.

Use `plugin-trunk-ci.yml` for plugins without private CI dependencies. Give the caller `contents: read` and `actions: read`.

Use `plugin-trunk-ci-private-deps.yml` for plugins with private CI dependencies. Grant the caller `contents: read`, `id-token: write`, and `actions: write`. List the private dependencies and versions used by both PHP suites, PHPStan and E2E in `.github/a8c-apps.json`. PR CI's unit suite uses no broker downloads, so a repo set up for PR CI may need to add unit test dependencies. Include the broker workflow if the consumer sets `downloadWorkflows`.

Other refs can restore the default branch's cache until cleanup. Keep fork PR workflows disabled in private repositories. In public repositories, the broker requires approval for all external contributors' fork PR workflows. Follow the [public consumer requirements](https://github.com/Automattic/a8c-workflows/blob/trunk/docs/private-dependencies.md#public-consumers) before granting access.

The `deps-cleanup` job deletes the current run's cache after its consumers finish. It also deletes caches left behind by other trunk runs once those runs have finished or been deleted. Use **Re-run all jobs** when retrying a broker run.

Wire the caller without path filters or branch-wide concurrency so each push gets its own run. Verify the first run on the default branch. Forward the Slack channel and webhook if the team wants failure notifications.

## Local changelog and version checks

The shared changelog and PHP `@version` scripts are also Composer binaries in `woocommerce/extension-checks`. Use the reviewed release commit SHA for the plugin's action pins and the exact version in its Composer manifest. The release assets provide a ZIP install for wp-env CLI containers and other environments without Git. For `v1.0.0`, use this configuration.

```json
{
    "repositories": [
        {
            "type": "composer",
            "url": "https://github.com/woocommerce/.github/releases/download/v1.0.0",
            "only": ["woocommerce/extension-checks"]
        }
    ],
    "require-dev": {
        "woocommerce/extension-checks": "1.0.0"
    }
}
```

Commit `composer.lock` and verify that both the source and ZIP references match the validator action pins. After `composer install`, both commands run offline.

- Run `vendor/bin/check_changelog.sh` from the plugin root. It uses the plugin's `package.json` to identify the root and the plugin's `automattic/jetpack-changelogger` development dependency to validate changes.
- Run `vendor/bin/version_updated.sh <file>...` with the changed PHP files, as lint-staged does. This also works in Composer-only jobs. The local command skips the version check on `trunk`.

### Publishing an update

Tag the reviewed merge commit and create the GitHub release. From this repository, build the ZIP and Composer index for that tag, then attach both files to the release. Keep the index and ZIP on the same tag. Publish a new tag whenever the assets change.

```bash
tag=v1.0.0
version=${tag#v}
ref=$(git rev-parse "$tag^{commit}")
zip="extension-checks-$version.zip"
base="https://github.com/woocommerce/.github/releases/download/$tag"

git archive --format=zip --prefix="extension-checks-$version/" --output="$zip" "$ref"
checksum=$(shasum -a 1 "$zip" | cut -d ' ' -f 1)
git show "$ref:composer.json" | jq --arg version "$version" --arg ref "$ref" \
    --arg url "$base/$zip" --arg checksum "$checksum" '
    . + {
        version: $version,
        source: {type: "git", url: "https://github.com/woocommerce/.github.git", reference: $ref},
        dist: {type: "zip", url: $url, reference: $ref, shasum: $checksum}
    } | {packages: {(.name): {($version): .}}}
' > packages.json
gh release upload "$tag" "$zip" packages.json --repo woocommerce/.github
```

Before updating callers, run `composer update woocommerce/extension-checks` against the new repository URL and test a clean `composer install --prefer-dist` without Git. Verify that both installed scripts match the release commit.

## Credentials and caches

External review runs on the base workflow and uses its explicit review credential. Fork PRs cannot use same-repository private-plugin coverage. Check which suites need a same-repo branch before merging. Release credentials belong in the steps that use them. Release jobs load their scripts from the pinned shared workflow revision. Candidate checkouts supply versions, change entries, and the tested ZIP. Both Marketplace submission and confirmation use the same product ID from the reviewed trunk config. Explicit release-candidate refs bypass dependency caches where the callers disable caching.

PRs restore pnpm, Composer, and Playwright caches. Eligible scheduled and trunk runs restore and save those same keys. Compare cache hits and runner time in the pilot when changing cache keys or writers.

QIT waits by default. Turn off `qit-wait` in Test Runner to queue managed checks, which the run summary marks as **submitted** after a successful enqueue. Activation, Woo API, Woo E2E, and API fuzz still report completed results.

## Backports to release branches

This is for plugins that release every `X.Y.Z` from one `release/X.Y` branch, which is never merged back. Fixes land on trunk first and are then backported with a PR into `release/X.Y`. [Release backport check](.github/workflows/check-release-backport.yml) passes two kinds of PR into it, and doesn't run any of the plugin's code:

- **A backport** passes only when its result is exactly what its trunk commits produce on that branch.
- **A preparation**, which central opens from `prepare/X.Y.Z-<base>`, passes only when it does what **Prepare release** does: it sets the version, the stable tag and the "tested up to" versions, replaces `x.x.x`, and moves the change files into that version's changelog. It has to be one commit on the branch's current tip. It can also be empty, so that someone can approve what's already there. The first one on a new branch can start from any version, because the branch has the one trunk had, such as `1.3.0-dev`.

### Making a backport

1. Merge the fix to trunk.
2. Create a branch from `release/X.Y` (if there's none yet, press **Prepare release** for the patch first, so that central creates it) and run `git cherry-pick -x <commit>` for the commit the trunk PR landed as. For a merge commit, add `-m 1`. Pick several in the order they landed, and keep one commit for each: the check reads only the last `cherry picked from` line of a commit.
3. Change nothing else. Leave the new file in `changelog/` and `x.x.x` as they are, whether or not the version was already prepared or tagged. The next preparation takes care of them.
4. Open a PR into `release/X.Y`. If the trunk PR had the `no changelog` label, add it here too. To pick up later changes to the release branch, update the PR from that branch, never from trunk.

If the version was already prepared but not tagged, prepare it again after merging the backport.

The `(cherry picked from commit …)` lines only tell the check which commits to compare. It then checks that each one landed on trunk after the release branch was cut, applies them to the release branch itself, and compares every file and file mode with the PR. A missing change fails as an extra one does.

A trunk commit that conflicts with the release branch fails, even if the PR resolves the conflict. So does a PR that needs a different change on the release branch. Backport what the fix builds on too, or leave it for the next minor release. A fix next to an `x.x.x` that a preparation already replaced also conflicts, because trunk still has `x.x.x` there. Before you land such a fix, put that version on trunk, for example by merging the **Update trunk** PR. No label or comment makes the check pass.

A commit that takes back a change often just removes its change file. If the release branch's changelog already lists that change, the backport also needs a new change file that says it was taken back. Land that on trunk in a PR of its own and pick it too. In the same commit, git can take it for a renamed copy of the removed file, and then the backport conflicts.

### Requiring the check

Don't require this check by its name. Any workflow on the PR's own branch can report a check with the same name. An organization ruleset can require the workflow file itself, from this repository at a fixed commit, so a PR can't change what runs. An organization owner has to create it. Nothing enforces the check until then.

Create two organization rulesets for the plugin repositories and the branch pattern `release/*`. A bypass covers a whole ruleset, and nobody may skip the check. Both have **Require a pull request before merging**, with only merge commits and squash merging allowed. **Rebase and merge** replays the PR's commits one by one, so it can land changes that the checked result doesn't have.

The first, **Backports**, has an empty bypass list and these rules:

- **Require workflows to pass before merging**: `.github/workflows/check-release-backport.yml` from `woocommerce/.github`, pinned to a reviewed commit SHA. Select **Do not require workflows on creation**, or central can't create the branch.
- **Block force pushes** and **Restrict deletions**. The release branch stays for the line's later patches.

The second, **Approvals**, asks for one approval on every PR into the branch. Its pull request rule also has **Require approval of the most recent reviewable push** and **Dismiss stale pull request approvals when new commits are pushed**, so neither the PR's author nor whoever pushed last can give that approval. Only the repository admin role bypasses it, with **For pull requests only**. An admin can then merge a backport without an approval. Don't do that with a release PR: central and **Build and tag** refuse the release unless someone approved it before it was merged.

The check trusts trunk, so trunk has to require PRs and block force pushes. A version's tag says which commit shipped, so add a repository tag ruleset for `*.*.*` with **Restrict updates** and **Restrict deletions**, and let only the repository admin role bypass it. An admin has to delete the tag of a version that must never ship before that version can be prepared again.

Check what else the plugin runs on PRs into release branches. `Validate @version Tag` wants `x.x.x`, which a preparation replaces with the version, so the [`@version` check](actions/check-version/action.yml) skips central's `prepare/` and `update-trunk/` branches. The [changelog check](actions/check-changelog/action.yml) wants a new change file, so central gives its preparation PRs the `no changelog` label.

Trunk can have the next version with `-dev`, such as `1.3.0-dev`, while its stable tag stays at the last release. Before a plugin's trunk does, pin its callers of Plugin Check and the `@version` check to a commit from this repository that allows it. Otherwise Plugin Check fails on the stable tag, and the `@version` check on the PR that changes trunk's version. Remove its `ci-release-smoke-test.yml` too. It runs as soon as central creates the release branch, and fails because that still has trunk's `-dev` version.

Try the rulesets on one repository first. Confirm that central can still create the branch, that a direct push is refused, that a PR needs someone else's approval, that **Rebase and merge** isn't offered, that a correct backport and a preparation pass, that one with an extra change can't merge, and that a commit that passed in one PR still needs its own run in a new PR into another release branch. To change the check, land it here and then update the pinned SHA.

The check has these limits:

- It trusts what is already on the release branch, and anyone with write access can create that branch.
- Branch names that start with `prepare/` are only for central, and the check refuses them from a person or a fork. It can't tell which bot opened a PR, or who pushed to its branch later. Don't merge a preparation that central didn't make: central then refuses to release from the branch until someone repairs it, as release-central's README describes, and preparing the version again doesn't help.
- It works out what a preparation has to change, but doesn't see the run that made it. The "tested up to" versions and the changelog date can be anything.
- Anyone with write access can create a version tag, because **Build and tag** does that with the workflow's own token. A tag made by hand blocks the line's next preparations until an admin deletes it. On an approved preparation's merge commit, it lets **Build and tag** release that commit without the backports merged after it. It can't release anything that wasn't approved.
- GitHub doesn't start it for PRs opened with a workflow's `GITHUB_TOKEN`, for PRs that were open before the ruleset, or when a PR's base branch changes. Push a commit, or close and reopen the PR.
- A PR moved from one release branch to another keeps the result from the first one, so it can merge unchecked. Close and reopen it before merging.
- GitHub doesn't run it again when the release branch moves. Update a backport from the release branch if another one merged after the check passed. A preparation has to be made again. **Build and tag** refuses a release whose preparation landed on a branch that had moved.
- It accepts a commit that was reverted on trunk later. Reviewers have to catch that.

## When Dependabot cannot update a plugin dependency

In the affected plugin repository, use the following steps for pnpm and Composer dependencies. For `security_update_not_possible`, compare the affected manifest and version range in the alert with the current default branch's lockfile and any open or merged updates. If the affected version is gone, check the exact manifest path and the latest scan before repeating the update. The [Dependency advisories check](.github/workflows/plugin-audit.yml) reports open high or critical alerts. For a dismissed alert, verify that the recorded reason still applies to the dependency and how the plugin uses it.

If the alert is open and the affected version remains, open the affected manifest's **Recent update jobs** under **Insights → Dependency graph → Dependabot**, when available. Start with `conflicting-dependencies`. A `latest-resolvable-version` below `lowest-non-vulnerable-version` means Dependabot found no resolvable fix. If the log has no usable versions or conflicts, use the patched version from the advisory. From the affected commit, run `pnpm install --frozen-lockfile`, then trace the parent with `pnpm why <package>` or `pnpm -r why <package>` from a workspace root. For Composer, run `composer why-not --locked -t <package> <fixed-version>` in the affected project. Check every installed major version against its own affected range. Update the smallest blocking constraint, refresh the lockfile and test the affected build or suite. Merge the fix to the default branch. After the dependency graph refreshes, confirm that the same alert is **Fixed**.

## Updating the plugin callers

1. Review the shared diff and record its full commit SHA. Pin reusable workflows and actions to the reviewed SHA in the plugin callers. If a caller already enables local CI receipts, verify its full receipt-free run before updating the pin.
2. Start with Bookings Availability. Exercise the required contexts, a PR with explicit test versions, and any scheduled or manual path the change touches.
3. Check repository-specific behavior in Accommodation Bookings, the Back in Stock Notifications Migrator, Coupon Campaigns, and Product Bundles. Then roll out to the remaining plugins.

See the plugin's `AGENTS.md` for release steps and local commands. [Start Release](.github/workflows/plugin-release-start.yml) prepares the branch and opens the release PR. [Publish release](.github/workflows/plugin-release.yml) uses the verified candidate.

Every caller must grant its `publish` job `id-token: write` and `actions: write` when it pins this version of Publish release, including callers that use only public dependencies. The called workflow declares these permissions for the broker and cache cleanup jobs. No shared workflow accepts `ORG_DOWNLOADS`: remove any remaining mapping from the caller.

For candidates that set `config.woo.e2e.privatePlugins`, list the private plugins in `.github/a8c-apps.json` on the default branch. The candidate's `bin/hooks/e2e-prepare.sh` reads them from `$WOO_PRIVATE_PLUGINS_DIR` or `$WOO_PRIVATE_PLUGIN_ZIPS_DIR`.

Use **Re-run failed jobs** for lint, PHPUnit, ZIP build, broker download, or E2E failures that don't use private plugins. If the broker download fails, this retries the download with a fresh cache key. The broker's generic advice to re-run all jobs doesn't apply after Publish release pins the candidate.

If broker-backed E2E fails, start a new **Publish release** run from trunk for the same release branch. The previous attempt's private dependency cache has been cleaned up, and E2E rejects a key from that attempt. Each new dispatch pins its candidate and ZIP.

After E2E passes, use **Re-run failed jobs** to retry publishing, deployment, or QIT package publishing. **Re-run all jobs** is rejected once an earlier attempt has successfully pinned the release candidate.

### Releases deployed by release-central

Plugins onboarded to `Automattic/release-central` call `plugin-release-start-central.yml` and `plugin-release-central.yml` instead, and move both callers together. **Prepare release** runs Composer packages from `release/X.Y`, so before a plugin calls it, set up the [rulesets for `release/*`](#requiring-the-check). These workflows take no secrets: the first uploads the release patch, the second stops after the GitHub release, and central does the rest. Copy the inputs and permissions from each workflow's header. They don't send Slack messages or publish QIT packages.

Start and retry both workflows from Releases V2, not from GitHub's Actions tab. Central accepts only the first attempt of a build that Releases V2 started. **Publish release** refuses a rerun, but not a run started by hand, which leaves a GitHub release that central won't deploy. If an earlier build already released the version, follow the troubleshooting table in release-central's README before you press **Build and tag** again. If only the private plugin cleanup failed, delete that cache by hand, because rerunning the job also makes central refuse the build.

Every `X.Y.Z` is released from one `release/X.Y` branch, which is never merged back and never deleted. Central cuts it from trunk for `X.Y.0`, or from the last tag of a line that shipped before the plugin moved to central. Fixes land on trunk first. Then cherry-pick them onto the branch in a PR of their own, with their change files and `x.x.x` left as they are. Only **Prepare release** turns those into the changelog and the version.

`X.Y.0` and patches are released in the same way:

1. Press **Prepare release**. Central opens the release PR, from a `prepare/` branch into `release/X.Y`.
2. Once its checks pass, have someone approve that PR, then merge it. Nothing is merged into trunk, so conflicts with trunk don't matter.
3. Press **Build and tag**. It releases the commit that the PR landed as.

Until the version is tagged, something merged into `release/X.Y` after the release PR needs a new one: press **Prepare release** for the same version again. It adds the new changes to that version's changelog. Do the same if a release PR was merged without an approval, or after the branch had moved. If there's nothing new to add, the new PR is empty and only asks for the approval.

**Build and tag** refuses a version unless its release PR came from a bot, someone with write access approved it before it was merged, and exactly the approved content landed on the commit it was prepared on. Central also checks that its own app opened the PR. Every check that trunk's rulesets require must have passed on the release PR, so the workflows of those checks have to run on PRs into `release/**` too. **Build and tag** also refuses a version that still has a change file or an `x.x.x` to replace.

Keep trunk at the next version with `-dev`, such as `1.3.0-dev`, and its stable tag at the last release. First pin [the checks that allow it](#requiring-the-check). When central prepares `X.Y.0`, it also opens a PR that moves trunk to `X.(Y+1).0-dev`. If trunk's version has no `-dev`, make that change by hand once. Write it only where **Prepare release** updates the version, so not in prose such as the plugin's README: central refuses a release if it finds it anywhere else. The version you enter in Releases V2 is the one that's released, whatever trunk says.

A plugin's first release through central can be a patch. If there's no `release/X.Y`, because the line shipped before the plugin moved to central or because someone deleted the branch, **Prepare release** only names the line's last tag, and central decides whether it can create the branch there. Backport the fixes after that, then press **Prepare release** again. A line without a tag can't get a patch.

After **Finish**, central's **Update trunk** opens a PR that brings the changelog and the stable tag back to trunk, writes the version where the release replaced `x.x.x`, and removes the change files that shipped. Do what its **Check by hand** section asks, if it has one, then merge it before you prepare the next `X.Y.0`. Otherwise that release would list the same changes again, and central refuses to start it.

## Checking QIT packages on pull requests

For ready PRs with QIT enabled, workflow changes and changes under `tests/{qit,e2e,fixtures,_support,_data,upgrade}/` or to `tests/integration/fixtures.php`, `bin/hooks/e2e-prepare.sh`, `bin/configure_wp_env.sh`, `.wp-env.test.json`, `package.json` or `pnpm-lock.yaml` require a separate QIT package check. When adding a fixture outside these paths, update [the QIT selector](actions/plugin-release-tools/qit-prepare.sh). The check is independent of the plugin’s product filter.

## Publishing QIT E2E packages with releases

Set `with.publish-qit-package: true` on the caller's `plugin-release.yml` job and forward its `ORG_PARTNER_SECRET` alongside `ORG_PARTNER_USER`. The build ZIP slug is the QIT namespace. The QIT partner account needs access to the matching WooCommerce.com extension, including for WordPress.org releases. Set `config.woo.release.wpOrgSlug` so the workflow can confirm WordPress.org deployment.

The release checkout must provide `tests/qit/build.cjs`. The builder prints the path of a fresh directory under `TMPDIR` containing the public test files and locked runtime dependencies. Its root `qit-test.json` declares `<slug>/e2e` with relative `test.results.ctrf-json` and `test.results.blob-dir` paths. The Playwright runner writes both reports.

The preparation job builds from the pinned release commit and tests an extraction of the archive against the verified production ZIP. It records browser assertion failures in the job summary. The package must run browser tests, complete its setup and teardown, and generate both reports. The existing release checks still gate deployment.

The final job downloads the tested archive after WooCommerce.com or WordPress.org confirms the release and the release PR is merged. It verifies the package published under the plugin version, then promotes the same bytes to `:latest` if the release destination still offers that version. Use **Re-run failed jobs** to retry the upload from the tested artifact. A numbered package with a different checksum fails the retry.

## Running QIT E2E packages in Cron QIT

Set `with.test-package: true` on the caller's `plugin-cron-qit.yml` job. The schedule builds the package from the scheduled commit, not the published one, so the specs match the tested ZIP. It runs the package on the WordPress and WooCommerce release candidates. Without a WordPress release candidate it uses stable WordPress, and without a WooCommerce release candidate it uses the WooCommerce nightly build. The job summary names the versions. A browser test failure fails the run and the Slack message. The Playwright reports are kept as an artifact for 14 days. A manual run tests the package only on the default branch, because the package code runs next to the QIT credentials.
