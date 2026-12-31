const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');

const {PATH} = process.env;
const source = file => readFileSync(join(__dirname, '../.github/workflows', file), 'utf8');
const release = source('plugin-release-central.yml');
const start = source('plugin-release-start-central.yml');
const commit = 'a'.repeat(40);
const sha256 = 'b'.repeat(64);
const tools = join(__dirname, '../actions/plugin-release-tools');

const job = name => release.match(new RegExp(`^    ${name}:\\n(?:(?: {5,}.*)?\\n)+`, 'm'))[0];
const script = (workflow, step) => {
	const block = workflow.split(/^ {12}- /m).find(text => text.startsWith(`name: ${step}\n`));
	const [, lines, line] = block.match(/^ {14}run: (?:\|\n((?:(?: {16}.*)?\n)+)|(.+))/m);
	return lines?.replace(/^ {16}/gm, '') ?? line;
};

// Runs a step's script with a `gh` that answers from `responses`, keyed by a part of its arguments.
function runStep(t, workflow, step, {env = {}, responses = {}, cwd} = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'release-central-test-'));
	t.after(() => rmSync(dir, {recursive: true, force: true}));
	writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
const match = ${JSON.stringify(Object.entries(responses))}.find(([part]) => args.includes(part));
if (!match) { console.error('Unexpected gh command:', args); process.exit(2); }
if (match[1] === 'fail') process.exit(1);
console.log(JSON.stringify(match[1]));
`, {mode: 0o755});
	const output = join(dir, 'output');
	writeFileSync(output, '');
	const run = spawnSync('bash', ['-e', '-c', script(workflow, step)], {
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
			RELEASE_TOOLS: tools,
			RUNNER_TEMP: dir,
			...env,
		},
	});
	const outputs = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)));
	return {...run, outputs};
}

const logins = {1: 'writer', 2: 'admin', 3: 'reader', 4: 'outsider', 5: 'example[bot]'};
let reviewId = 0;
const review = (id, state, sha = commit) => ({id: ++reviewId, user: {id, login: logins[id], type: id === 5 ? 'Bot' : 'User'}, state, commit_id: sha});
const access = (id, permission) => ({permission, user: {id}});
const pullRequest = {number: 7, draft: false, head: {sha: commit, ref: 'release/1.2.3', repo: {full_name: 'woocommerce/example'}}};
const prResponses = ({reviews = [review(1, 'APPROVED')], view = {}, checks = [], pulls = [pullRequest], permissions = {}} = {}) => ({
	...Object.fromEntries(Object.entries({writer: access(1, 'write'), admin: access(2, 'admin'), reader: access(3, 'read'), outsider: access(4, 'none'), ...permissions})
		.map(([login, response]) => [`collaborators/${login}/permission`, response])),
	'pulls/7/reviews': reviews,
	'api --method GET repos/woocommerce/example/pulls': pulls,
	'pr checks 7': checks,
	'pr view 7': {state: 'OPEN', isDraft: false, baseRefName: 'trunk', headRefOid: commit, mergeStateStatus: 'CLEAN', reviewDecision: '', ...view},
});
const resolve = (t, {env = {}, ...pr} = {}) => runStep(t, release, 'Resolve release PR and commit', {
	env: {RELEASE_BRANCH: 'release/1.2.3', ...env},
	responses: prResponses(pr),
});

test('pins the head commit of the approved release PR', t => {
	const run = resolve(t, {reviews: [review(1, 'CHANGES_REQUESTED'), review(1, 'APPROVED'), review(1, 'COMMENTED')]});
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.deepEqual(run.outputs, {commit, 'pull-request': '7', version: '1.2.3'});
});

for (const [label, options] of [
	['trunk\'s rules require an approval', {view: {reviewDecision: 'APPROVED'}}],
	['an admin approves', {reviews: [review(2, 'APPROVED')]}],
	['a writer approves and someone without write access requests changes', {reviews: [review(3, 'CHANGES_REQUESTED'), review(4, 'CHANGES_REQUESTED'), review(1, 'APPROVED')]}],
	['a since deleted account requested changes', {reviews: [{...review(2, 'CHANGES_REQUESTED'), user: null}, review(1, 'APPROVED')]}],
	['a writer\'s change request was dismissed', {reviews: [review(2, 'DISMISSED'), review(1, 'APPROVED')]}],
]) {
	test(`pins the release when ${label}`, t => {
		const run = resolve(t, options);
		assert.equal(run.status, 0, run.stdout + run.stderr);
	});
}

for (const [label, options, message] of [
	['an approval of an older commit', {reviews: [review(1, 'APPROVED', 'c'.repeat(40))]}, /needs an approval at/],
	['an approval followed by a change request', {reviews: [review(1, 'APPROVED'), review(1, 'CHANGES_REQUESTED')]}, /writer requested changes/],
	['another writer\'s change request', {reviews: [review(1, 'APPROVED'), review(2, 'CHANGES_REQUESTED', 'c'.repeat(40))]}, /admin requested changes/],
	['a bot\'s change request', {reviews: [review(1, 'APPROVED'), review(5, 'CHANGES_REQUESTED')]}, /example\[bot\] requested changes/],
	['approvals without write access', {reviews: [review(3, 'APPROVED'), review(4, 'APPROVED'), review(5, 'APPROVED')]}, /needs an approval at/],
	['an approval whose login now belongs to another account', {permissions: {writer: access(9, 'write')}}, /Could not read writer's access/],
	['a change request whose login now belongs to another account', {reviews: [review(2, 'CHANGES_REQUESTED'), review(1, 'APPROVED')], permissions: {admin: access(9, 'read')}}, /Could not read admin's access/],
	['a reviewer whose access can\'t be read', {permissions: {writer: 'fail'}}, /Could not read writer's access/],
	['reviews that can\'t be read', {reviews: 'fail'}, /Could not read the reviews/],
	['no review', {reviews: []}, /needs an approval at/],
	['a dismissed approval', {reviews: [review(1, 'DISMISSED')]}, /needs an approval at/],
	['a PR that still needs a review', {view: {reviewDecision: 'REVIEW_REQUIRED'}}, /meet the trunk merge requirements/],
	['a PR that trunk\'s rules block', {view: {mergeStateStatus: 'BLOCKED'}}, /meet the trunk merge requirements/],
	['a rerun', {env: {GITHUB_RUN_ATTEMPT: '2'}}, /refuses a build that was rerun/],
	['another ref', {env: {GITHUB_REF: 'refs/tags/trunk'}}, /Run this workflow from trunk/],
]) {
	test(`does not pin a release for ${label}`, t => {
		const run = resolve(t, options);
		assert.equal(run.status, 1, run.stdout + run.stderr);
		assert.match(run.stdout, message);
	});
}

for (const [label, options] of [
	['a failed required check', {checks: 'fail'}],
	['a draft and a fork PR', {pulls: [{...pullRequest, draft: true}, {...pullRequest, head: {...pullRequest.head, repo: {full_name: 'fork/example'}}}]}],
	['two release PRs', {pulls: [pullRequest, pullRequest]}],
]) {
	test(`does not pin a release for ${label}`, t => {
		const run = resolve(t, options);
		assert.notEqual(run.status, 0);
		assert.equal(run.outputs.commit, undefined);
	});
}

test('the release job checks the PR again before it releases', t => {
	const check = pr => runStep(t, release, 'Check the release PR again', {env: {RELEASE_PR: '7', GH_RELEASE_COMMIT: commit}, responses: prResponses(pr)}).status;
	assert.equal(check(), 0);
	assert.equal(check({view: {mergeStateStatus: 'UNSTABLE'}}), 0);
	for (const view of [{headRefOid: 'c'.repeat(40)}, {baseRefName: 'develop'}, {isDraft: true}, {state: 'CLOSED'}]) {
		assert.equal(check({view}), 1, JSON.stringify(view));
	}
	assert.equal(check({reviews: [review(1, 'APPROVED'), review(1, 'DISMISSED')]}), 1);
	assert.match(job('release'), /name: Check the release PR again\n[\s\S]+name: Release\n/);
});

test('an existing release is completed only when a workflow created it and its ZIP', t => {
	const bot = {login: 'github-actions[bot]'};
	const person = {login: 'someone'};
	const existing = (author, uploader, tag_name = '1.2.3') => [{tag_name, author, assets: uploader ? [{name: 'example.zip', uploader}] : []}];
	const check = releases => runStep(t, release, 'Check who created an existing release', {
		env: {RELEASE_VERSION: '1.2.3', RELEASE_ARCHIVE: 'example.zip'},
		responses: {'repos/woocommerce/example/releases': releases},
	}).status;
	for (const releases of [[], existing(bot), existing(bot, bot), existing(person, person, '1.2.2')]) {
		assert.equal(check(releases), 0, JSON.stringify(releases));
	}
	for (const releases of [existing(person), existing(bot, person), 'fail']) {
		assert.equal(check(releases), 1, JSON.stringify(releases));
	}
	assert.match(job('release'), /name: Check who created an existing release\n[\s\S]+name: Release\n/);
});

// The step uses GNU mv.
test('releases only the verified build of the pinned commit', {skip: process.platform !== 'linux'}, t => {
	const verify = ({env = {}, link = false} = {}) => {
		const dir = mkdtempSync(join(tmpdir(), 'release-central-zip-'));
		t.after(() => rmSync(dir, {recursive: true, force: true}));
		mkdirSync(join(dir, 'release-candidate'));
		writeFileSync(join(dir, 'package.json'), '{"version": "1.2.3"}');
		const zip = join(dir, 'release-candidate/example.zip');
		writeFileSync(link ? join(dir, 'target') : zip, 'zip');
		if (link) {
			symlinkSync(join(dir, 'target'), zip);
		}
		const digest = createHash('sha256').update('zip').digest('hex');
		return runStep(t, release, 'Verify release artifact', {cwd: dir, env: {
			RUNNER_TEMP: dir, GH_RELEASE_COMMIT: commit, CANDIDATE_SHA: commit, CANDIDATE_SHA256: digest,
			RELEASE_ARCHIVE: 'example.zip', RELEASE_VERSION: '1.2.3', ...env,
		}}).status;
	};
	assert.equal(verify(), 0);
	for (const options of [{env: {CANDIDATE_SHA: 'c'.repeat(40)}}, {env: {CANDIDATE_SHA256: sha256}}, {env: {RELEASE_VERSION: '1.2.4'}}, {link: true}]) {
		assert.notEqual(verify(options), 0, JSON.stringify(options));
	}
});

test('the release job refuses reruns and malformed build outputs', t => {
	const valid = {CANDIDATE_ID: '5', CANDIDATE_SHA: commit, CANDIDATE_SHA256: sha256, RELEASE_ARCHIVE: 'example.zip'};
	const check = env => runStep(t, release, 'Check the release candidate identity', {env: {...valid, ...env}}).status;
	assert.equal(check({}), 0);
	for (const env of [{GITHUB_RUN_ATTEMPT: '2'}, {CANDIDATE_ID: '5,6'}, {CANDIDATE_SHA256: `${sha256}\n${sha256}`}, {RELEASE_ARCHIVE: '../example.zip'}]) {
		assert.equal(check(env), 1, JSON.stringify(env));
	}
});

// Evaluates a job's `if` for the given job results. Jobs default to success.
function runs(name, {results = {}, cancelled = false, privatePlugins = 'true', e2e = true, pluginCheck = true} = {}) {
	const block = job(name);
	const expression = block.match(/^ {8}if: (?:>-\n\s+)?\$\{\{([\s\S]+?)\}\}/m)[1]
		.replace(/needs\.([\w-]+)/g, 'needs["$1"]')
		.replace(/outputs\.([\w-]+)/g, 'outputs["$1"]');
	const names = block.match(/^ {8}needs: \[(.+)\]$/m)[1].split(',').map(text => text.trim());
	const needs = Object.fromEntries(names.map(need => [need, {result: results[need] ?? 'success', outputs: {}}]));
	needs['check-versions'] ??= {result: 'success'};
	needs['check-versions'].outputs = {config: JSON.stringify({capabilities: {e2e, pluginCheck}}), 'private-e2e-plugins': privatePlugins};
	const failed = Object.values(results).includes('failure');
	// Without a status function, Actions also needs every job further up to have succeeded.
	if (!/\b(?:always|cancelled|failure|success)\(\)/.test(expression) && Object.values(results).some(result => result !== 'success')) {
		return false;
	}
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

test('Plugin Check runs for a plugin without JavaScript lint, and a release needs it', () => {
	assert.equal(runs('build_project', {results: {'js-lint': 'skipped'}}), true);
	assert.equal(runs('check-release-archive', {results: {'js-lint': 'skipped'}}), true);
	assert.equal(runs('check-release-archive', {pluginCheck: false}), false);
	assert.equal(runs('release', {results: {'check-release-archive': 'skipped'}}), false);
	assert.equal(runs('release', {results: {'check-release-archive': 'skipped'}, pluginCheck: false}), true);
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

test('Start Release rejects a bad ref or version without repeating it in the log', t => {
	const validate = env => runStep(t, start, 'Validate inputs', {env: {VERSION: '1.2.3', WP_VERSION: '', WC_VERSION: '', ...env}});
	assert.equal(validate({WP_VERSION: '7.1'}).status, 0);
	for (const env of [{GITHUB_REF: 'refs/heads/other'}, {VERSION: '1.2.3\n::warning::x'}, {WP_VERSION: '7.1\n::warning::x'}, {WC_VERSION: '11.4\n::warning::x'}]) {
		const run = validate(env);
		assert.equal(run.status, 1, JSON.stringify(env));
		assert.doesNotMatch(run.stdout, /::warning::/);
	}
});

function preparePatch(t, {changelog = '= 1.2.3 - 2026-12-30 =\n* Fix - One.\n\n= 1.2.2 - 2026-11-01 =\n* Fix - Old.\n', trunkChangelog = '= 1.2.2 - 2026-11-01 =\n* Fix - Old.\n', attributes = '', env = {}} = {}) {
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
	writeFileSync(join(cwd, 'changelog.txt'), trunkChangelog);
	writeFileSync(join(cwd, '.gitattributes'), attributes);
	git('add', '.');
	git('commit', '--quiet', '-m', 'Trunk');
	const base = git('rev-parse', 'HEAD');
	rmSync(join(cwd, 'changelog/fix-one'));
	writeFileSync(join(cwd, 'changelog.txt'), changelog);
	const committed = runStep(t, start, 'Commit the release changes', {cwd, env: {VERSION: '1.2.3'}});
	assert.equal(committed.status, 0, committed.stderr);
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

test('the release patch is text and keeps a missing final newline, as central requires', t => {
	const {outputs, git} = preparePatch(t, {trunkChangelog: '= 1.2.2 - 2026-11-01 =\n* Fix - Old.', attributes: '* -diff\n'});
	const patch = readFileSync(join(outputs.dir, 'release.patch'), 'utf8');
	assert.match(patch, /^\+\* Fix - One\.$/m);
	assert.doesNotMatch(patch, /^(GIT binary patch|Binary files )/m);
	assert.match(git('diff', '--text', 'HEAD~1', 'HEAD', '--', 'changelog.txt'), /^ \* Fix - Old\.\n\\ No newline at end of file$/m);
});

test('no release patch without a changelog section or on another base', t => {
	const noSection = preparePatch(t, {changelog: '= 1.2.2 - 2026-11-01 =\n* Fix - Older.\n'});
	assert.equal(noSection.status, 1);
	assert.match(noSection.stdout, /::error::changelog.txt has no entries/);
	const otherBase = preparePatch(t, {env: {GITHUB_SHA: commit}});
	assert.equal(otherBase.status, 1);
	assert.match(otherBase.stdout, /::error::The release commit must sit on the dispatched commit/);
});
