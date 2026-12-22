const assert = require( 'node:assert/strict' );
const { spawnSync } = require( 'node:child_process' );
const { readFileSync } = require( 'node:fs' );
const { test } = require( 'node:test' );

const workflow = readFileSync( `${ __dirname }/../.github/workflows/plugin-pr-notify.yml`, 'utf8' );

test( 'PR notifier guards delivery and forwards the required verdict', () => {
	const guard = workflow.match( /^    if: >-\n      \$\{\{ ([\s\S]*?) \}\}$/m );
	assert.ok( guard );
	assert.deepEqual( guard[ 1 ].split( /\s*&&\s*/ ), [
		'!cancelled()',
		"inputs.result != 'cancelled'",
		"inputs.slack-channel != ''",
		"github.event_name == 'pull_request'",
		'github.event.pull_request.draft == false',
		'github.event.pull_request.head.repo.full_name == github.repository',
		"github.actor != 'dependabot[bot]'",
	] );
	assert.match( workflow, /^          status: \$\{\{ inputs\.result \}\}$/m );
} );

test( 'PR notifier rejects an empty webhook without exposing its value', () => {
	const step = workflow.match(
		/^      - name: Require a Slack webhook\n((?: {8}[^\n]*\n)+)      - uses: \$\/actions\/notify-slack$/m
	);
	assert.ok( step );
	assert.match( workflow, /^    env:\n      SLACK_WEBHOOK_URL: \$\{\{ secrets\.SLACK_WEBHOOK_URL \}\}$/m );
	assert.doesNotMatch( step[ 1 ], /^        continue-on-error:/m );
	const script = step[ 1 ].match( /^        run: \|\n((?: {10}[^\n]*\n)+)/m );
	assert.ok( script );
	const run = ( webhook ) =>
		spawnSync( 'bash', [ '-e', '-c', script[ 1 ] ], {
			encoding: 'utf8',
			env: { ...process.env, SLACK_WEBHOOK_URL: webhook },
		} );

	const missing = run( '' );
	assert.equal( missing.status, 1 );
	assert.match( missing.stdout, /::error::.*SLACK_WEBHOOK_URL/ );

	const configured = run( 'test-webhook' );
	assert.equal( configured.status, 0 );
	assert.equal( configured.stdout + configured.stderr, '' );
} );
