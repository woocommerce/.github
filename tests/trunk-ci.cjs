const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
const {mkdtempSync, readFileSync, rmSync, writeFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');

const root = join(__dirname, '..');
const verdict = join(root, 'actions/check-trunk-results/check-results.cjs');

function runVerdict({capabilities = {}, overrides = {}, broker = false} = {}) {
	const results = {
		config: {result: 'success', outputs: {json: JSON.stringify({capabilities})}},
		spelling: {result: 'success'},
		'php-lint': {result: 'success'},
		phpstan: {result: 'success'},
		'js-lint': {result: capabilities.js ? 'success' : 'skipped'},
		actionlint: {result: 'success'},
		'php-tests': {result: capabilities.phpunit ? 'success' : 'skipped'},
		'integration-tests': {result: capabilities.integration ? 'success' : 'skipped'},
		build_project: {result: 'success'},
		'plugin-check': {result: capabilities.pluginCheck ? 'success' : 'skipped'},
		'e2e-tests': {result: capabilities.e2e ? 'success' : 'skipped'},
		...(broker ? {deps: {result: 'success'}, 'deps-cleanup': {result: 'success'}} : {}),
		...overrides,
	};
	return spawnSync(process.execPath, [verdict], {
		encoding: 'utf8',
		env: {...process.env, CI_RESULTS: JSON.stringify(results), CI_PRIVATE_DEPS: String(broker)},
	});
}

test('allows disabled checks to skip and accepts complete standard and broker runs', () => {
	for (const options of [{}, {broker: true, capabilities: {js: true, phpunit: true, integration: true, pluginCheck: true, e2e: true}}]) {
		const result = runVerdict(options);
		assert.equal(result.status, 0, result.stdout + result.stderr);
	}
});

for (const [job, result, extra] of [
	['config', 'skipped', {}],
	['spelling', undefined, {}],
	['phpstan', 'cancelled', {}],
	['js-lint', 'skipped', {capabilities: {js: true}}],
	['integration-tests', 'skipped', {capabilities: {integration: true}}],
	['e2e-tests', 'failure', {capabilities: {e2e: true}}],
	['deps', 'failure', {broker: true}],
	['deps-cleanup', 'skipped', {broker: true}],
]) {
	test(`fails when ${job} is ${result ?? 'missing'}`, () => {
		const run = runVerdict({...extra, overrides: {[job]: result ? {result} : undefined}});
		assert.equal(run.status, 1, run.stdout + run.stderr);
		assert.ok(run.stdout.includes(`::error::${job}: ${result ?? 'missing'}`), run.stdout + run.stderr);
	});
}

test('both callers pass the previous push SHA to shared PHP lint', () => {
	const workflow = readFileSync(join(root, '.github/workflows/plugin-php-lint.yml'), 'utf8');
	assert.match(workflow, /BASE_REF: \$\{\{ inputs\.base-ref \|\| github\.event\.pull_request\.base\.sha }}/);
	for (const file of ['plugin-trunk-ci.yml', 'plugin-trunk-ci-private-deps.yml']) {
		const source = readFileSync(join(root, '.github/workflows', file), 'utf8');
		assert.match(source, /base-ref: \$\{\{ github\.event\.before }}/, file);
		assert.doesNotMatch(source, /local-ci-decisions:/, file);
	}
});

test('broker CI gates the download on a private default-branch push and caller confirmation', () => {
	const source = readFileSync(join(root, '.github/workflows/plugin-trunk-ci-private-deps.yml'), 'utf8');
	assert.match(source, /if: >-\n\s+\$\{\{ github\.event_name == 'push' && github\.ref == format\('refs\/heads\/\{0}', github\.event\.repository\.default_branch\)\n\s+&& github\.event\.repository\.private && inputs\.fork-pr-workflows-disabled }}/);
	assert.match(source, /^  deps:\n    name: Private dependencies\n    needs: config$/m);
	const result = runVerdict({broker: true, overrides: {config: {result: 'skipped'}}});
	assert.equal(result.status, 1, result.stdout + result.stderr);
	assert.match(result.stdout, /requires a default-branch push in a private repository with fork PR workflows disabled/);
});

test('PHP lint sees both commits on a push and fails if the previous commit is unavailable', (t) => {
	const workflow = readFileSync(join(root, '.github/workflows/plugin-php-lint.yml'), 'utf8');
	const step = /- name: Run PHP checks\n[\s\S]+?        run: \|\n((?:^ {10}[^\n]*\n)+)/m.exec(workflow)?.[1];
	assert.ok(step, 'Could not find the PHP check script');
	const repo = mkdtempSync(join(tmpdir(), 'trunk-ci-test-'));
	t.after(() => rmSync(repo, {recursive: true, force: true}));
	const git = (...args) => execFileSync('git', args, {cwd: repo, encoding: 'utf8'}).trim();
	git('init', '--quiet');
	const commit = message => git('-c', 'user.name=CI Test', '-c', 'user.email=ci@example.test',
		'commit', '--quiet', '--allow-empty', '-m', message);
	commit('Previous trunk');
	const before = git('rev-parse', 'HEAD');
	for (const file of ['first.php', 'second.php']) {
		writeFileSync(join(repo, file), '<?php\n');
		git('add', file);
		commit(file);
	}
	const script = 'composer() { git diff --name-only "$BASE_REF" HEAD; }\n' + step;
	const lint = base => spawnSync('bash', ['-e', '-c', script], {
		cwd: repo, encoding: 'utf8', env: {...process.env, BASE_REF: base, PUSH_BASE_REF: base},
	});
	const result = lint(before);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout.trim(), 'first.php\nsecond.php');

	const unavailable = lint('0'.repeat(40));
	assert.equal(unavailable.status, 1, unavailable.stdout + unavailable.stderr);
	assert.match(unavailable.stdout, /The previous branch commit is unavailable/);
});
