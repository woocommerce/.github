const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');

const root = join(__dirname, '..');
const verdict = join(root, 'actions/check-trunk-results/check-results.cjs');
const cleanup = join(root, 'actions/clean-private-dependencies/clean.sh');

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

function runCleanup(t, {prefix = 'trunk-private-dependencies', keepHours = '0', reportedKey = '', responses = {}}) {
	const dir = mkdtempSync(join(tmpdir(), 'cache-cleanup-test-'));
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
if (command === 'list') {
	const {execFileSync} = require('node:child_process');
	response.stdout = execFileSync('jq', ['-r', args[args.indexOf('--jq') + 1]], {input: response.stdout, encoding: 'utf8'}).trim();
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
			CACHE_KEY: reportedKey,
			CACHE_KEY_PREFIX: prefix,
			KEEP_HOURS: keepHours,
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
const currentCache = attempt => `${cacheApi}?key=trunk-private-dependencies-70-${attempt}`;
const cacheList = (...caches) => JSON.stringify({
	actions_caches: caches.map(([id, key, ageHours = 0]) => ({
		id, key, created_at: new Date(Date.now() - ageHours * 3600000 - 1000).toISOString(),
	})),
});
const deleted = run => run.calls.filter(args => args.includes('DELETE')).map(args => args.at(-1));

test('cleans up an interrupted broker download and removes only completed trunk caches', t => {
	const run = runCleanup(t, {responses: {
		[`delete:${currentCache(2)}`]: {stderr: 'gh: Not Found (HTTP 404)'},
		list: {stdout: cacheList(
			[51, 'trunk-private-dependencies-60-1'],
			[52, 'trunk-private-dependencies-61-2'],
			[53, 'trunk-private-dependencies-62-4'],
			[54, 'private-dependencies-63-1'],
		)},
		'repos/woocommerce/example/actions/runs/60': {stdout: 'completed'},
		'repos/woocommerce/example/actions/runs/61': {stdout: 'in_progress'},
		'repos/woocommerce/example/actions/runs/62': {stderr: 'HTTP 503'},
		[`delete:${cacheApi}/51`]: {},
	}});
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.deepEqual(run.calls[0], ['api', '--silent', '--method', 'DELETE', currentCache(2)]);
	assert.ok(run.calls[1].includes('--paginate'));
	assert.deepEqual(deleted(run), [currentCache(2), `${cacheApi}/51`]);
	assert.match(run.stdout, /Couldn't check the run that saved cache 53/);
});

test('uses the broker output on retry and reports deletion errors after sweeping', t => {
	const run = runCleanup(t, {
		reportedKey: 'trunk-private-dependencies-70-1',
		responses: {
			[`delete:${currentCache(1)}`]: {stderr: 'gh: Forbidden (HTTP 403)'},
			list: {stdout: cacheList([51, 'trunk-private-dependencies-60-1'])},
			'repos/woocommerce/example/actions/runs/60': {stdout: 'completed'},
			[`delete:${cacheApi}/51`]: {},
		},
	});
	assert.equal(run.status, 1, run.stdout + run.stderr);
	assert.deepEqual(deleted(run), [currentCache(1), `${cacheApi}/51`]);
	assert.match(run.stdout, /::error::Couldn't delete private dependencies cache trunk-private-dependencies-70-1/);
});

test('keeps caches that a pull request run can still restore', t => {
	const run = runCleanup(t, {
		prefix: 'private-dependencies',
		keepHours: '6',
		reportedKey: 'private-dependencies-70-2',
		responses: {
			[`delete:${cacheApi}?key=private-dependencies-70-2`]: {},
			list: {stdout: cacheList(
				[51, 'private-dependencies-60-1', 7],
				[52, 'private-dependencies-61-1', 5],
				[53, 'private-dependencies-62-1', 7],
				[54, 'private-dependencies-70-1'],
			)},
			'repos/woocommerce/example/actions/runs/60': {stdout: 'completed'},
			'repos/woocommerce/example/actions/runs/61': {stdout: 'completed'},
			'repos/woocommerce/example/actions/runs/62': {stdout: 'in_progress'},
			[`delete:${cacheApi}/51`]: {},
			[`delete:${cacheApi}/54`]: {},
		},
	});
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.deepEqual(deleted(run), [
		`${cacheApi}?key=private-dependencies-70-2`, `${cacheApi}/51`, `${cacheApi}/54`,
	]);
});

test('removes caches from deleted runs only after the retention period', t => {
	const missing = {stderr: 'gh: Not Found (HTTP 404)'};
	const run = runCleanup(t, {
		prefix: 'private-dependencies',
		keepHours: '6',
		responses: {
			[`delete:${cacheApi}?key=private-dependencies-70-2`]: {},
			list: {stdout: cacheList(
				[51, 'private-dependencies-60-1', 7],
				[52, 'private-dependencies-61-1', 5],
			)},
			'repos/woocommerce/example/actions/runs/60': missing,
			'repos/woocommerce/example/actions/runs/61': missing,
			[`delete:${cacheApi}/51`]: {},
		},
	});
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.deepEqual(deleted(run), [`${cacheApi}?key=private-dependencies-70-2`, `${cacheApi}/51`]);
	assert.doesNotMatch(run.stdout, /::warning::/);
});

test("fails only when one of this run's caches is left", t => {
	const cleanupWithFailure = key => runCleanup(t, {responses: {
		[`delete:${currentCache(2)}`]: {},
		list: {stdout: cacheList([51, key])},
		'repos/woocommerce/example/actions/runs/60': {stdout: 'completed'},
		[`delete:${cacheApi}/51`]: {stderr: 'gh: HTTP 503'},
	}});
	const otherRun = cleanupWithFailure('trunk-private-dependencies-60-1');
	assert.equal(otherRun.status, 0, otherRun.stdout + otherRun.stderr);
	assert.match(otherRun.stdout, /::warning::Couldn't delete private dependencies cache trunk-private-dependencies-60-1/);
	const earlierAttempt = cleanupWithFailure('trunk-private-dependencies-70-1');
	assert.equal(earlierAttempt.status, 1, earlierAttempt.stdout + earlierAttempt.stderr);
	assert.match(earlierAttempt.stdout, /::error::Couldn't delete private dependencies cache trunk-private-dependencies-70-1/);
});

test('every workflow that calls the broker deletes its cache with the shared action', () => {
	const workflows = join(root, '.github/workflows');
	const callers = readdirSync(workflows)
		.map(file => [file, readFileSync(join(workflows, file), 'utf8')])
		.filter(([, yaml]) => yaml.includes('/private-dependencies.yml@'));
	assert.ok(callers.length);
	for (const [file, yaml] of callers) {
		const cleanupJob = yaml.match(/^ +deps-cleanup:\n[\s\S]*?uses: \$\/actions\/clean-private-dependencies\n[\s\S]*?(?=\n\n)/m)?.[0];
		assert.ok(cleanupJob, `${file} must delete the cache`);
		assert.match(cleanupJob, /if: [\s\S]*always\(\)/, file);
		if (file !== 'plugin-pr-ci-private-deps.yml') {
			assert.match(cleanupJob, /always\(\) && needs\.deps\.result != 'skipped' \}\}/, file);
		}
		if (file === 'plugin-trunk-ci-private-deps.yml') {
			assert.match(cleanupJob, /^\s+keep-hours: 0$/m, file);
		}
		// The broker and the cleanup must use the same prefix.
		const prefix = text => text.match(/cache-key-prefix: (\S+)/)?.[1];
		assert.equal(prefix(cleanupJob), prefix(yaml.replace(cleanupJob, '')), file);
	}
});
