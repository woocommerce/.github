const { appendFileSync } = require( 'node:fs' );

// The first choice is also dispatched by WooCommerce core.
const prerelease = 'WooCommerce Pre-Release Tests (includes Activation, WooCommerce E2E and API tests)';
const checks = new Map( [
	[ prerelease, [ 'activation', 'woo-api', 'woo-e2e' ] ],
	[ 'Code Quality Checks (includes Security, Validation, Malware, and PHP Compatibility tests)', [ 'security', 'validation', 'malware', 'phpcompatibility' ] ],
	[ 'Activation', [ 'activation' ] ],
	[ 'Security', [ 'security' ] ],
	[ 'Validation', [ 'validation' ] ],
	[ 'Malware', [ 'malware' ] ],
	[ 'PHP Compatibility', [ 'phpcompatibility' ] ],
	[ 'PHPStan', [ 'phpstan' ] ],
	[ 'WooCommerce E2E and API tests', [ 'woo-e2e', 'woo-api' ] ],
	[ 'Plugin Checks (for dotOrg metadata)', [ 'plugin-check' ] ],
	[ 'REST fuzzing', [ 'api-fuzz' ] ],
] );

function plan( config, request, broker ) {
	const enabled = config.capabilities;
	const suite = request[ 'extension-tests' ];
	const rc = [ request[ 'wp-version' ], request[ 'wc-version' ] ].some( ( value ) => value.toLowerCase() === 'rc' );
	const unit = ! rc && ( suite === 'All' || suite === 'Unit Tests' );
	const jobs = [];
	if ( unit && enabled.phpunit ) jobs.push( 'php-tests' );
	if ( unit && enabled.integration ) jobs.push( 'integration-tests' );
	if ( ! rc && enabled.e2e && ( suite === 'All' || suite === 'E2E Tests' ) ) jobs.push( 'e2e-tests' );
	if ( enabled.pluginCheck && ( suite === 'All' || suite === 'Plugin Check' ) ) jobs.push( 'plugin-check' );
	const extensionTests = jobs.length > 0;
	if ( ! extensionTests && suite !== 'All' && suite !== 'None' ) {
		if ( rc && ( suite === 'Unit Tests' || suite === 'E2E Tests' ) ) {
			throw new Error( 'Unit and E2E tests cannot run on RC versions. For Extension Tests, choose All, Plugin Check (if supported), or None with QIT enabled.' );
		}
		throw new Error( 'Unsupported extension tests for this plugin.' );
	}

	const choice = request[ 'qit-tests' ];
	const qit = {};
	// The caller defaults to this QIT choice even for plugins without QIT.
	const skippedQIT = ! enabled.qit && choice === prerelease;
	if ( choice !== 'None' && ! skippedQIT ) {
		const selected = checks.get( choice );
		if ( ! enabled.qit || ! selected || ( selected.includes( 'api-fuzz' ) && ! config.qit.apiFuzz ) ) {
			throw new Error( 'Unsupported QIT selection for this plugin.' );
		}
		for ( const check of selected ) qit[ check ] = 'true';
		jobs.push( 'qit-tests' );
	}
	// Core’s RC dispatch must also fail if neither Plugin Check nor QIT can run.
	if ( ! jobs.length ) throw new Error( 'No tests selected. Choose extension or QIT tests.' );
	if ( jobs.some( ( job ) => [ 'e2e-tests', 'plugin-check', 'qit-tests' ].includes( job ) ) ) {
		jobs.push( 'build_project' );
	}
	if ( broker ) {
		const phpDeps = config.privatePlugins.some( ( plugin ) => plugin.source !== 'wordpress.org' &&
			( ( jobs.includes( 'php-tests' ) && plugin.suites.includes( 'unit' ) ) ||
				( jobs.includes( 'integration-tests' ) && plugin.suites.includes( 'integration' ) ) ) );
		if ( phpDeps || ( jobs.includes( 'e2e-tests' ) && config.e2e.privatePlugins ) ) jobs.push( 'deps' );
	}

	// Any nonempty PHP input drops defaultOnly legs in the matrix reader, even if ignored.
	const php = config.phpunit.phpInput === 'replace' ? request[ 'php-version' ] : '';
	return { jobs, qit, php, extensionTests, skippedQIT, skippedForRC: rc && suite === 'All' };
}

module.exports = plan;
if ( require.main === module ) {
	const input = JSON.parse( process.env.REQUEST );
	const config = JSON.parse( process.env.CONFIG );
	let result;
	try {
		result = plan( config, input, process.env.BROKER === 'true' );
	} catch ( error ) {
		console.error( `::error::${ error.message }` );
		process.exit( 1 );
	}
	appendFileSync( process.env.GITHUB_OUTPUT, `plan=${ JSON.stringify( result ) }\n` );
	const version = ( key ) => input[ key ].replace( /[^a-zA-Z0-9.+-]/g, '' ) || 'default';
	const lines = [
		`Requested WP ${ version( 'wp-version' ) }, WC ${ version( 'wc-version' ) }, PHP ${ version( 'php-version' ) }`,
		`Required jobs: ${ result.jobs.join( ', ' ) }`,
	];
	if ( result.skippedForRC ) lines.push( 'Unit, integration and E2E suites are skipped for RC versions.' );
	if ( result.skippedQIT ) lines.push( 'Pre-release QIT tests are disabled for this plugin.' );
	if ( result.jobs.some( ( job ) => [ 'php-tests', 'integration-tests' ].includes( job ) ) ) {
		lines.push( 'PHPUnit uses ' + ( result.php ? 'the selected PHP on floating legs' : 'the plugin’s PHP matrix' ) + '. See each suite for resolved versions.' );
	}
	if ( result.jobs.includes( 'plugin-check' ) ) lines.push( 'Plugin Check uses its own environment and ignores version overrides.' );
	if ( result.jobs.includes( 'qit-tests' ) ) lines.push( 'QIT: ' + Object.keys( result.qit ).join( ', ' ) );
	appendFileSync( process.env.GITHUB_STEP_SUMMARY, lines.join( '\n\n' ) + '\n' );
}
