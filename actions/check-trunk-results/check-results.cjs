const results = JSON.parse(process.env.CI_RESULTS);
let capabilities;
if (results.config?.result === 'success') {
	try {
		capabilities = JSON.parse(results.config.outputs?.json)?.capabilities;
	} catch {
		// Report malformed JSON and a missing capabilities object the same way.
	}
	if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
		console.log('::error::config: invalid JSON output. Expected a capabilities object.');
		process.exit(1);
	}
}
capabilities ??= {};
const useBroker = process.env.CI_PRIVATE_DEPS === 'true';
if (results.config?.result === 'skipped') {
	const scope = useBroker ? ' in a private repository with fork PR workflows disabled' : '';
	console.log(`::error::Trunk CI requires a default-branch push${scope}.`);
}
const required = {
	config: true,
	spelling: true,
	'php-lint': true,
	phpstan: true,
	'js-lint': capabilities.js === true,
	actionlint: true,
	'php-tests': capabilities.phpunit === true,
	'integration-tests': capabilities.integration === true,
	build_project: true,
	'plugin-check': capabilities.pluginCheck === true,
	'e2e-tests': capabilities.e2e === true,
};
if (useBroker) {
	required.deps = true;
	required['deps-cleanup'] = true;
}

for (const job of new Set([...Object.keys(required), ...Object.keys(results)])) {
	const outcome = results[job]?.result ?? 'missing';
	if (!Object.hasOwn(required, job)) {
		console.log(`::error::${job}: unexpected job (${outcome}).`);
		process.exitCode = 1;
	} else if (outcome === 'success' || (required[job] === false && outcome === 'skipped')) {
		console.log(`${job}: ${outcome}`);
	} else {
		console.log(`::error::${job}: ${outcome}`);
		process.exitCode = 1;
	}
}
