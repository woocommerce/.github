const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {mkdtempSync, readFileSync, rmSync, writeFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');

const root = join(__dirname, '..');
const verdict = join(root, 'actions/check-trunk-results/check-results.cjs');
const cleanup = join(root, 'actions/clean-trunk-dependencies/clean.sh');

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
	['config', 'skipped', {broker: true}],
	['config', 'failure', {}],
	['spelling', undefined, {}],
	['phpstan', 'cancelled', {}],
	['js-lint', 'skipped', {capabilities: {js: true}}],
	['integration-tests', 'skipped', {capabilities: {integration: true}}],
	['e2e-tests', 'failure', {capabilities: {e2e: true}}],
	['php-tests', 'skipped', {capabilities: {phpunit: true}}],
	['plugin-check', 'skipped', {capabilities: {pluginCheck: true}}],
	['e2e-tests', 'skipped', {capabilities: {e2e: true}}],
	['deps', 'failure', {broker: true}],
	['deps-cleanup', 'skipped', {broker: true}],
]) {
	test(`fails when ${job} is ${result ?? 'missing'}${extra.broker ? ' in broker CI' : ''}`, () => {
		const run = runVerdict({...extra, overrides: {[job]: result ? {result} : undefined}});
		assert.equal(run.status, 1, run.stdout + run.stderr);
		assert.ok(run.stdout.includes(`::error::${job}: ${result ?? 'missing'}`), run.stdout + run.stderr);
		if (job === 'config' && result === 'skipped') {
			assert.ok(run.stdout.includes('::error::Trunk CI requires a default-branch push.'), run.stdout);
		}
	});
}

for (const result of ['failure', 'success']) {
	test(`rejects an unknown job with result ${result}`, () => {
		const run = runVerdict({overrides: {qit: {result}}});
		assert.equal(run.status, 1, run.stdout + run.stderr);
		assert.match(run.stdout, /::error::qit: unexpected job/);
	});
}

for (const json of ['', '{', '{}', '{"capabilities":[]}', '{"capabilities":"x"}']) {
	test(`reports invalid config output (${JSON.stringify(json)})`, () => {
		const run = runVerdict({overrides: {config: {result: 'success', outputs: {json}}}});
		assert.equal(run.status, 1, run.stdout + run.stderr);
		assert.match(run.stdout, /::error::config: invalid JSON output/);
		assert.equal(run.stderr, '');
	});
}

function runCleanup(t, {reportedKey = '', responses = {}}) {
	const dir = mkdtempSync(join(tmpdir(), 'trunk-cleanup-test-'));
	t.after(() => rmSync(dir, {recursive: true, force: true}));
	const log = join(dir, 'calls');
	writeFileSync(log, '');
	writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify(args) + '\\n');
const commands = JSON.parse(process.env.TEST_RESPONSES);
const command = args.includes('DELETE') ? 'delete:' + args.at(-1)
	: args.includes('--paginate') ? 'list' : args[1];
const response = commands[command];
if (!response) {
	console.error('Unexpected gh command:', args.join(' '));
	process.exit(2);
}
if (response.stdout) console.log(response.stdout);
if (response.stderr) console.error(response.stderr);
process.exitCode = response.stderr ? 1 : 0;
`, {mode: 0o755});
	const run = spawnSync('bash', [cleanup], {
		encoding: 'utf8',
		env: {
			...process.env,
			PATH: `${dir}:${process.env.PATH}`,
			DEPENDENCIES_CACHE_KEY: reportedKey,
			GITHUB_REPOSITORY: 'woocommerce/example',
			GITHUB_REF: 'refs/heads/trunk',
			GITHUB_RUN_ID: '70',
			GITHUB_RUN_ATTEMPT: '2',
			TEST_CALLS: log,
			TEST_RESPONSES: JSON.stringify(responses),
		},
	});
	const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
	return {...run, calls};
}

const cacheApi = 'repos/woocommerce/example/actions/caches';
const currentCache = attempt => `${cacheApi}?key=trunk-private-dependencies-70-${attempt}&ref=refs%2Fheads%2Ftrunk`;

test('cleans up an interrupted broker download and removes only completed trunk caches', t => {
	const run = runCleanup(t, {responses: {
		[`delete:${currentCache(2)}`]: {stderr: 'gh: Not Found (HTTP 404)'},
		list: {stdout: [
			'51\ttrunk-private-dependencies-60-1',
			'52\ttrunk-private-dependencies-61-2',
			'53\ttrunk-private-dependencies-62-4',
			'54\tprivate-dependencies-63-1',
		].join('\n')},
		'repos/woocommerce/example/actions/runs/60/attempts/1': {stdout: 'completed'},
		'repos/woocommerce/example/actions/runs/61/attempts/1': {stdout: 'completed'},
		'repos/woocommerce/example/actions/runs/61/attempts/2': {stdout: 'in_progress'},
		'repos/woocommerce/example/actions/runs/62/attempts/4': {stderr: 'HTTP 503'},
		[`delete:${cacheApi}/51`]: {},
	}});
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.deepEqual(run.calls[0], ['api', '--silent', '--method', 'DELETE', currentCache(2)]);
	assert.ok(run.calls[1].includes('--paginate'));
	assert.deepEqual(run.calls.filter(args => args.includes('DELETE')).map(args => args.at(-1)), [
		currentCache(2), `${cacheApi}/51`,
	]);
	assert.match(run.stdout, /Couldn't verify the run attempt for cache 53/);
});

test('uses the broker output on retry and reports deletion errors after sweeping', t => {
	const run = runCleanup(t, {
		reportedKey: 'trunk-private-dependencies-70-1',
		responses: {
			[`delete:${currentCache(1)}`]: {stderr: 'gh: Forbidden (HTTP 403)'},
			list: {stdout: '51\ttrunk-private-dependencies-60-1'},
			'repos/woocommerce/example/actions/runs/60/attempts/1': {stdout: 'completed'},
			[`delete:${cacheApi}/51`]: {},
		},
	});
	assert.equal(run.status, 1, run.stdout + run.stderr);
	assert.deepEqual(run.calls.filter(args => args.includes('DELETE')).map(args => args.at(-1)), [
		currentCache(1), `${cacheApi}/51`,
	]);
	assert.match(run.stdout, /::error::Couldn't delete private dependencies cache trunk-private-dependencies-70-1/);
});
