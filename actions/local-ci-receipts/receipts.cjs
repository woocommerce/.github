// The receipt contract is shared with the WooCommerce core local-ci-receipt action:
// https://github.com/woocommerce/woocommerce/tree/trunk/.github/actions/local-ci-receipt
const {createHash} = require('node:crypto');

const configPath = '.github/local-ci.json';
const appId = 4830646;
const prefix = 'local-ci/v1: ';
const writePermissions = ['admin', 'maintain', 'write'];
const comparable = ['failure', 'timed_out'];
const js = 'CI / JS Linting / JavaScript';
const phpstan = 'CI / PHPStan / phpstan';
const fixedJobs = new Map([
	[js, {type: 'js'}],
	['CI / QIT package / check', {type: 'qit-package'}],
	[phpstan, {type: 'phpstan', phpVersion: '8.4'}],
	['CI / Spelling / Check for typos', {type: 'spelling'}],
]);

function jobSpec(name) {
	const matrixJob = /^CI \/ PHP \/ (Coding standards|Isolated tests) \(PHP ([0-9]+\.[0-9]+)\)$/.exec(name);
	if (matrixJob) {
		const [, label, phpVersion] = matrixJob;
		return {type: label === 'Coding standards' ? 'php-lint' : 'php-isolated', phpVersion};
	}
	// The PHPUnit workflow also checks the exact resolved label and the leg's
	// provisioning and coverage requirements before accepting a decision.
	const unit = /^CI \/ PHP \/ PHP ([0-9]+\.[0-9]+) \/ WP [^/]+ \/ WC .+$/.exec(name);
	if (unit) {
		return {type: 'phpunit', phpVersion: unit[1]};
	}
	return fixedJobs.get(name);
}

function hasNamedImage(config, name) {
	if (typeof name !== 'string' || !name.trim()) {
		return false;
	}
	const image = config.docker?.images?.[name];
	const source = image?.image ?? image?.build?.context;
	return typeof source === 'string' && source.trim() !== '';
}

function ruleFor(config, name) {
	const job = jobSpec(name);
	const match = job && config.eligible.find((rule) => {
		return rule.type === job.type &&
			(!rule.namePrefix || name.startsWith(rule.namePrefix)) &&
			!(rule.exclude || []).some((text) => name.includes(text)) &&
			Object.entries(rule.match || {}).every(([key, choices]) => {
				return key === 'phpVersion' && job.phpVersion !== undefined &&
					[].concat(choices).map(String).includes(job.phpVersion);
			});
	});
	// The CLI selects the first matching rule before choosing its image.
	if (match?.type === 'phpunit' && !hasNamedImage(config, match.image)) {
		return undefined;
	}
	return match;
}

function metadata(externalId) {
	const [version, ...fields] = (externalId || '').split(';');
	if (version !== 'v1') {
		return null;
	}
	const parsed = Object.create(null);
	for (const field of fields) {
		const i = field.indexOf('=');
		const key = field.slice(0, i);
		if (i <= 0 || Object.hasOwn(parsed, key)) {
			return null;
		}
		parsed[key] = field.slice(i + 1);
	}
	return parsed;
}

function decide(config, digest, pr, runs) {
	const latest = new Map();
	for (const run of runs) {
		if (run.app?.id !== appId || run.head_sha !== pr.head.sha || !run.name.startsWith(prefix)) {
			continue;
		}
		const name = run.name.slice(prefix.length);
		if (!latest.has(name) || latest.get(name).id < run.id) {
			latest.set(name, run);
		}
	}

	const decisions = {};
	for (const [name, run] of latest) {
		const rule = ruleFor(config, name);
		const meta = metadata(run.external_id);
		if (!rule || !meta || run.status !== 'completed' || meta.config !== digest ||
			meta.author?.toLowerCase() !== pr.user.login.toLowerCase() ||
			meta.base !== pr.base.sha || (rule.image && meta.mode !== 'docker')) {
			continue;
		}
		if (comparable.includes(run.conclusion)) {
			decisions[name] = {substituted: false, id: run.id, conclusion: run.conclusion, kind: 'failed-receipt'};
		} else if (run.conclusion === 'success') {
			// Match core's deterministic bucket. The CLI requires an integer rate.
			const bucket = createHash('sha256').update(pr.head.sha + name).digest().readUInt32BE(0) % 100;
			const rate = rule.sampleRate ?? 0;
			const sample = !Number.isInteger(rate) || rate < 0 || rate > 100 || bucket < rate;
			decisions[name] = sample
				? {substituted: false, id: run.id, conclusion: 'success', kind: 'sample'}
				: {substituted: true, id: run.id};
		}
	}
	return decisions;
}

async function collect({context, github, disabled, frontend, privatePhpstan}) {
	const repository = `${context.repo.owner}/${context.repo.repo}`;
	const pr = context.payload.pull_request;
	const receiptsAllowed = ['', '0', 'false', 'off', 'no'].includes(String(disabled ?? '').trim().toLowerCase());
	if (!receiptsAllowed || context.eventName !== 'pull_request' ||
		pr?.head?.repo?.full_name !== repository || pr.base?.repo?.full_name !== repository) {
		return {};
	}

	// Bound the whole lookup, including sequential reads.
	const request = {signal: AbortSignal.timeout(20_000)};
	const params = {...context.repo, request};
	const rawFile = async (path, ref) => {
		try {
			const result = await github.rest.repos.getContent({
				...params, path, ref, mediaType: {format: 'raw'},
			});
			if (typeof result.data !== 'string') {
				throw new Error(`Unexpected file response for ${path}`);
			}
			return result.data;
		} catch (error) {
			if (error.status === 404) {
				return null;
			}
			throw error;
		}
	};
	const base = await rawFile(configPath, pr.base.sha);
	const config = JSON.parse(base);
	if (config?.enabled !== true || config.baseBranch !== pr.base.ref ||
		config.version !== 1 || config.host !== 'github.com' || config.repository !== repository ||
		config.app?.appId !== appId || config.receiptPrefix !== prefix ||
		!Array.isArray(config.eligible) || base !== await rawFile(configPath, pr.head.sha)) {
		return {};
	}
	const author = await github.rest.repos.getCollaboratorPermissionLevel({...params, username: pr.user.login});
	if (!writePermissions.includes(author.data?.permission)) {
		return {};
	}
	const {data} = await github.rest.checks.listForRef({
		...params, ref: pr.head.sha, app_id: appId, filter: 'all', per_page: 100,
	});
	// If we only have part of the list, a newer attempt may be missing.
	if (data.total_count !== data.check_runs?.length) {
		return {};
	}

	const decisions = decide(config, createHash('sha256').update(base).digest('hex'), pr, data.check_runs);
	if (privatePhpstan) {
		delete decisions[phpstan];
	}
	if (Object.keys(decisions).length === 0) {
		return decisions;
	}
	// The tool tests the PR head, while Actions checks out the synthetic merge commit.
	const trees = await Promise.all([pr.head.sha, context.sha].map(async (commit_sha) => {
		const commit = await github.rest.git.getCommit({...params, commit_sha});
		return commit.data?.tree?.sha;
	}));
	if (!trees[0] || trees[0] !== trees[1]) {
		return {};
	}

	if (decisions[js] && frontend) {
		const packageJson = JSON.parse(await rawFile('package.json', context.sha));
		const config = packageJson?.config;
		// Docs-only jobs never run tests. Frontend suites may publish coverage
		// even when their test script doesn't opt in on the command line.
		const runsTests = config?.woo?.capabilities?.jsTests === true;
		if (!packageJson || (runsTests && config?.wooLocalCi?.jsCoverage !== false)) {
			delete decisions[js];
		}
	}
	if (decisions[phpstan]) {
		const stubs = JSON.parse(await rawFile('tools/php-stubs/composer.json', context.sha));
		// Match the extension planner: only the default Packagist source is public.
		const {repositories = []} = stubs ?? {};
		if (!repositories || typeof repositories !== 'object' ||
			!Object.values(repositories).every(source => source?.type === 'composer' &&
				['https://repo.packagist.org', 'https://repo.packagist.org/'].includes(source.url))) {
			delete decisions[phpstan];
		}
	}
	return decisions;
}

async function lookup({context, github, core, disabled, frontend = true, privatePhpstan = false}) {
	let decisions = {};
	try {
		decisions = await collect({context, github, disabled, frontend, privatePhpstan});
	} catch (error) {
		core.warning(`Local CI receipt lookup failed. Running normally. ${error.message}`);
	}
	if (Object.keys(decisions).length === 0) {
		core.info('No eligible local CI receipts. Running normally.');
	}
	core.setOutput('receipts', JSON.stringify(decisions));
}

function report({core, decision, ciOutcomes = ''}) {
	const {substituted, conclusion, id, kind} = decision;
	if (substituted) {
		core.info(`Using verified local CI receipt ${id}.`);
		return;
	}
	const outcomes = ciOutcomes.split(',').filter((outcome) => outcome !== 'not-applicable');
	const ciOutcome = ['failure', 'cancelled'].find((outcome) => outcomes.includes(outcome)) ||
		(outcomes.length > 0 && outcomes.every((outcome) => outcome === 'success') ? 'success' : 'skipped');
	const completed = ['success', 'failure'].includes(ciOutcome);
	const localPassed = conclusion === 'success';
	const agrees = localPassed === (ciOutcome === 'success');
	const result = !completed ? 'inconclusive' : agrees ? 'agree' : 'mismatch';
	const level = !completed || agrees ? 'notice' : localPassed ? 'error' : 'warning';
	core[level](`local-ci-parity result=${result} local=${conclusion} ci=${ciOutcome} kind=${kind} receipt=${id}`);
}

module.exports = {lookup, report, fixedJobNames: [...fixedJobs.keys()]};
