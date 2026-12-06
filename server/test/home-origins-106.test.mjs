/*
 * "At home" must not depend on which of our hostnames the app happens to use.
 * The client address is the proof; the public origin is only the carrier.
 * Neutral example hosts only: the public export guard rejects owner domains.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { homeOrigins } from '../auth.mjs';

const APEX = 'https://apex.example.test';
const ALIASES = 'https://legacy.example.test,https://www.example.test';

test('the apex and every configured alias are accepted', () => {
	const set = homeOrigins(APEX, ALIASES);
	for (const host of [APEX, 'https://legacy.example.test', 'https://www.example.test']) {
		assert.equal(set.has(host), true, host);
	}
});

test('a host that is not configured is not accepted', () => {
	const set = homeOrigins(APEX, ALIASES);
	assert.equal(set.has('https://other.example.test'), false);
	assert.equal(set.has('https://third.example.test'), false);
});

test('plain http and malformed aliases are ignored', () => {
	const set = homeOrigins('http://apex.example.test', 'http://legacy.example.test,not a url,,https://ok.example.test/');
	assert.equal(set.has('http://apex.example.test'), false);
	assert.equal(set.has('http://legacy.example.test'), false);
	assert.equal(set.has('https://ok.example.test'), true);
});

test('an empty configuration accepts nothing', () => {
	assert.equal(homeOrigins('', '').size, 0);
});
