// The transcode end check compares a measured packet PTS against the declared
// container duration. A container legitimately outlasts its final packet by more
// than a second, so the allowance must absorb that gap without letting a real
// truncation through.
//
// Known limitation, deliberate: the validator takes the later of the video and
// audio ends, so a full-length audio track can stand in for a short video tail.
// That is this player's existing contract ("audio may legitimately outlast
// video"); the alternative refuses healthy titles whose container outlasts the
// picture, which is the more common and more damaging failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import {vodTranscodeEndValid} from '../vod-player.mjs';

const TOL = 4; // matches the player's max(2 s, one segment) allowance

test('a container that outlasts its final packet still passes', () => {
	// 6180.0 declared, last packet at 6178.4: a 1.6 s gap - the case that would
	// have 502'd a healthy title in its closing seconds under a 0.75 s allowance.
	assert.equal(vodTranscodeEndValid({videoEnd: 6178.4, audioEnd: 6179.9}, 6180, TOL), true);
	assert.equal(vodTranscodeEndValid({videoEnd: 6176, audioEnd: 6176}, 6180, TOL), true);
});

test('a genuine truncation still fails', () => {
	// 180 s missing is far outside the allowance.
	assert.equal(vodTranscodeEndValid({videoEnd: 6000, audioEnd: 6000}, 6180, TOL), false);
	// Just outside the allowance.
	assert.equal(vodTranscodeEndValid({videoEnd: 6175.9, audioEnd: 6175.9}, 6180, TOL), false);
});

test('the later stream is the media end, and an unmeasurable end fails closed', () => {
	assert.equal(vodTranscodeEndValid({videoEnd: 6176, audioEnd: 6179.9}, 6180, TOL), true);
	assert.equal(vodTranscodeEndValid({videoEnd: NaN, audioEnd: 6179.9}, 6180, TOL), true);
	assert.equal(vodTranscodeEndValid({videoEnd: NaN, audioEnd: NaN}, 6180, TOL), false);
	assert.equal(vodTranscodeEndValid({}, 6180, TOL), false);
});

test('an unusable advertised end fails closed', () => {
	for (const end of [NaN, undefined, null, 0, -1, Infinity]) {
		assert.equal(vodTranscodeEndValid({videoEnd: 10, audioEnd: 10}, end, TOL), false, String(end));
	}
});
