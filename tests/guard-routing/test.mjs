import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Evaluator, Lexer, Parser, data } from '@actions/expressions';
import { parse } from 'yaml';

// The Python policy tests only exercise code that runs after dispatch.
const path = new URL( '../../.github/workflows/guard-github-changes.yml', import.meta.url );
const workflow = parse( readFileSync( path, 'utf8' ) );

function scheduledJobs( eventName, event ) {
	assert.ok( Object.hasOwn( workflow.on, eventName ), `Missing trigger for ${ eventName }` );
	const github = { event_name: eventName, event };
	const context = JSON.parse( JSON.stringify( { github } ), data.reviver );
	return Object.values( workflow.jobs ).filter( job => {
		if ( job.if === undefined ) return true;
		// Use the Actions evaluator for truthiness as well as comparisons.
		const { tokens } = new Lexer( `!!(${ job.if })` ).lex();
		const expression = new Parser( tokens, [ 'github' ], [] ).parse();
		return new Evaluator( expression, context ).evaluate().value;
	} );
}

test( 'a merge group schedules no jobs', () => {
	const event = { merge_group: { head_sha: 'combined' } };
	assert.equal( scheduledJobs( 'merge_group', event ).length, 0 );
} );

for ( const [ scenario, head, base, expected ] of [
	[ 'same repository', { id: 1 }, { id: 1 }, 0 ],
	[ 'fork', { id: 2 }, { id: 1 }, 1 ],
	[ 'deleted fork', null, { id: 1 }, 1 ],
	[ 'missing base ID', { id: 2 }, {}, 1 ],
	[ 'both IDs missing', {}, {}, 1 ],
	[ 'both IDs null', { id: null }, { id: null }, 1 ],
] ) {
	test( scenario, () => {
		const pull_request = { head: { repo: head }, base: { repo: base } };
		assert.equal( scheduledJobs( 'pull_request_target', { pull_request } ).length, expected );
	} );
}
