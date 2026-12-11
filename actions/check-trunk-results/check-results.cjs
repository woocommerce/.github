const results = JSON.parse(process.env.CI_RESULTS);
const config = results.config?.result === 'success' ? JSON.parse(results.config.outputs.json) : {};
const capabilities = config.capabilities ?? {};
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

for (const [job, applicable] of Object.entries(required)) {
	const outcome = results[job]?.result ?? 'missing';
	if (outcome === 'success' || (!applicable && outcome === 'skipped')) {
		console.log(`${job}: ${outcome}`);
	} else {
		console.log(`::error::${job}: ${outcome}`);
		process.exitCode = 1;
	}
}
