const assert = require( 'node:assert/strict' );
const { test } = require( 'node:test' );
const { selectGroup, changelogMode } = require( '../actions/read-merge-group/queue.cjs' );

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
