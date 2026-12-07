import test from 'node:test';
import assert from 'node:assert/strict';
import { channelView } from '../dispatcharr-guide.mjs';
import { placeholderArtwork } from '../artwork-origin.mjs';

test('a channel with no logo still advertises an artwork route', () => {
	const view = channelView({ id: 'abc', name: 'MUSIC 001: Canada\'s Finest', group: '24/7 Concerts', logo: '', number: '7000' });
	assert.equal(view.Artwork, '/api/dispatcharr/channels/abc/image');
});

test('a cached logo keeps its version token', () => {
	const view = channelView({ id: 'abc', name: 'With Logo', group: '24/7 Movies', logo: '/api/channels/logos/42/cache/', number: '1' });
	assert.equal(view.Artwork, '/api/dispatcharr/channels/abc/image?v=42');
});

test('the tile names the channel and wraps to three lines', () => {
	const svg = placeholderArtwork('MUSIC 001: Canada\'s Finest', { group: '24/7 Concerts' });
	assert.match(svg, /^<\?xml/);
	assert.match(svg, /Canada/);
	assert.match(svg, /24\/7 CONCERTS/);
	assert.ok((svg.match(/<tspan /g) || []).length <= 3);
});

test('an unbroken long title is truncated rather than left unterminated', () => {
	const svg = placeholderArtwork('X'.repeat(60));
	assert.ok(svg.length < 4000);
	assert.ok((svg.match(/<tspan /g) || []).length <= 3);
});
