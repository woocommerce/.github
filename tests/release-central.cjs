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
const review = (id, state, sha = commit, submitted_at = '2026-12-30T10:00:00Z') => ({id: ++reviewId, user: {id, login: logins[id], type: id === 5 ? 'Bot' : 'User'}, state, commit_id: sha, submitted_at});
const access = (id, permission) => ({permission, user: {id}});
const reviewResponses = ({reviews, permissions = {}}) => ({
	...Object.fromEntries(Object.entries({writer: access(1, 'write'), admin: access(2, 'admin'), reader: access(3, 'read'), outsider: access(4, 'none'), ...permissions})
		.map(([login, response]) => [`collaborators/${login}/permission`, response])),
	'pulls/7/reviews': reviews,
});
const approvedHead = 'd'.repeat(40);
const preparedOn = 'e'.repeat(40);
const later = 'f'.repeat(40);
const preparation = {
	number: 7, merged_at: '2026-12-30T12:00:00Z', merge_commit_sha: commit, user: {type: 'Bot'}, base: {ref: 'release/1.2'},
	head: {sha: approvedHead, ref: 'prepare/1.2.3-eeeeeeeeeeee', repo: {full_name: 'woocommerce/example'}},
};
// A check's run or a commit status. App 1 is the one that trunk's rules name.
const run = (id, conclusion, {name = 'Required checks', app = 1, status = 'completed'} = {}) => ({id, name, status, conclusion, app: {id: app}});
const requires = (context = 'Required checks', integration_id = 1) => ({type: 'required_status_checks', parameters: {required_status_checks: [{context, integration_id}]}});
const releaseResponses = ({
	tip = commit, tag, pulls = [preparation], reviews = [review(1, 'APPROVED', approvedHead)], landed = {}, approved = {}, permissions,
	rules = [{type: 'deletion'}, requires()], runs = [run(1, 'success')], statuses = [],
} = {}) => {
	const ref = (name, sha, type = 'commit') => ({ref: name, object: {type, sha}});
	const contents = {tree: {sha: 'tree'}, parents: [{sha: preparedOn}]};
	return {
		...reviewResponses({reviews, permissions}),
		// GitHub matches refs by prefix.
		'matching-refs/tags/1.2.3': tag === 'fail' ? tag : [ref('refs/tags/1.2.30', later), ...(tag ? [ref('refs/tags/1.2.3', tag)] : [])],
		'matching-refs/heads/release/1.2': tip === 'fail' ? tip : [ref('refs/heads/release/1.20', later), ...(tip ? [ref('refs/heads/release/1.2', tip)] : [])],
		'pulls?state=closed&base=release/1.2&': pulls,
		[`git/commits/${commit}`]: {...contents, ...landed},
		[`git/commits/${approvedHead}`]: {...contents, ...approved},
		'rules/branches/trunk': rules,
		[`commits/${approvedHead}/check-runs?filter=all`]: runs === 'fail' ? runs : {check_runs: runs},
		[`commits/${approvedHead}/statuses`]: statuses,
	};
};
const resolve = (t, {env = {}, ...options}) => runStep(t, release, 'Resolve release PR and commit', {env: {RELEASE_VERSION: '1.2.3', ...env}, responses: releaseResponses(options)});

for (const [label, options] of [
	['its preparation PR landed as approved', {}],
	['an admin approved', {reviews: [review(2, 'APPROVED', approvedHead)]}],
	['someone without write access requests changes', {reviews: [review(3, 'CHANGES_REQUESTED', approvedHead), review(4, 'CHANGES_REQUESTED', approvedHead), review(1, 'APPROVED', approvedHead)]}],
	['a since deleted account requested changes', {reviews: [{...review(2, 'CHANGES_REQUESTED', approvedHead), user: null}, review(1, 'APPROVED', approvedHead)]}],
	['a change request was dismissed', {reviews: [review(2, 'DISMISSED', approvedHead), review(1, 'APPROVED', approvedHead)]}],
	['the approver had requested changes and comments later', {reviews: ['CHANGES_REQUESTED', 'APPROVED', 'COMMENTED'].map(state => review(1, state, approvedHead))}],
	['a required check passed when it ran again', {runs: [run(2, 'success'), run(1, 'failure')]}],
	['a required check was skipped', {runs: [run(1, 'skipped')]}],
	['a required check was neutral', {runs: [run(1, 'neutral')]}],
	['a required check is a commit status', {rules: [requires('ci', null)], runs: [], statuses: [{id: 2, context: 'ci', state: 'success'}, {id: 1, context: 'ci', state: 'failure'}]}],
	['a check that trunk does not require failed', {runs: [run(1, 'success'), run(2, 'failure', {name: 'Other'})]}],
	['the approver approved again after the merge', {reviews: [review(1, 'APPROVED', approvedHead), review(1, 'APPROVED', approvedHead, '2026-12-30T13:00:00Z')]}],
	['the approver approved again in the second of the merge', {reviews: [review(1, 'APPROVED', approvedHead), review(1, 'APPROVED', approvedHead, '2026-12-30T12:00:00Z')]}],
	['an earlier build tagged it and the line moved on', {tag: commit, tip: later}],
	['the line is gone but the tag is there', {tag: commit, tip: ''}],
	['an earlier preparation of it was merged too', {pulls: [{...preparation, number: 6, merge_commit_sha: later, merged_at: '2026-12-29T12:00:00Z'}, preparation]}],
	['backports, other versions and closed PRs are in the list', {pulls: [
		preparation,
		{...preparation, number: 8, merged_at: null},
		{...preparation, number: 9, merged_at: '2026-12-31T12:00:00Z', head: {...preparation.head, ref: 'backport/fix'}},
		{...preparation, number: 10, merged_at: '2026-12-31T12:00:00Z', head: {...preparation.head, ref: 'prepare/1.2.30-eeeeeeeeeeee'}},
	]}],
]) {
	test(`pins the release when ${label}`, t => {
		const run = resolve(t, options);
		assert.equal(run.status, 0, run.stdout + run.stderr);
		assert.deepEqual(run.outputs, {commit, version: '1.2.3'});
	});
}

test('X.Y.0 is released from its branch like a patch', t => {
	const pull = {...preparation, head: {...preparation.head, ref: 'prepare/1.2.0-eeeeeeeeeeee'}};
	const responses = {'matching-refs/tags/1.2.0': [], ...releaseResponses({pulls: [pull]})};
	const run = runStep(t, release, 'Resolve release PR and commit', {env: {RELEASE_VERSION: '1.2.0'}, responses});
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.deepEqual(run.outputs, {commit, version: '1.2.0'});
});

for (const [label, options, message] of [
	['a rerun', {env: {GITHUB_RUN_ATTEMPT: '2'}}, /refuses a build that was rerun/],
	['another ref', {env: {GITHUB_REF: 'refs/tags/trunk'}}, /Run this workflow from trunk/],
	['a branch name', {env: {RELEASE_VERSION: 'release/1.2'}}, /with an X.Y.Z version/],
	['a backport merged after its preparation', {tip: later}, /isn't the merge of a 1\.2\.3 release PR/],
	['no preparation PR', {pulls: []}, /isn't the merge of a 1\.2\.3 release PR/],
	['a preparation PR that a person opened', {pulls: [{...preparation, user: {type: 'User'}}]}, /isn't the merge of a 1\.2\.3 release PR/],
	['a preparation PR from a fork', {pulls: [{...preparation, head: {...preparation.head, repo: {full_name: 'fork/example'}}}]}, /isn't the merge of a 1\.2\.3 release PR/],
	['a tag on another commit', {tag: later}, /isn't the merge of a 1\.2\.3 release PR.+already tagged, so it can't be prepared again/],
	['a branch name that is for another base', {pulls: [{...preparation, head: {...preparation.head, ref: 'prepare/1.2.3-ffffffffffff'}}]}, /isn't what was approved/],
	['a branch name that is not a preparation\'s', {pulls: [{...preparation, head: {...preparation.head, ref: 'prepare/1.2.3-fix-eeeeeeeeeeee'}}]}, /isn't the merge of a 1\.2\.3 release PR/],
	['a branch that is only named after its base', {pulls: [{...preparation, head: {...preparation.head, ref: 'eeeeeeeeeeee'}}]}, /isn't the merge of a 1\.2\.3 release PR/],
	['a merge that landed other content', {landed: {tree: {sha: 'other'}}}, /isn't what was approved/],
	['a merge onto a line that had moved', {landed: {parents: [{sha: later}, {sha: approvedHead}]}}, /isn't what was approved/],
	['an approved commit that is a merge', {approved: {parents: [{sha: preparedOn}, {sha: later}]}}, /isn't what was approved/],
	['a merge that nobody approved', {reviews: []}, /needs an approval at/],
	['an approval after the merge', {reviews: [review(1, 'APPROVED', approvedHead, '2026-12-30T13:00:00Z')]}, /needs an approval at .+ before it was merged/],
	['an approval of an older commit', {reviews: [review(1, 'APPROVED')]}, /needs an approval at/],
	['an approval that was withdrawn before the merge', {reviews: [['APPROVED', '10'], ['CHANGES_REQUESTED', '11'], ['APPROVED', '13']].map(([state, hour]) => review(1, state, approvedHead, `2026-12-30T${hour}:00:00Z`))}, /needs an approval at/],
	['an approval that was withdrawn in the second of the merge', {reviews: [['APPROVED', '10'], ['CHANGES_REQUESTED', '12'], ['APPROVED', '13']].map(([state, hour]) => review(1, state, approvedHead, `2026-12-30T${hour}:00:00Z`))}, /needs an approval at/],
	['an approval in the second of the merge', {reviews: [review(1, 'APPROVED', approvedHead, '2026-12-30T12:00:00Z')]}, /needs an approval at/],
	['an approval that was dismissed', {reviews: [review(1, 'APPROVED', approvedHead), review(1, 'DISMISSED', approvedHead)]}, /needs an approval at/],
	['another writer\'s change request', {reviews: [review(1, 'APPROVED', approvedHead), review(2, 'CHANGES_REQUESTED')]}, /admin requested changes/],
	['a bot\'s change request', {reviews: [review(1, 'APPROVED', approvedHead), review(5, 'CHANGES_REQUESTED', approvedHead)]}, /example\[bot\] requested changes/],
	['approvals without write access', {reviews: [3, 4, 5].map(id => review(id, 'APPROVED', approvedHead))}, /needs an approval at/],
	['an approval whose login now belongs to another account', {permissions: {writer: access(9, 'write')}}, /Could not read writer's access/],
	['a change request whose login now belongs to another account', {reviews: [review(2, 'CHANGES_REQUESTED', approvedHead), review(1, 'APPROVED', approvedHead)], permissions: {admin: access(9, 'read')}}, /Could not read admin's access/],
	['a reviewer whose access can\'t be read', {permissions: {writer: 'fail'}}, /Could not read writer's access/],
	['reviews that can\'t be read', {reviews: 'fail'}, /Could not read the reviews/],
	['a failed required check', {runs: [run(1, 'success'), run(2, 'failure')]}, /did not pass on pull request #7 at d{40}: Required checks\./],
	['a required check that is still running', {runs: [run(1, null, {status: 'in_progress'})]}, /did not pass .+: Required checks\./],
	['a required check that never ran', {runs: [run(1, 'success', {name: 'Other'})]}, /did not pass .+: Required checks\. .+ Press Prepare release for 1\.2\.3 again/],
	['a required check that another app reported', {runs: [run(1, 'success', {app: 2})]}, /did not pass .+: Required checks\./],
	['a required check that failed for one of two apps', {rules: [requires('ci', null)], runs: [run(1, 'success', {name: 'ci'}), run(2, 'failure', {name: 'ci', app: 2})]}, /did not pass .+: ci\./],
	['a required commit status that failed', {rules: [requires(), requires('ci', null)], statuses: [{id: 1, context: 'ci', state: 'failure'}]}, /did not pass .+: ci\./],
	['rules that require no check', {rules: [{type: 'deletion'}]}, /Could not tell which checks trunk requires/],
	['rules that can\'t be read', {rules: 'fail'}, /Could not read trunk's rules/],
	['check runs that can\'t be read', {runs: 'fail'}, /Could not read the checks/],
	['commit statuses that can\'t be read', {statuses: 'fail'}, /Could not read the commit statuses/],
	['changes requested after the merge', {reviews: [review(1, 'APPROVED', approvedHead), review(2, 'CHANGES_REQUESTED', approvedHead, '2026-12-30T13:00:00Z')]}, /admin requested changes/],
	['no line and no tag', {tip: ''}, /release\/1\.2 doesn't exist/],
	['a tag that can\'t be read', {tag: 'fail'}, /Could not read tag 1\.2\.3/],
	['a line that can\'t be read', {tip: 'fail'}, /Could not read release\/1\.2/],
	['pull requests that can\'t be listed', {pulls: 'fail'}, /Could not list/],
]) {
	test(`does not pin a release for ${label}`, t => {
		const run = resolve(t, options);
		assert.equal(run.status, 1, run.stdout + run.stderr);
		assert.match(run.stdout, message);
		assert.equal(run.outputs.commit, undefined);
	});
}

test('the release job checks the PR again before it releases', t => {
	const check = options => runStep(t, release, 'Check the release PR again', {env: {RELEASE_VERSION: '1.2.3', GH_RELEASE_COMMIT: commit}, responses: releaseResponses(options)});
	assert.equal(check().status, 0);
	const moved = check({tip: later});
	assert.equal(moved.status, 1);
	assert.match(moved.stdout, /not at a{40}/);
	assert.equal(check({reviews: []}).status, 1);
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

// A plugin repository with trunk at 1.1.4 and, as in a runner's full checkout, its line as a remote branch.
function plugin(t) {
	const cwd = mkdtempSync(join(tmpdir(), 'release-central-repo-'));
	t.after(() => rmSync(cwd, {recursive: true, force: true}));
	const git = (...args) => {
		const run = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {cwd, encoding: 'utf8'});
		assert.equal(run.status, 0, run.stderr);
		return run.stdout.trim();
	};
	const commitFiles = files => {
		for (const [name, content] of Object.entries(files)) {
			content === null ? rmSync(join(cwd, name)) : writeFileSync(join(cwd, name), content);
		}
		git('add', '--all');
		git('commit', '--quiet', '--allow-empty', '-m', 'Change');
		return git('rev-parse', 'HEAD');
	};
	git('init', '--quiet', '--initial-branch=trunk');
	mkdirSync(join(cwd, 'changelog'));
	const at = version => ({'package.json': JSON.stringify({version}), 'changelog.txt': `= ${version} - 2026-12-01 =\n* Fix - Old.\n`});
	const trunk = commitFiles({...at('1.1.4'), 'changelog/.gitkeep': ''});
	const line = sha => git('update-ref', 'refs/remotes/origin/release/1.2', sha);
	const find = (version, env = {}) => runStep(t, start, 'Find the commit to build on', {cwd, env: {GITHUB_SHA: trunk, VERSION: version, ...env}});
	return {cwd, git, commitFiles, at, trunk, line, find};
}

test('a line starts on trunk, and everything later is built on the line', t => {
	const {git, commitFiles, at, trunk, line, find} = plugin(t);
	const builds = (version, outputs, env) => {
		const run = find(version, env);
		assert.equal(run.status, 0, run.stdout + run.stderr);
		assert.deepEqual(run.outputs, outputs);
		assert.equal(git('rev-parse', 'HEAD'), outputs.sha);
	};
	git('tag', '1.1.4', trunk);
	git('update-ref', 'refs/remotes/origin/release/1.2/fix', commitFiles(at('1.2.0')));
	builds('1.2.0', {again: 'false', ref: 'refs/heads/trunk', restore: 'false', sha: trunk});
	// Its changelog can list the version already.
	const listed = commitFiles({...at('1.2.0'), 'package.json': '{"version": "1.2.0-dev"}'});
	builds('1.2.0', {again: 'true', ref: 'refs/heads/trunk', restore: 'false', sha: listed}, {GITHUB_SHA: listed});

	git('update-ref', '-d', 'refs/remotes/origin/release/1.2/fix');
	const ref = 'refs/heads/release/1.2';
	let tip;
	// It has the version that trunk had, until X.Y.0 is prepared.
	for (const version of ['1.2.0-dev', '1.9.0-dev', '1.1.4', '1.2.0']) {
		tip = commitFiles({...at('1.1.4'), 'package.json': JSON.stringify({version})});
		line(tip);
		builds('1.2.0', {again: 'false', ref, restore: 'false', sha: tip});
	}
	// A new plugin has no earlier release in its changelog.
	tip = commitFiles({...at('1.2.0'), 'changelog.txt': '*** Changelog ***\n'});
	line(tip);
	builds('1.2.0', {again: 'false', ref, restore: 'false', sha: tip});
	tip = commitFiles(at('1.2.0'));
	line(tip);
	builds('1.2.0', {again: 'true', ref, restore: 'false', sha: tip});
	for (const [released, next] of [['1.2.0', '1.2.1'], ['1.2.1', '1.2.2'], ['1.2.9', '1.2.10']]) {
		tip = commitFiles(at(released));
		git('tag', released, tip);
		const backport = commitFiles({'changelog/fix': released});
		line(backport);
		builds(next, {again: 'false', ref, restore: 'false', sha: backport});
		line(tip);
	}

	git('update-ref', '-d', 'refs/remotes/origin/release/1.2');
	git('tag', '1.2.10-beta', trunk);
	git('tag', '1.20.0', trunk);
	builds('1.2.10', {again: 'false', ref: 'refs/tags/1.2.9', restore: 'true', sha: tip});
});

test('a version is not built on a line that it does not follow', t => {
	const {git, commitFiles, at, trunk, line, find} = plugin(t);
	const refuses = (version, message, env) => {
		const run = find(version, env);
		assert.equal(run.status, 1, run.stdout + run.stderr);
		assert.match(run.stdout, message);
		assert.deepEqual(run.outputs, {'': undefined});
	};
	refuses('1.2.1', /A patch is never built on trunk/);
	line(commitFiles(at('1.2.1')));
	refuses('1.2.1', /no 1\.2 release to build 1\.2\.1 on/);

	const shipped = commitFiles(at('1.2.1'));
	git('tag', '1.2.1');
	for (const version of ['1.2.0', '1.2.1']) {
		refuses(version, /1\.2\.1 is already tagged/);
	}
	line(trunk);
	refuses('1.2.2', /doesn't contain the last release, 1\.2\.1/);
	line(commitFiles(at('1.2.2')));
	refuses('1.2.3', /is at version 1\.2\.2, .+ prepare 1\.2\.2 again/);
	line(commitFiles({'changelog.txt': at('1.2.1')['changelog.txt']}));
	refuses('1.2.2', /changelog\.txt doesn't start with 1\.2\.2/);

	// A tag whose files are another version's can't be trusted as the line's last release.
	git('update-ref', '-d', 'refs/remotes/origin/release/1.2');
	git('tag', '1.2.5', shipped);
	refuses('1.2.6', /refs\/tags\/1\.2\.5 is at version 1\.2\.1/);
	git('tag', '1.2.7', commitFiles(at('1.2.8')));
	refuses('1.2.8', /refs\/tags\/1\.2\.7 is at version 1\.2\.8/);
	git('tag', '1.2.9', commitFiles({'package.json': null}));
	refuses('1.2.10', /Could not read the version/);
});

test('only a version that was prepared before can go without text for users', t => {
	const {cwd, commitFiles} = plugin(t);
	const check = (AGAIN, RESTORE = 'false') => runStep(t, start, 'Check for change files', {cwd, env: {AGAIN, RESTORE}});
	const none = {found: '', text: ''};
	assert.equal(check('false').status, 1);
	assert.deepEqual(check('true').outputs, none);
	assert.deepEqual(check('false', 'true').outputs, none);
	commitFiles({'changelog/quiet': 'Significance: patch\nType: fix\nComment: Not for users.\n'});
	assert.equal(check('false').status, 1);
	assert.deepEqual(check('true').outputs, {found: 'true', text: ''});
	commitFiles({'changelog/fix': 'Significance: patch\nType: fix\n\nFixed a.\n'});
	assert.deepEqual(check('false').outputs, {found: 'true', text: 'true'});
});

test('preparing a version again adds to its changelog entries', t => {
	const {cwd, commitFiles} = plugin(t);
	const compile = (AGAIN, HAS_TEXT) => {
		commitFiles({'changelog/fix': 'Fix'});
		// Answers for changelogger.
		mkdirSync(join(cwd, 'vendor/bin'), {recursive: true});
		writeFileSync(join(cwd, 'vendor/bin/changelogger'), '<?php echo implode( " ", array_slice( $argv, 1 ) ), "\\n";');
		const run = runStep(t, start, 'Compile changelog', {cwd, env: {AGAIN, HAS_TEXT, VERSION: '1.2.3'}});
		assert.equal(run.status, 0, run.stderr);
		return run.stdout.split('\n')[0];
	};
	assert.equal(compile('false', 'true'), 'write --use-version=1.2.3 --no-interaction');
	assert.equal(compile('true', 'true'), 'write --amend --use-version=1.2.3 --no-interaction');
	compile('true', '');
	assert.deepEqual(readdirSync(join(cwd, 'changelog')), ['.gitkeep']);
});

test('readme.txt gets the version\'s current entries once', t => {
	const {cwd, commitFiles} = plugin(t);
	const old = '= 1.2.2 - 2026-12-01 =\n* Fix - Old.\n';
	const sync = (readme, entries, older = old) => {
		commitFiles({'readme.txt': `== Changelog ==\n\n${readme}${older}`, 'changelog.txt': `= 1.2.3 - 2026-12-30 =\n${entries}\n${old}`});
		const run = runStep(t, start, 'Sync readme.txt changelog', {cwd, env: {VERSION: '1.2.3'}});
		assert.equal(run.status, 0, run.stderr);
		return readFileSync(join(cwd, 'readme.txt'), 'utf8');
	};
	const both = '* Add - New.\n* Fix - One.\n';
	const expected = `== Changelog ==\n\n= 1.2.3 - 2026-12-30 =\n${both}\n${old}`;
	assert.equal(sync('', both), expected);
	assert.equal(sync('= 1.2.3 - 2026-12-29 =\n* Fix - One.\n\n', both), expected);
	assert.equal(sync('', both.trimEnd()), expected);
	// Nothing follows a plugin's first version.
	assert.equal(sync('= 1.2.3 - 2026-12-29 =\n* Fix - One.\n', both, ''), `== Changelog ==\n\n= 1.2.3 - 2026-12-30 =\n${both}`);
	// The Upgrade Notice can have a heading like it.
	const notice = `${old}\n== Upgrade Notice ==\n\n= 1.2.3 - 2026-12-29 =\nBack up first.\n`;
	assert.equal(sync('= 1.2.3 - 2026-12-29 =\n* Fix - One.\n\n', both, notice), expected.replace(old, notice));
	// Without a blank line, the next version's heading ends them.
	assert.equal(sync('= 1.2.3 - 2026-12-29 =\n* Fix - One.\n', both), expected);
});

test('a release needs everything on it to be prepared', t => {
	const {cwd, commitFiles} = plugin(t);
	mkdirSync(join(cwd, 'tests'));
	const check = files => {
		commitFiles(files);
		return runStep(t, release, 'Check that everything was prepared', {cwd, env: {RELEASE_VERSION: '1.2.3'}});
	};
	assert.equal(check({'a.php': '@since 1.2.3', 'tests/a.php': 'x.x.x', 'notes.md': 'x.x.x'}).status, 0);
	for (const [name, content] of [['changelog/fix', 'Fix'], ['a.php', '@since x.x.x']]) {
		const run = check({[name]: content});
		assert.equal(run.status, 1);
		assert.match(run.stdout, new RegExp(`${name}\n::error::.+ Press Prepare release for 1\\.2\\.3 again`));
		check({[name]: null});
	}
});

function preparePatch(t, {changelog = '= 1.2.3 - 2026-12-30 =\n* Fix - One.\n\n= 1.2.2 - 2026-11-01 =\n* Fix - Old.\n', trunkChangelog = '= 1.2.2 - 2026-11-01 =\n* Fix - Old.\n', attributes = '', env = {}} = {}) {
	const {cwd, git, commitFiles} = plugin(t);
	const base = commitFiles({'changelog/fix-one': 'Significance: patch\nType: fix\n\nOne.\n', 'changelog.txt': trunkChangelog, '.gitattributes': attributes});
	rmSync(join(cwd, 'changelog/fix-one'));
	writeFileSync(join(cwd, 'changelog.txt'), changelog);
	const committed = runStep(t, start, 'Commit the release changes', {cwd, env: {VERSION: '1.2.3'}});
	assert.equal(committed.status, 0, committed.stderr);
	const run = runStep(t, start, 'Prepare the release patch', {cwd, env: {GITHUB_SHA: commit, BASE_REF: 'refs/heads/release/1.2', BASE_SHA: base, VERSION: '1.2.3', WP_VERSION: '', WC_VERSION: '11.4', ...env}});
	return {...run, base, git};
}

test('the release patch turns its base into the release commit', t => {
	const {status, stdout, stderr, outputs, base, git} = preparePatch(t);
	assert.equal(status, 0, stdout + stderr);
	assert.deepEqual(readdirSync(outputs.dir).sort(), ['release.json', 'release.patch']);
	assert.deepEqual(JSON.parse(readFileSync(join(outputs.dir, 'release.json'), 'utf8')), {
		version: '1.2.3', base_sha: base, base_ref: 'refs/heads/release/1.2', workflow_sha: commit, wp_version: '', wc_version: '11.4', changelog: '* Fix - One.',
	});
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

for (const [label, version, RESTORE, changelog] of [
	['the version is already prepared', '1.2.3', 'false', '* Fix - One.'],
	['central has to restore the line first', '1.2.4', 'true', ''],
]) test(`the release patch is empty when ${label}`, t => {
	const {cwd, git, commitFiles} = plugin(t);
	const base = commitFiles({'changelog.txt': '= 1.2.3 - 2026-12-30 =\n* Fix - One.\n'});
	assert.equal(runStep(t, start, 'Commit the release changes', {cwd, env: {VERSION: version}}).status, 0);
	const run = runStep(t, start, 'Prepare the release patch', {cwd, env: {GITHUB_SHA: commit, BASE_REF: 'refs/heads/release/1.2', BASE_SHA: base, VERSION: version, RESTORE, WP_VERSION: '', WC_VERSION: ''}});
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.equal(readFileSync(join(run.outputs.dir, 'release.patch'), 'utf8'), '');
	assert.equal(JSON.parse(readFileSync(join(run.outputs.dir, 'release.json'), 'utf8')).changelog, changelog);
	assert.equal(git('rev-parse', 'HEAD~1'), base);
});

test('no release patch without a changelog section or on another base', t => {
	const noSection = preparePatch(t, {changelog: '= 1.2.2 - 2026-11-01 =\n* Fix - Older.\n'});
	assert.equal(noSection.status, 1);
	assert.match(noSection.stdout, /::error::changelog.txt has no entries/);
	const otherBase = preparePatch(t, {env: {BASE_SHA: commit}});
	assert.equal(otherBase.status, 1);
	assert.match(otherBase.stdout, /::error::The release commit must sit on a{40}/);
});
