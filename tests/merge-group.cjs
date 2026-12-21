const assert = require( 'node:assert/strict' );
const { test } = require( 'node:test' );
const { readFileSync } = require( 'node:fs' );
const { runInNewContext } = require( 'node:vm' );
const { selectGroup, changelogMode, alreadyOnTarget } = require( '../actions/read-merge-group/queue.cjs' );

const sha = ( char ) => char.repeat( 40 );
const repo = 'woocommerce/plugin';
const entry = ( number, base, head, overrides = {} ) => ( {
	baseCommit: { oid: sha( base ) },
	headCommit: { oid: sha( head ) },
	pullRequest: {
		number,
		baseRefName: 'trunk',
		headRefName: 'feature',
		headRepository: { nameWithOwner: repo },
		author: { login: 'developer' },
		...overrides,
	},
} );
const event = ( base, head ) => ( {
	base_ref: 'refs/heads/trunk',
	base_sha: sha( base ),
	head_sha: sha( head ),
} );

test( 'selects only the ordered entries between the event base and queued head', () => {
	const queue = [
		entry( 3, 'c', 'd', { author: { __typename: 'Bot', login: 'dependabot[bot]' } } ),
		entry( 1, 'a', 'b' ),
		entry( 4, 'd', 'e' ),
		entry( 2, 'b', 'c', { headRefName: 'release/1.2.3' } ),
	];
	assert.deepEqual( selectGroup( queue, event( 'b', 'd' ), repo ), [
		{ number: 2, base: sha( 'b' ), head: sha( 'c' ), release: true, dependabot: false },
		{ number: 3, base: sha( 'c' ), head: sha( 'd' ), release: false, dependabot: true },
	] );
} );

test( 'fails when the queue no longer identifies the exact group or is from another branch', () => {
	const queue = [ entry( 2, 'b', 'c' ) ];
	assert.throws( () => selectGroup( queue, event( 'a', 'c' ), repo ), /resolve the queued pull requests/ );
	assert.throws( () => selectGroup( queue, event( 'b', 'd' ), repo ), /resolve the queued pull requests/ );
	assert.throws( () => selectGroup( queue, event( 'b', 'b' ), repo ), /Invalid merge group/ );
	assert.throws( () => selectGroup( queue, { ...event( 'b', 'c' ), base_ref: 'refs/heads/other' }, repo ), /resolve the queued pull requests/ );
} );

test( 'honors waivers per entry and only exempts release branches in the caller repository', () => {
	const queue = [
		entry( 1, 'a', 'b', { headRefName: 'release/1.2.3', headRepository: { nameWithOwner: 'fork/plugin' } } ),
		entry( 2, 'b', 'c' ),
		entry( 3, 'c', 'd', { headRefName: 'release/1.2.3' } ),
		entry( 4, 'd', 'e', { author: { __typename: 'Bot', login: 'dependabot[bot]' } } ),
	];
	const entries = selectGroup( queue, event( 'a', 'e' ), repo );
	const readLabels = ( number ) => {
		assert.ok( number < 3, 'exempt entries need no label lookup' );
		return number === 1 ? [ 'no changelog' ] : [];
	};
	assert.deepEqual( entries.map( ( item ) => changelogMode( item, readLabels ) ), [ 'optional', 'require', 'skip', 'skip' ] );
	assert.equal( entries[ 0 ].release, false );
} );

test( 'keeps the active suffix when its missing prefix is already on the target branch', () => {
	const queue = [ entry( 2, 'b', 'c' ), entry( 3, 'c', 'd' ) ];
	const isMergedPrefix = ( base, commit ) => base === sha( 'a' ) && commit === sha( 'b' );
	assert.deepEqual( selectGroup( queue, event( 'a', 'd' ), repo, isMergedPrefix ).map( ( item ) => item.number ), [ 2, 3 ] );
	assert.throws( () => selectGroup( queue, event( 'a', 'e' ), repo, () => true ), /resolve the queued pull requests/ );
	assert.throws( () => selectGroup( queue, event( 'a', 'd' ), repo, () => false ), /resolve the queued pull requests/ );
} );

test( 'proves the missing prefix is reachable from the exact target and follows the event base', () => {
	const groupBase = sha( 'a' );
	const prefix = sha( 'b' );
	const tip = sha( 'c' );
	const ref = 'refs/heads/release/next';
	const responses = new Map( [
		[ `repos/${ repo }/git/ref/heads/release/next`, JSON.stringify( {
			ref, object: { type: 'commit', sha: tip },
		} ) ],
		[ `repos/${ repo }/compare/${ prefix }...${ tip }?per_page=1`, prefix ],
		[ `repos/${ repo }/compare/${ groupBase }...${ prefix }?per_page=1`, groupBase ],
	] );
	const gh = ( [ route ] ) => {
		assert.ok( responses.has( route ), route );
		return responses.get( route );
	};
	assert.equal( alreadyOnTarget( gh, repo, ref, groupBase, prefix ), true );
	responses.set( `repos/${ repo }/compare/${ prefix }...${ tip }?per_page=1`, groupBase );
	assert.equal( alreadyOnTarget( gh, repo, ref, groupBase, prefix ), false );
} );

const workflow = readFileSync( `${ __dirname }/../.github/workflows/plugin-pr-ci.yml`, 'utf8' );
const expected = workflow.match( /CI_EXPECTED: >-\n( +\{[\s\S]*?\n +\})/ )[ 1 ];
const verdict = workflow.split( "node <<'NODE'\n" )[ 1 ].split( '\n            NODE' )[ 0 ];

for ( const [ scenario, changes, jobs, { prPrivate = false, e2ePrivate = false, draft } = {} ] of [
	[ 'PHP', [ 'php', 'product' ], [ 'php-lint', 'phpstan', 'php-tests', 'build_project', 'plugin-check', 'e2e-tests' ] ],
	[ 'frontend', [ 'frontend', 'product' ], [ 'js-lint', 'build_project', 'plugin-check', 'e2e-tests' ] ],
	[ 'Markdown', [ 'docs' ], [ 'js-lint' ] ],
	[ 'private PR setup', [ 'php', 'product' ], [ 'php-lint', 'phpstan', 'php-tests', 'build_project', 'plugin-check' ], { prPrivate: true } ],
	[ 'private E2E', [ 'product' ], [ 'build_project', 'plugin-check' ], { e2ePrivate: true } ],
	[ 'both private', [ 'product' ], [ 'build_project', 'plugin-check' ], { prPrivate: true, e2ePrivate: true } ],
	[ 'ready PR', [ 'php', 'product' ], [ 'php-lint', 'phpstan', 'php-tests', 'build_project', 'plugin-check', 'e2e-tests' ], { draft: false } ],
	[ 'draft PR', [ 'php', 'product' ], [ 'php-lint', 'phpstan' ], { draft: true } ],
] ) {
	test( `CI schedules and requires the expected jobs for ${ scenario }`, () => {
		const json = JSON.stringify( {
			capabilities: { js: true, phpunit: true, integration: true, pluginCheck: true, e2e: true, qit: true },
			pullRequests: { privatePlugins: prPrivate },
			e2e: { privatePlugins: e2ePrivate },
		} );
		const config = { result: 'success', outputs: { json } };
		const outputs = Object.fromEntries( changes.map( ( key ) => [ key, 'true' ] ) );
		const github = draft === undefined
			? { event_name: 'merge_group', event: {}, repository: repo }
			: { event_name: 'pull_request', event: { pull_request: { draft, head: { repo: { full_name: repo } } } }, repository: repo };
		// These workflow conditions use boolean operators and string comparisons shared with JS.
		const evaluate = ( expression ) => runInNewContext( expression.replaceAll( '.queue-e2e', "['queue-e2e']" ), {
			github,
			fromJSON: JSON.parse,
			cancelled: () => false,
			steps: { config: { outcome: 'success', outputs: { json } } },
			needs: { changes: { result: 'success', outputs }, config },
		} );
		const env = { READY: String( evaluate( workflow.match( /^        READY: \$\{\{ (.+) \}\}$/m )[ 1 ] ) ) };
		const detectQit = workflow.match( /id: qit\n +if: (.+)/ )[ 1 ];
		assert.equal( runInNewContext( detectQit, { env } ), ! draft );
		outputs.ready = runInNewContext( workflow.match( /^        ready: \$\{\{ (.+) \}\}$/m )[ 1 ], { env } );
		config.outputs[ 'queue-e2e' ] = String( evaluate( workflow.match( /^        queue-e2e: \$\{\{ (.+) \}\}$/m )[ 1 ] ) );

		const required = [ 'changes', 'config', 'spelling', ...jobs ];
		const policy = JSON.parse( expected.replace( /\$\{\{ (.+?) \}\}/g, ( _, expression ) => evaluate( expression ) ) );
		assert.deepEqual( Object.keys( policy ).filter( ( job ) => policy[ job ] ).sort(), required.sort() );
		const results = {};
		for ( const job of Object.keys( policy ) ) {
			const block = workflow.split( `\n    ${ job }:\n` )[ 1 ].split( '\n\n' )[ 0 ];
			const condition = block.match( /^      if: \$\{\{ (.+) \}\}$/m );
			const runs = ! condition || evaluate( condition[ 1 ] );
			assert.equal( runs, required.includes( job ), job );
			results[ job ] = { result: runs ? 'success' : 'skipped' };
		}

		const check = ( outcomes ) => {
			const process = { env: {
				CI_EXPECTED: JSON.stringify( policy ),
				CI_RESULTS: JSON.stringify( outcomes ),
				CI_FORK_SKIPPED: '{}',
				CI_DRAFT: draft ? 'true' : 'false',
			} };
			runInNewContext( verdict, { process } );
			return process.exitCode;
		};
		if ( draft ) {
			assert.equal( check( results ), 1 );
			return;
		}
		assert.equal( check( results ), 0 );
		for ( const job of jobs ) {
			assert.equal( check( { ...results, [ job ]: { result: 'skipped' } } ), 1, job );
		}
	} );
}
