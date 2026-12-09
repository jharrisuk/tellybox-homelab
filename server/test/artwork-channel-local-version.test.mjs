/* Local channel artwork must not wait on upstream.
 *
 * `channelLogo` resolves a Dispatcharr guide fetch plus a channels fetch. When
 * the rewrite awaited it before the local branch, every LAN Home render paid
 * two serial upstream round-trips for a route that is returned unchanged. The
 * VOD branch above it already documents and fixes the same mistake.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rewriteArtworkResponse } from '../artwork-routing.mjs';

const channelId = 'a1b2c3d4-1111-2222-3333-444455556666';
const route = `/api/dispatcharr/channels/${channelId}/image`;

function body() {
	return { rows: [{ id: 'live', items: [{ Id: 'channel-card', Artwork: route }] }] };
}

test('a local channel artwork request performs no resolver call', async () => {
	let calls = 0;
	const result = await rewriteArtworkResponse(body(), {
		local: true,
		resolvers: { channelLogo: async () => { calls++; return '42'; } }
	});
	assert.equal(calls, 0, 'a LAN request never triggers the upstream logo lookup');
	assert.equal(result.rows[0].items[0].Artwork, route);
});

test('a local channel artwork request with a known version makes no resolver call either', async () => {
	let calls = 0;
	const versioned = { rows: [{ items: [{ Artwork: route + '?v=42' }] }] };
	const result = await rewriteArtworkResponse(versioned, {
		local: true,
		resolvers: { channelLogo: async () => { calls++; return '42'; } }
	});
	assert.equal(calls, 0);
	assert.equal(result.rows[0].items[0].Artwork, route + '?v=42');
});

test('a remote channel artwork request still resolves the version and signs it', async () => {
	let calls = 0;
	const cdn = {
		channelUrl: ({ id, logoId }) => ({ url: 'https://cdn.example.test/tellybox/channel/' + id + '/' + logoId + '.jpg' })
	};
	const result = await rewriteArtworkResponse(body(), {
		local: false,
		cdn,
		authorize: () => true,
		resolvers: {
			channelLogo: async id => {
				calls++;
				assert.equal(id, channelId);
				return '42';
			}
		}
	});
	assert.equal(calls, 1, 'a remote request still resolves exactly one version');
	assert.equal(result.rows[0].items[0].Artwork,
		'https://cdn.example.test/tellybox/channel/' + channelId + '/42.jpg');
});
