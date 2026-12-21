const assert = require( 'node:assert/strict' );
const { spawnSync } = require( 'node:child_process' );
const { readFileSync } = require( 'node:fs' );
const test = require( 'node:test' );
const plan = require( '../actions/plan-plugin-tests/plan.cjs' );

const config = {
	capabilities: { phpunit: true, integration: true, e2e: true, pluginCheck: true, qit: true },
	phpunit: { phpInput: 'ignore' },
	qit: { apiFuzz: false },
	e2e: { privatePlugins: true },
	privatePlugins: [ { source: 'release', suites: [ 'integration' ] } ],
};
const request = {
	'extension-tests': 'None',
	'qit-tests': 'None',
	'wp-version': 'latest',
	'wc-version': 'latest',
	'php-version': '8.4',
};
const prerelease = 'WooCommerce Pre-Release Tests (includes Activation, WooCommerce E2E and API tests)';

for ( const broker of [ false, true ] ) {
	const select = ( overrides, plugin = config ) => plan( plugin, { ...request, ...overrides }, broker );
	test( `Reject empty and unsupported requests before building (broker=${ broker })`, () => {
		assert.throws( () => select( {} ), /No tests/ );
		assert.throws( () => select( { 'qit-tests': 'REST fuzzing', 'extension-tests': 'All' } ), /Unsupported QIT/ );
		assert.throws( () => select( { 'qit-tests': 'Unknown' } ), /Unsupported QIT/ );
		const noPluginCheck = { ...config, capabilities: { ...config.capabilities, pluginCheck: false } };
		assert.throws( () => select( { 'extension-tests': 'Plugin Check', 'wc-version': 'rc' }, noPluginCheck ), /Unsupported extension tests for this plugin/ );
		for ( const suite of [ 'Unit Tests', 'E2E Tests' ] ) {
			for ( const version of [ 'wp-version', 'wc-version' ] ) {
				for ( const qit of [ 'None', prerelease ] ) {
					assert.throws( () => select( { 'extension-tests': suite, 'qit-tests': qit, [ version ]: 'rc' } ), /Extension Tests.*All.*Plugin Check.*None/ );
				}
			}
		}
	} );

	test( `Preserve the core RC dispatch and reject an empty plan (broker=${ broker })`, () => {
		const dispatch = { 'extension-tests': 'All', 'wc-version': 'rc', 'qit-tests': prerelease };
		const result = select( dispatch );
		assert.equal( result.skippedForRC, true );
		assert.equal( result.extensionTests, true );
		assert.deepEqual( result.jobs.sort(), [ 'build_project', 'plugin-check', 'qit-tests' ] );
		assert.deepEqual( Object.keys( result.qit ).sort(), [ 'activation', 'woo-api', 'woo-e2e' ] );
		const capabilities = { ...config.capabilities, pluginCheck: false };
		assert.equal( select( dispatch, { ...config, capabilities } ).extensionTests, false );
		assert.throws( () => select( dispatch, { ...config, capabilities: { ...capabilities, qit: false } } ), /No tests/ );
	} );

	test( `Allow core dispatches for plugins without QIT (broker=${ broker })`, () => {
		const plugin = { ...config, capabilities: { pluginCheck: true, qit: false } };
		const dispatch = { 'extension-tests': 'All', 'qit-tests': prerelease };
		const result = select( dispatch, plugin );
		assert.deepEqual( result.jobs, [ 'plugin-check', 'build_project' ] );
		assert.equal( result.skippedQIT, true );
		assert.equal( select( { ...dispatch, 'extension-tests': 'Plugin Check' }, plugin ).skippedQIT, true );
		assert.throws( () => select( { ...dispatch, 'extension-tests': 'None' }, plugin ) );
		assert.throws( () => select( { ...dispatch, 'qit-tests': 'Security' }, plugin ) );
	} );

	test( `Forward only effective PHPUnit overrides (broker=${ broker })`, () => {
		const unit = { 'extension-tests': 'Unit Tests' };
		const result = select( unit );
		assert.deepEqual( result.jobs.sort(), broker ? [ 'deps', 'integration-tests', 'php-tests' ] : [ 'integration-tests', 'php-tests' ] );
		assert.equal( result.php, '' );
		assert.equal( select( unit, { ...config, phpunit: { phpInput: 'replace' } } ).php, '8.4' );
	} );

	test( `Require all planned jobs to succeed (broker=${ broker })`, () => {
		const file = `plugin-test-runner${ broker ? '-private-deps' : '' }.yml`;
		const workflow = readFileSync( `${ __dirname }/../.github/workflows/${ file }`, 'utf8' );
		const result = select( { 'extension-tests': 'All', 'qit-tests': prerelease } );
		const jobs = {};
		for ( const job of result.jobs ) {
			jobs[ job ] = { result: 'success' };
		}
		const gate = workflow.match( /jq -en '([^']+)'/ )[ 1 ];
		const run = () => spawnSync( 'jq', [ '-en', gate ], {
			env: { ...process.env, PLAN: JSON.stringify( result ), RESULTS: JSON.stringify( jobs ) },
		} ).status;
		if ( broker ) {
			// A run with a broker cache can pass only after the cleanup job has passed.
			jobs.deps.outputs = { 'cache-key': 'manual-test-cache' };
			jobs[ 'deps-cleanup' ] = { result: 'cancelled' };
			assert.equal( run(), 1 );
			jobs[ 'deps-cleanup' ].result = 'skipped';
			assert.equal( run(), 1 );
			jobs[ 'deps-cleanup' ].result = 'success';
		}
		assert.equal( run(), 0 );
		jobs[ 'php-tests' ].result = 'skipped';
		assert.equal( run(), 1 );
		delete jobs[ 'php-tests' ];
		assert.equal( run(), 1 );
	} );
}

test( 'Broker Test Runner waits for cleanup and allows it to skip when the broker was skipped', () => {
	const workflow = readFileSync( `${ __dirname }/../.github/workflows/plugin-test-runner-private-deps.yml`, 'utf8' );
	const resultsJob = workflow.match( /\n    results:\n([\s\S]*?)\n    handle-cancelled:/ )[ 1 ];
	assert.match( resultsJob, /^        needs: \[.*\bdeps-cleanup\b.*\]$/m );
	const gate = resultsJob.match( /jq -en '([^']+)'/ )[ 1 ];
	const result = plan( config, { ...request, 'extension-tests': 'Plugin Check' }, true );
	const jobs = Object.fromEntries( result.jobs.map( ( job ) => [ job, { result: 'success' } ] ) );
	jobs.deps = { result: 'skipped', outputs: {} };
	jobs[ 'deps-cleanup' ] = { result: 'skipped' };
	assert.equal( spawnSync( 'jq', [ '-en', gate ], {
		env: { ...process.env, PLAN: JSON.stringify( result ), RESULTS: JSON.stringify( jobs ) },
	} ).status, 0 );
} );
