const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');

const {PATH} = process.env;
const source = file => readFileSync(join(__dirname, '../.github/workflows', file), 'utf8');
const release = source('plugin-release-central.yml');
const start = source('plugin-release-start-central.yml');
const commit = 'a'.repeat(40);
const sha256 = 'b'.repeat(64);

const job = name => release.match(new RegExp(`^    ${name}:\\n(?:(?: {5,}.*)?\\n)+`, 'm'))[0];
const script = (workflow, step) => {
	const block = workflow.split(/^ {12}- /m).find(text => text.startsWith(`name: ${step}\n`));
	return block.match(/^ {14}run: \|\n((?:(?: {16}.*)?\n)+)/m)[1].replace(/^ {16}/gm, '');
};

// Runs a step's script with a `gh` that answers from `responses`, keyed by a part of its arguments.
function runStep(t, workflow, step, {env = {}, responses = {}, cwd} = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'release-central-test-'));
	t.after(() => rmSync(dir, {recursive: true, force: true}));
	writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
const match = ${JSON.stringify(Object.entries(responses))}.find(([part]) => args.includes(part));
if (!match) { console.error('Unexpected gh command:', args); process.exit(2); }
console.log(JSON.stringify(match[1]));
`, {mode: 0o755});
	const output = join(dir, 'output');
	writeFileSync(output, '');
	const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script(workflow, step)], {
		cwd: cwd ?? dir,
		encoding: 'utf8',
		env: {
			PATH: `${dir}:${PATH}`,
			GITHUB_OUTPUT: output,
			GITHUB_STEP_SUMMARY: join(dir, 'summary'),
			GITHUB_REF: 'refs/heads/trunk',
			GITHUB_REPOSITORY: 'woocommerce/example',
			GITHUB_REPOSITORY_OWNER: 'woocommerce',
			GITHUB_RUN_ATTEMPT: '1',
			RUNNER_TEMP: dir,
			...env,
		},
	});
	const outputs = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)));
	return {...run, outputs};
}

const review = (id, state, sha = commit, day = 1) => ({user: {id}, state, commit_id: sha, submitted_at: `2026-12-0${day}T00:00:00Z`});
const resolve = (t, {reviews = [review(1, 'APPROVED')], decision = 'APPROVED', env = {}} = {}) => runStep(t, release, 'Resolve release PR and commit', {
	env: {RELEASE_BRANCH: 'release/1.2.3', ...env},
	responses: {
		'pulls/7/reviews': reviews,
		'api --method GET repos/woocommerce/example/pulls': [
			{number: 7, draft: false, head: {sha: commit, ref: 'release/1.2.3', repo: {full_name: 'woocommerce/example'}}},
		],
		'pr checks 7': [],
		'pr view 7': {headRefOid: commit, mergeStateStatus: 'CLEAN', reviewDecision: decision},
	},
});

test('pins the head commit of the approved release PR', t => {
	const run = resolve(t, {reviews: [review(1, 'CHANGES_REQUESTED'), review(1, 'APPROVED', commit, 2), review(1, 'COMMENTED', commit, 3)]});
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.deepEqual(run.outputs, {commit, 'pull-request': '7', version: '1.2.3'});
});

for (const [label, options, message] of [
	['an approval of an older commit', {reviews: [review(1, 'APPROVED', 'c'.repeat(40))]}, /No reviewer's latest review approves/],
	['an approval followed by a change request', {reviews: [review(1, 'APPROVED'), review(1, 'CHANGES_REQUESTED', commit, 2)]}, /No reviewer's latest review approves/],
	['a dismissed approval', {reviews: [review(1, 'DISMISSED')]}, /No reviewer's latest review approves/],
	['a PR that still needs a review', {decision: 'REVIEW_REQUIRED'}, /must match, be approved/],
	['a rerun', {env: {GITHUB_RUN_ATTEMPT: '2'}}, /refuses a build that was rerun/],
	['another ref', {env: {GITHUB_REF: 'refs/tags/trunk'}}, /Run this workflow from trunk/],
]) {
	test(`does not pin a release for ${label}`, t => {
		const run = resolve(t, options);
		assert.equal(run.status, 1, run.stdout + run.stderr);
		assert.match(run.stdout, message);
	});
}

test('the release job refuses reruns and malformed build outputs', t => {
	const valid = {CANDIDATE_ID: '5', CANDIDATE_SHA: commit, CANDIDATE_SHA256: sha256, RELEASE_ARCHIVE: 'example.zip'};
	const check = env => runStep(t, release, 'Check the release candidate identity', {env: {...valid, ...env}}).status;
	assert.equal(check({}), 0);
	for (const env of [{GITHUB_RUN_ATTEMPT: '2'}, {CANDIDATE_ID: '5,6'}, {CANDIDATE_SHA256: `${sha256}\n${sha256}`}, {RELEASE_ARCHIVE: '../example.zip'}]) {
		assert.equal(check(env), 1, JSON.stringify(env));
	}
});

// Evaluates a job's `if` for the given job results. Jobs default to success.
function runs(name, {results = {}, cancelled = false, privatePlugins = 'true', e2e = true} = {}) {
	const block = job(name);
	const expression = block.match(/^ {8}if: (?:>-\n\s+)?\$\{\{([\s\S]+?)\}\}/m)[1]
		.replace(/needs\.([\w-]+)/g, 'needs["$1"]')
		.replace(/outputs\.([\w-]+)/g, 'outputs["$1"]');
	const names = block.match(/^ {8}needs: \[(.+)\]$/m)[1].split(',').map(text => text.trim());
	const needs = Object.fromEntries(names.map(need => [need, {result: results[need] ?? 'success', outputs: {}}]));
	needs['check-versions'] ??= {result: 'success'};
	needs['check-versions'].outputs = {config: JSON.stringify({capabilities: {e2e}}), 'private-e2e-plugins': privatePlugins};
	const failed = Object.values(results).includes('failure');
	return new Function('needs', 'fromJSON', 'failure', 'cancelled', 'always', `return Boolean(${expression})`)(
		needs, JSON.parse, () => failed, () => cancelled, () => true);
}

test('private plugins are downloaded only for a built candidate that needs them', () => {
	assert.equal(runs('deps'), true);
	assert.equal(runs('deps', {privatePlugins: 'false'}), false);
	assert.equal(runs('deps', {results: {build_project: 'failure'}}), false);
	assert.equal(runs('deps', {results: {build_project: 'skipped'}}), false);
});

test('E2E runs without private plugins only when the candidate needs none', () => {
	assert.equal(runs('e2e-tests'), true);
	assert.equal(runs('e2e-tests', {results: {deps: 'skipped'}}), false);
	assert.equal(runs('e2e-tests', {results: {deps: 'skipped'}, privatePlugins: 'false'}), true);
	assert.equal(runs('e2e-tests', {results: {deps: 'failure'}}), false);
});

test('a release needs passing E2E when the plugin has it', () => {
	assert.equal(runs('release'), true);
	assert.equal(runs('release', {results: {'e2e-tests': 'skipped'}}), false);
	assert.equal(runs('release', {results: {'e2e-tests': 'skipped'}, e2e: false}), true);
	assert.equal(runs('release', {results: {'check-release-archive': 'failure'}}), false);
	assert.equal(runs('release', {cancelled: true}), false);
});

test('the cache is deleted whenever the download started, without failing the run', () => {
	assert.equal(runs('deps-cleanup', {results: {'e2e-tests': 'failure'}}), true);
	assert.equal(runs('deps-cleanup', {results: {deps: 'failure', 'e2e-tests': 'skipped'}}), true);
	assert.equal(runs('deps-cleanup', {results: {deps: 'cancelled', 'e2e-tests': 'skipped'}, cancelled: true}), true);
	assert.equal(runs('deps-cleanup', {results: {deps: 'skipped'}}), false);
	assert.match(job('deps-cleanup'), /^ {8}continue-on-error: true$/m);
});

// The names central looks for: docs/contracts.md in Automattic/release-central.
test('names the artifacts and the release job as central expects', () => {
	const fill = text => text
		.replace('${{ needs.check-versions.outputs.commit }}', commit)
		.replace('${{ needs.build_project.outputs.sha256 }}', sha256)
		.replace('${{ github.run_attempt }}', '1');
	assert.equal(fill(job('build_project').match(/artifact-name: (.+)/)[1]), `release-candidate-${commit}-1`);
	assert.equal(fill(job('release').match(/^ {8}name: (.+)/m)[1]), `Release (${commit} ${sha256})`);
	assert.equal(fill(start.match(/^ {16}name: (.+)/m)[1]), 'release-patch-1');
});

function preparePatch(t, {changelog = '= 1.2.3 - 2026-12-30 =\n* Fix - One.\n\n= 1.2.2 - 2026-11-01 =\n* Fix - Old.\n', env = {}} = {}) {
	const cwd = mkdtempSync(join(tmpdir(), 'release-central-repo-'));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const git = (...args) => {
		const run = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {cwd, encoding: 'utf8'});
		assert.equal(run.status, 0, run.stderr);
		return run.stdout.trim();
	};
	git('init', '--quiet', '--initial-branch=trunk');
	mkdirSync(join(cwd, 'changelog'));
	writeFileSync(join(cwd, 'changelog/fix-one'), 'Significance: patch\nType: fix\n\nOne.\n');
	writeFileSync(join(cwd, 'changelog.txt'), '= 1.2.2 - 2026-11-01 =\n* Fix - Old.\n');
	git('add', '.');
	git('commit', '--quiet', '-m', 'Trunk');
	const base = git('rev-parse', 'HEAD');
	rmSync(join(cwd, 'changelog/fix-one'));
	writeFileSync(join(cwd, 'changelog.txt'), changelog);
	git('add', '-u');
	git('commit', '--quiet', '-m', 'Release');
	const run = runStep(t, start, 'Prepare the release patch', {cwd, env: {GITHUB_SHA: base, VERSION: '1.2.3', WP_VERSION: '', WC_VERSION: '11.4', ...env}});
	return {...run, base, git};
}

test('the release patch turns the dispatched commit into the release commit', t => {
	const {status, stdout, stderr, outputs, base, git} = preparePatch(t);
	assert.equal(status, 0, stdout + stderr);
	assert.deepEqual(readdirSync(outputs.dir).sort(), ['release.json', 'release.patch']);
	const {version, base_sha, changelog} = JSON.parse(readFileSync(join(outputs.dir, 'release.json'), 'utf8'));
	assert.deepEqual({version, base_sha, changelog}, {version: '1.2.3', base_sha: base, changelog: '* Fix - One.'});
	const tree = git('rev-parse', 'HEAD^{tree}');
	git('checkout', '--quiet', base);
	git('apply', '--index', join(outputs.dir, 'release.patch'));
	assert.equal(git('write-tree'), tree);
});

test('no release patch without a changelog section or on another base', t => {
	const noSection = preparePatch(t, {changelog: '= 1.2.2 - 2026-11-01 =\n* Fix - Older.\n'});
	assert.equal(noSection.status, 1);
	assert.match(noSection.stdout, /::error::changelog.txt has no entries/);
	const otherBase = preparePatch(t, {env: {GITHUB_SHA: commit}});
	assert.equal(otherBase.status, 1);
	assert.match(otherBase.stdout, /::error::The release commit must sit on the dispatched commit/);
});
