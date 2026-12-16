const { execFileSync } = require( 'node:child_process' );
const fs = require( 'node:fs' );

const sha = /^[a-f0-9]{40}$/;
const branchName = ( ref ) => ref.slice( 'refs/heads/'.length );

function selectGroup( nodes, event, repository ) {
	const { base_ref: baseRef, base_sha: base, head_sha: head } = event;
	if ( ! baseRef?.startsWith( 'refs/heads/' ) || ! sha.test( base ) || ! sha.test( head ) || base === head ) {
		throw new Error( 'Invalid merge group base or head.' );
	}

	const byHead = new Map( nodes.filter( ( node ) => node?.headCommit ).map( ( node ) => [ node.headCommit.oid, node ] ) );
	const entries = [];
	const seen = new Set();

	// The queue can change after the event. Follow commit IDs, and fail if the
	// active entries no longer cover the exact range Actions is checking.
	for ( let commit = head; commit !== base; ) {
		const entry = byHead.get( commit );
		const pr = entry?.pullRequest;
		const parent = entry?.baseCommit?.oid;
		if ( ! Number.isSafeInteger( pr?.number ) || pr.baseRefName !== branchName( baseRef ) || ! sha.test( parent ) || seen.has( commit ) ) {
			throw new Error( 'Could not resolve the queued pull requests for this merge group. Re-queue the pull request.' );
		}
		seen.add( commit );
		entries.push( {
			number: pr.number,
			base: parent,
			head: commit,
			release: pr.headRepository?.nameWithOwner === repository && pr.headRefName.startsWith( 'release/' ),
			dependabot: pr.author?.__typename === 'Bot' && [ 'dependabot', 'dependabot[bot]' ].includes( pr.author.login ),
		} );
		commit = parent;
	}

	return entries.reverse();
}

function changelogMode( entry, readLabels ) {
	if ( entry.release || entry.dependabot ) {
		return 'skip';
	}
	return readLabels( entry.number ).includes( 'no changelog' ) ? 'optional' : 'require';
}

function readGroup() {
	const { GITHUB_EVENT_PATH, GITHUB_OUTPUT, GITHUB_REPOSITORY, READ_CHANGELOG_LABELS } = process.env;
	const { merge_group: event } = JSON.parse( fs.readFileSync( GITHUB_EVENT_PATH, 'utf8' ) );
	const [ owner, name ] = GITHUB_REPOSITORY.split( '/' );
	const query = `
		query($owner: String!, $name: String!, $branch: String!, $endCursor: String) {
			repository(owner: $owner, name: $name) {
				mergeQueue(branch: $branch) {
					entries(first: 100, after: $endCursor) {
						nodes {
							baseCommit { oid }
							headCommit { oid }
							pullRequest {
								number
								baseRefName
								headRefName
								headRepository { nameWithOwner }
								author { __typename login }
							}
						}
						pageInfo { hasNextPage endCursor }
					}
				}
			}
		}
	`;
	const gh = ( args ) => execFileSync( 'gh', [ 'api', ...args ], { encoding: 'utf8' } );
	const pages = JSON.parse( gh( [
		'graphql', '--paginate', '--slurp', '-f', `query=${ query }`,
		'-f', `owner=${ owner }`, '-f', `name=${ name }`, '-f', `branch=${ branchName( event.base_ref ) }`,
	] ) );
	const nodes = pages.flatMap( ( page ) => page.data.repository?.mergeQueue?.entries.nodes ?? [] );
	const entries = selectGroup( nodes, event, GITHUB_REPOSITORY );
	let checkChangelog = false;
	if ( READ_CHANGELOG_LABELS === 'true' ) {
		const readLabels = ( number ) => gh( [
			'--paginate', `repos/${ GITHUB_REPOSITORY }/issues/${ number }/labels`, '--jq', '.[].name',
		] ).split( '\n' );
		for ( const entry of entries ) {
			entry.changelog = changelogMode( entry, readLabels );
			checkChangelog ||= entry.changelog !== 'skip';
		}
	}
	fs.appendFileSync( GITHUB_OUTPUT, `entries=${ JSON.stringify( entries ) }\ncheck-changelog=${ checkChangelog }\n` );
}

module.exports = { selectGroup, changelogMode };

if ( require.main === module ) {
	try {
		readGroup();
	} catch ( error ) {
		console.error( error.message );
		process.exitCode = 1;
	}
}
