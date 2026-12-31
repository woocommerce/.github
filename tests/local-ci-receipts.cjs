const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {readFileSync, readdirSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {lookup, report, fixedJobNames} = require('../actions/local-ci-receipts/receipts.cjs');

const appId = 4830646;
const repo = {owner: 'woocommerce', repo: 'plugin'};
const fullName = 'woocommerce/plugin';
const baseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const mergeSha = 'c'.repeat(40);
const prefix = 'local-ci/v1: ';
const codingStandards = 'CI / PHP / Coding standards (PHP 8.4)';
const js = 'CI / JS Linting / JavaScript';
const phpstan = 'CI / PHPStan / phpstan';
const isolated = 'CI / PHP / Isolated tests (PHP 8.4)';
const spelling = 'CI / Spelling / Check for typos';

function setup(options = {}) {
	const config = {
		version: 1, host: 'github.com', repository: fullName, baseBranch: 'trunk',
		enabled: true, app: {appId}, receiptPrefix: prefix,
		docker: {images: {php84: {image: 'example/php:8.4'}}},
		eligible: [
			{type: 'php-lint', match: {phpVersion: '8.4'}, image: 'php84'},
			{type: 'js'},
			{type: 'phpstan', match: {phpVersion: '8.4'}},
		],
		...options.config,
	};
	const raw = JSON.stringify(config);
	const digest = createHash('sha256').update(raw).digest('hex');
	const metadata = `v1;author=octocat;base=${baseSha};config=${digest};mode=docker;reset=none;tool=0.5.2`;
	const passing = {
		id: 42, name: prefix + (options.jobName ?? codingStandards), app: {id: appId},
		head_sha: headSha, status: 'completed', conclusion: 'success', external_id: metadata,
		html_url: 'https://github.com/woocommerce/plugin/runs/42',
	};
	const context = {
		repo,
		sha: mergeSha,
		eventName: options.eventName ?? 'pull_request',
		payload: {pull_request: {
			draft: options.draft ?? false,
			base: {sha: baseSha, ref: 'trunk', repo: {full_name: fullName}},
			head: {sha: headSha, repo: {full_name: options.sourceRepo ?? fullName}},
			user: {login: 'octocat'},
		}},
	};
	const calls = [];
	const outputs = {};
	const logs = [];
	const github = {rest: {
		repos: {
			async getContent({ref, path}) {
				calls.push(['content', ref, path]);
				if (options.throwOnRead || options.noConfig) {
					throw Object.assign(new Error('Cannot read file'), {status: options.noConfig ? 404 : 503});
				}
				if (path === 'package.json') {
					return {data: JSON.stringify({
						config: {
							woo: {capabilities: {jsTests: options.jsTests ?? true}},
							wooLocalCi: {jsCoverage: options.jsCoverage},
						},
						scripts: {'test:js': options.jsScript ?? 'vitest'},
					})};
				}
				if (path === 'tools/php-stubs/composer.json') {
					if (options.stubManifest === undefined) {
						throw Object.assign(new Error('Missing manifest'), {status: 404});
					}
					return {data: JSON.stringify(options.stubManifest)};
				}
				return {data: ref === headSha && options.changedConfig ? raw + '\n' : raw};
			},
			async getCollaboratorPermissionLevel({username}) {
				calls.push(['collaborator', username]);
				return {data: {permission: options.permission ?? 'write'}};
			},
		},
		checks: {
			async listForRef({ref, app_id: requestedApp, filter}) {
				calls.push(['checks', ref, requestedApp, filter]);
				if (options.checksUnavailable) {
					throw new Error('Checks not available to the installation');
				}
				const check_runs = options.checks ? options.checks(passing, metadata) : [passing];
				return {data: {check_runs, total_count: options.totalCount ?? check_runs.length}};
			},
		},
		git: {
			async getCommit({commit_sha}) {
				calls.push(['commit', commit_sha]);
				const sha = options.mergeTreeDiffers && commit_sha === mergeSha ? 'd'.repeat(40) : 'e'.repeat(40);
				return {data: {tree: {sha}}};
			},
		},
	}};
	const core = {
		info: (message) => logs.push(['info', message]),
		warning: (message) => logs.push(['warning', message]),
		setOutput: (key, value) => { outputs[key] = value; },
	};
	return {calls, outputs, logs, run: () => lookup({context, github, core, disabled: options.disabled, frontend: options.frontend, privatePhpstan: options.privatePhpstan})};
}

test('accepts a passing receipt on a ready PR after checking both configs and the author permission', async () => {
	const fixture = setup({draft: false});
	await fixture.run();
	assert.deepEqual(JSON.parse(fixture.outputs.receipts), {
		[codingStandards]: {substituted: true, id: 42},
	});
	assert.deepEqual(fixture.calls, [
		['content', baseSha, '.github/local-ci.json'],
		['content', headSha, '.github/local-ci.json'],
		['collaborator', 'octocat'],
		['checks', headSha, appId, 'all'],
		['commit', headSha],
		['commit', mergeSha],
	]);
});

test('accepts a passing receipt on a draft PR', async () => {
	const fixture = setup({draft: true});
	await fixture.run();
	assert.deepEqual(JSON.parse(fixture.outputs.receipts), {
		[codingStandards]: {substituted: true, id: 42},
	});
});

for (const [label, opts] of [
	['kill switch', {disabled: '1'}],
	['a base-branch push', {eventName: 'push'}],
	['merge group', {eventName: 'merge_group'}],
	['fork', {sourceRepo: 'somebody/plugin'}],
	['unconfigured repo', {noConfig: true}],
	['disabled config', {config: {enabled: false}}],
	['config targets another repo', {config: {repository: 'somebody/plugin'}}],
	['config changes in the PR', {changedConfig: true}],
	['read-only author', {permission: 'read'}],
	['metadata lookup failure', {throwOnRead: true}],
	['checks API failure', {checksUnavailable: true}],
	['no receipt', {checks: () => []}],
	['head SHA mismatch', {checks: (run) => [{...run, head_sha: mergeSha}]}],
	['unexpected App', {checks: (run) => [{...run, app: {id: 5}}]}],
	['other author', {checks: (run, metadata) => [{...run, external_id: metadata.replace('octocat', 'somebody')}]}],
	['different config fingerprint', {checks: (run, metadata) => [{...run, external_id: metadata.replace('config=', 'config=x')}]}],
	['stale base', {checks: (run, metadata) => [{...run, external_id: metadata.replace(baseSha, mergeSha)}]}],
	['PR and merge trees differ', {mergeTreeDiffers: true}],
	['duplicated metadata fields', {checks: (run, metadata) => [{...run, external_id: metadata + ';author=octocat'}]}],
	['unsupported job', {jobName: 'CI / E2E tests'}],
	['workflow lint always runs in Actions', {jobName: 'CI / Workflow lint', config: {eligible: [{type: 'workflow-lint'}]}}],
	['the rule matches a different prefix', {config: {eligible: [{type: 'php-lint', namePrefix: 'CI / PHP / Isolated tests'}]}}],
	['the rule excludes this job name', {config: {eligible: [{type: 'php-lint', exclude: ['Coding standards']}]}}],
	['config only permits PHP 8.4', {jobName: 'CI / PHP / Coding standards (PHP 7.4)'}],
	['native receipt for a Docker rule', {checks: (run, metadata) => [{...run, external_id: metadata.replace('docker', 'native')}]}],
	['incomplete check page', {totalCount: 150}],
	['newest receipt is still running', {checks: (run) => [run, {...run, id: 43, status: 'in_progress'}]}],
	['JS tests declare coverage', {jobName: js, jsCoverage: true}],
	['JS tests have no coverage declaration', {jobName: js}],
	['JS tests have a non-boolean coverage declaration', {jobName: js, jsCoverage: 'false'}],
	['PHPStan needs private stubs', {jobName: phpstan, privatePhpstan: true}],
	['PHPStan uses a private repository', {jobName: phpstan, stubManifest: {repositories: [{type: 'vcs'}]}}],
]) {
	test(`falls back to GitHub Actions for ${label}`, async () => {
		const fixture = setup(opts);
		await fixture.run();
		assert.deepEqual(JSON.parse(fixture.outputs.receipts), {});
		if (opts.disabled || opts.eventName || opts.sourceRepo) {
			assert.deepEqual(fixture.calls, []);
		}
	});
}

for (const [label, opts] of [
	['docs-only JavaScript job', {frontend: false, jsCoverage: true, jsScript: 'vitest --coverage'}],
	['frontend JavaScript job without tests', {jsTests: false}],
	['frontend JavaScript job with tests that produce no coverage', {jsCoverage: false}],
]) {
	test(`accepts a receipt for a ${label}`, async () => {
		const fixture = setup({jobName: js, ...opts});
		await fixture.run();
		assert.deepEqual(JSON.parse(fixture.outputs.receipts), {
			[js]: {substituted: true, id: 42},
		});
	});
}

for (const [jobName, options] of [
	[isolated, {config: {eligible: [{type: 'php-isolated', match: {phpVersion: '8.4'}}]}}],
	[phpstan, {}],
	[spelling, {config: {eligible: [{type: 'spelling'}]}}],
]) {
	test(`accepts a passing receipt for ${jobName}`, async () => {
		const fixture = setup({jobName, ...options});
		await fixture.run();
		assert.deepEqual(JSON.parse(fixture.outputs.receipts), {
			[jobName]: {substituted: true, id: 42},
		});
	});
}

for (const conclusion of ['failure', 'timed_out']) {
	test(`a later ${conclusion} receipt supersedes a passing receipt and is compared`, async () => {
		const fixture = setup({checks: (run) => [run, {...run, id: 43, conclusion}]});
		await fixture.run();
		assert.deepEqual(JSON.parse(fixture.outputs.receipts), {
			[codingStandards]: {substituted: false, id: 43, conclusion, kind: 'failed-receipt'},
		});
	});
}

// The first four SHA-256 bytes of the fixture head + job name are 7f8eada1,
// which selects bucket 93. This vector is independent of the verifier.
for (const [rate, substituted] of [[93, true], [94, false], [-1, false], [101, false], ['10', false], [2.5, false]]) {
	test(`applies sample rate ${JSON.stringify(rate)} to the fixed bucket 93`, async () => {
		const fixture = setup({config: {eligible: [{type: 'php-lint', sampleRate: rate}]}});
		await fixture.run();
		assert.equal(JSON.parse(fixture.outputs.receipts)[codingStandards]?.substituted, substituted);
	});
}

test('a 100% sample rate retains the job and compares a successful receipt', async () => {
	const fixture = setup({config: {eligible: [{type: 'php-lint', sampleRate: 100}]}});
	await fixture.run();
	const sampled = JSON.parse(fixture.outputs.receipts)[codingStandards];
	assert.deepEqual(sampled, {substituted: false, id: 42, conclusion: 'success', kind: 'sample'});
	const messages = [];
	const core = {error: (message) => messages.push(message)};
	await report({core, decision: sampled, ciOutcomes: 'failure,skipped'});
	assert.match(messages[0], /local-ci-parity result=mismatch local=success ci=failure/);
});

test('reports matching and unfinished Actions jobs as notices', () => {
	const decision = {substituted: false, id: 42, conclusion: 'success', kind: 'sample'};
	const messages = [];
	const core = {notice: (message) => messages.push(message)};
	report({core, decision, ciOutcomes: 'success,not-applicable,success'});
	report({core, decision, ciOutcomes: 'success,cancelled'});
	assert.match(messages[0], /result=agree local=success ci=success/);
	assert.match(messages[1], /result=inconclusive local=success ci=cancelled/);
});

test('a setup failure leaves the checks inconclusive', () => {
	const decision = {substituted: false, id: 42, conclusion: 'success', kind: 'sample'};
	const messages = [];
	const core = {notice: (message) => messages.push(message)};
	report({core, decision, ciOutcomes: 'skipped,skipped,skipped'});
	assert.match(messages[0], /result=inconclusive local=success ci=skipped/);
});

test('a successful check and a skipped required check are inconclusive', () => {
	const decision = {substituted: false, id: 42, conclusion: 'success', kind: 'sample'};
	const messages = [];
	const core = {notice: (message) => messages.push(message)};
	report({core, decision, ciOutcomes: 'success,skipped,not-applicable'});
	assert.match(messages[0], /result=inconclusive local=success ci=skipped/);
});

const workflowDir = join(__dirname, '../.github/workflows');
const prWorkflows = ['plugin-pr-ci.yml', 'plugin-pr-ci-private-deps.yml'];

function workflowSource(filename) {
	return readFileSync(join(workflowDir, filename), 'utf8');
}

test('receipt names match the plugin workflows', () => {
	const wired = new Set();
	for (const filename of readdirSync(workflowDir)) {
		if (!filename.startsWith('plugin-') || !filename.endsWith('.yml')) {
			continue;
		}
		const names = workflowSource(filename).matchAll(/\[(?:'(CI \/ [^']+)'|format\('(CI \/ [^']+)', matrix\.php\))\]/g);
		for (const [, fixed, matrix] of names) {
			wired.add(fixed ?? matrix.replace('{0}', '8.4'));
		}
	}
	assert.deepEqual(wired, new Set([codingStandards, isolated, js, phpstan, spelling, qit]));
	assert.deepEqual(new Set(fixedJobNames), new Set([js, phpstan, spelling, qit]));
});

test('PR CI looks up receipts only on opted-in same-repo PRs without workflow changes', () => {
	for (const filename of prWorkflows) {
		const source = workflowSource(filename);
		const input = /^      local-ci-receipts:\n((?:^ {8}.+\n)+)/m.exec(source)?.[1] ?? '';
		const lookup = /^    local-ci:\n([\s\S]*?)(?=^    changes:)/m.exec(source)?.[1] ?? '';
		const condition = /^      if: \$\{\{ (.+) }}$/m.exec(lookup)?.[1] ?? '';
		assert.match(input, /^        default: false$/m, filename);
		assert.match(lookup, /^      needs: changes$/m, filename);
		assert.deepEqual(new Set(condition.split(' && ')), new Set([
			'inputs.local-ci-receipts',
			"github.event_name == 'pull_request'",
			'github.event.pull_request.head.repo.full_name == github.repository',
			"needs.changes.outputs.workflows == 'false'",
		]), filename);
	}
});

test('PR CI scopes job permissions except for the checkout-free receipt lookup', () => {
	for (const filename of prWorkflows) {
		const jobs = workflowSource(filename).split(/^jobs:\s*$/m)[1] ?? '';
		// Treat every non-comment line at the job indentation as a job key.
		assert.match(jobs, /^    local-ci:[ \t]*(?:#.*)?$/m, filename);
		const blocks = jobs.split(/^    ([^#\s].*)$/m);
		for (let i = 1; i < blocks.length; i += 2) {
			const [, name] = /^([\w-]+):[ \t]*(?:#.*)?$/.exec(blocks[i]) ?? [];
			assert.ok(name, `${filename}: unexpected job declaration ${blocks[i]}`);
			const body = blocks[i + 1];
			if (name === 'local-ci') {
				const actions = [...body.matchAll(/^\s+uses: (\S+)/gm)].map((match) => match[1]);
				assert.deepEqual(actions, ['$/actions/local-ci-receipts']);
				assert.doesNotMatch(body, /^\s+(?:- )?run:/m);
			} else if (!/^      permissions:/m.test(body)) {
				const nested = /^      uses: \.\/\.github\/workflows\/([\w.-]+)/m.exec(body);
				assert.ok(nested && /^permissions:/m.test(workflowSource(nested[1])), `${filename}: ${name} inherits caller permissions`);
			}
		}
	}
});

const qit = 'CI / QIT package / check';
const unit = 'CI / PHP / PHP 8.4 / WP latest / WC latest / WC_ORDER_DATASTORE=cpt';
const unitRule = {type: 'phpunit', match: {phpVersion: '8.4'}, image: 'php84'};
for (const [label, jobName, rule, accepted] of [
	['QIT package validation', qit, {type: 'qit-package'}, true],
	['a fully labelled PHPUnit leg', unit, unitRule, true],
	['a different PHPUnit runtime', unit.replace('8.4', '7.4'), unitRule, false],
	['a PHPUnit rule without a dedicated image', unit, {type: 'phpunit'}, false],
	['a PHPUnit rule naming an unknown image', unit, {...unitRule, image: 'missing'}, false],
	['broker integration', unit.replace('PHP /', 'PHP integration /'), unitRule, false],
	['the PHPUnit planner', 'CI / PHP / Plan PHPUnit legs', unitRule, false],
]) {
	test(label, async () => {
		const fixture = setup({jobName, config: {eligible: [rule]}});
		await fixture.run();
		assert.deepEqual(JSON.parse(fixture.outputs.receipts), accepted ? {[jobName]: {id: 42, substituted: true}} : {});
	});
}

test('PHPUnit falls back to Actions when the first matching rule has no named image', async () => {
	const eligible = [
		{type: 'phpunit', id: 'default', sampleRate: 100},
		{...unitRule, id: 'named', sampleRate: 0},
	];
	const fixture = setup({jobName: unit, config: {eligible}});
	await fixture.run();
	assert.deepEqual(JSON.parse(fixture.outputs.receipts), {});
});

for (const [label, docker, accepted] of [
	['no Docker config', undefined, false],
	['an empty image definition', {images: {php84: {}}}, false],
	['a non-string image reference', {images: {php84: {image: true}}}, false],
	['a blank build context', {images: {php84: {build: {context: ' '}}}}, false],
	['a repository Docker build', {images: {php84: {build: {context: 'docker/php84'}}}}, true],
]) {
	test(`PHPUnit receipt with ${label}`, async () => {
		const fixture = setup({jobName: unit, config: {eligible: [unitRule], docker}});
		await fixture.run();
		assert.deepEqual(JSON.parse(fixture.outputs.receipts), accepted ? {[unit]: {id: 42, substituted: true}} : {});
	});
}

test('the private caller checks actual stub requirements and keeps public PHPStan eligible', () => {
	const source = workflowSource('plugin-pr-ci-private-deps.yml');
	assert.match(source, /private-phpstan: \$\{\{ needs.changes.outputs.private-stubs/);
	assert.match(source.split('\n    phpstan:')[1].split('\n    js-lint:')[0], /local-ci-decisions:/);
});

test('both PR workflows pass decisions to PHP and QIT even when lookup is skipped', () => {
	for (const filename of prWorkflows) {
		for (const job of ['php-tests', 'qit-package']) {
			const block = workflowSource(filename).split('\n    ' + job + ':')[1].split(/\n    [\w-]+:/)[0];
			assert.match(block, /needs: \[changes, config, local-ci\]/);
			assert.ok(block.includes("!cancelled() && needs.changes.result == 'success' && needs.config.result == 'success'"));
			assert.ok(block.includes("local-ci-decisions: ${{ needs.local-ci.outputs.receipts || '{}' }}"));
		}
	}
});

test('only the exact ordinary PHPUnit leg can substitute and samples still run', () => {
	const source = workflowSource('plugin-phpunit.yml');
	const filter = source.match(/if \[\[ \$LOCAL_CI != [^\n]+\n([\s\S]*?)\n          fi/)[1];
	const leg = {label: unit.slice('CI / PHP / '.length), provision: 'install', coverage: false, pluginVersions: {}};
	const others = [
		{...leg, label: leg.label.replace('cpt', 'hpos')},
		{...leg, coverage: true},
		{...leg, provision: 'hook'},
		{...leg, pluginVersions: {bookings: '1.2.3'}},
	];
	for (const decision of [{substituted: true, id: 1}, {substituted: false, kind: 'sample', id: 2}]) {
		const output = require('node:child_process').execFileSync('bash', ['-ec', filter + '\necho "$matrix"'], {
			env: {...process.env, matrix: JSON.stringify([leg, ...others]), LOCAL_CI: JSON.stringify({[unit]: decision})},
		});
		const [first, ...rest] = JSON.parse(output);
		assert.deepEqual(first.localCi, decision);
		assert.ok(rest.every(row => !row.localCi));
	}
});

test('receipts only skip the step that runs the check when substituted', () => {
	const decision = (name) => `fromJSON(inputs.local-ci-decisions)['${name}'].substituted != true`;
	for (const [filename, command, guard] of [
		['plugin-phpunit.yml', 'name: Run PHPUnit', 'matrix.localCi.substituted != true'],
		['plugin-check-qit-package.yml', 'qit-prepare.sh" check', decision('CI / QIT package / check')],
		['plugin-phpstan-private-deps.yml', 'run: composer phpstan', decision(phpstan)],
	]) {
		const step = workflowSource(filename).split(/\n      - /).find((text) => text.includes(command));
		assert.equal(step.match(/^\s*if: (.+)$/m)[1], '${{ ' + guard + ' }}');
	}
	assert.equal(workflowSource('plugin-phpunit.yml').match(/LOCAL_CI: (.+)/)[1],
		"${{ github.event_name == 'pull_request' && inputs.suite == 'unit' && !inputs.scheduled && !inputs.trusted-plugins && inputs.checkout-ref == '' && inputs.php-version == '' && inputs.wp-version == '' && inputs.wc-version == '' && inputs.local-ci-decisions || '{}' }}");
});

for (const [label, repositories, eligible] of [
	['empty list', [], true],
	['explicit Packagist', {public: {type: 'composer', url: 'https://repo.packagist.org/'}}, true],
	['malformed sources', null, false],
	['a local package', [{type: 'path', url: 'package'}], false],
	['a private Composer registry', [{type: 'composer', url: 'https://example.org'}], false],
]) {
	test('PHPStan stub sources: ' + label, async () => {
		const fixture = setup({jobName: phpstan, stubManifest: {repositories}});
		await fixture.run();
		assert.equal(Boolean(JSON.parse(fixture.outputs.receipts)[phpstan]?.substituted), eligible);
	});
}
