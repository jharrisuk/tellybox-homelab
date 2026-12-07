import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectPlayer } from '../dispatcharr-player.mjs';

test('live start classifies refused routes, provider overload and a silent service, releasing the only slot', async t => {
	const player=createDirectPlayer({maxSessions:1,liveOpenMs:30});
	const channel={id:'a'.repeat(36)};
	const keepAlive=setInterval(()=>{},1000);
	t.after(()=>clearInterval(keepAlive));
	await assert.rejects(player.start(channel,{openStream:()=>Promise.reject(Object.assign(new Error('private path'),{cause:{code:'ECONNREFUSED'}}))}),{status:503,code:'LIVE_NO_ROUTE',message:'Cannot reach the TV service. Try again shortly.'});
	let cancelled=false;
	await assert.rejects(player.start(channel,{openStream:async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{status:429})}),{status:503,code:'LIVE_PROVIDER_BUSY'});
	assert.equal(cancelled,true);
	let attempts=0,signal;
	await assert.rejects(player.start(channel,{openStream:s=>{signal=s;attempts++;return new Promise(()=>{});}}),{status:504,code:'LIVE_OPEN_TIMEOUT'});
	assert.equal(signal.aborted,true);
	assert.equal(attempts,1);
	let bodySignal;
	await assert.rejects(player.start(channel,{openStream:async s=>{bodySignal=s;return new Response(new ReadableStream({}));}}),{status:504,code:'LIVE_START_TIMEOUT'});
	assert.equal(bodySignal.aborted,true);
	await assert.rejects(player.start(channel,{openStream:async()=>new Response(null,{status:403})}),{status:502,message:'Dispatcharr could not open this channel. Please try another channel.'});
});
