/*
 * Artwork follows the connection, not the building.
 *
 * A viewer who is "at home" but reached the server through the public origin is
 * still paying for a relay round trip, so their artwork must come from the CDN.
 * Only a direct LAN connection keeps the origin /images route.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { isLocalOrHome, isLocalRequest } from '../artwork-routing.mjs';

test('a direct LAN request is local for artwork', () => {
	assert.equal(isLocalRequest({ jserverLocal: true }), true);
});

test('a viewer at home but through the public origin is not local for artwork', () => {
	const req = { jserverLocal: false, jserverViewer: { home: true } };
	assert.equal(isLocalOrHome(req), true, 'home still counts as home elsewhere');
	assert.equal(isLocalRequest(req), false, 'but artwork must use the CDN');
});

test('a remote viewer is not local for artwork', () => {
	assert.equal(isLocalRequest({ jserverLocal: false, jserverViewer: { home: false } }), false);
	assert.equal(isLocalRequest({}), false);
});
