import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const payloadLine=source.match(/^\s*const payload = \{ textSubtitles: true, id: item.Id,.*$/m)[0];
function playPayload(options,compatibility) {
	return vm.runInNewContext(payloadLine+'\npayload;', {
		options,state:{compatibility},item:{Id:'film'},position:123.5,capabilities:null,$:()=>({value:'0'}),
	});
}
function harness() {
	const nodes=new Map(),calls=[],timers=[];
	const context={
		state:{session:'old',playing:{Id:'film'},live:false},casting:{active:false},player:{open:true},playGeneration:1,
		$:(id)=>{if(!nodes.has(id))nodes.set(id,{textContent:'',hidden:true});return nodes.get(id);},
		setTimeout:(callback,delay)=>{timers.push(callback);callback.delay=delay;return callback;},
		clearTimeout:callback=>{const i=timers.indexOf(callback);if(i>=0)timers.splice(i,1);},
		playbackPosition:()=>42,playerLoading:()=>{},
		showPlaybackTrouble:()=>calls.push('trouble'),heartbeatBody:()=>({}),api:async()=>null,
		startPlayback:async(...args)=>{calls.push(args);vm.runInContext("sourceSwitchPending=false;setSourceOverlay('');",context);},
	};
	vm.createContext(context);
	vm.runInContext(source.slice(source.indexOf('let sourceSwitchAttempts ='),source.indexOf('async function playbackFailed')),context);
	vm.runInContext(source.slice(source.indexOf('async function sendHeartbeat('),source.indexOf('async function report(')),context);
	return {context,calls,timers,nodes};
}
const failure=(code='VOD_SOURCE_SWITCH',extra={})=>({response:{code:409,text:JSON.stringify({code,retry:true,position:123.5,remaining:2,...extra})}});

test('409 retries same item and absolute seconds after delay, then clears overlay',async()=>{
	const h=harness(),pending=h.context.sourceSwitchRetry(failure());
	assert.equal(h.nodes.get('#playerStatus').textContent,'Trying another source...');
	assert.equal(h.calls.length,0);h.timers.shift()();await pending;
	assert.equal(h.calls[0][0].Id,'film');assert.equal(h.calls[0][1],123.5);
	assert.equal(h.calls[0][2],true);assert.equal(h.calls[0][3].sourceSwitch,true);
	const payload=playPayload(h.calls[0][3],false);
	assert.equal(payload.sourceSwitch,true);
	assert.equal(payload.position,123500);
	assert.equal(h.nodes.get('#playerStatus').textContent,'');assert.equal(h.context.state.session,null);
});
test('three attempts maximum; duplicates do not spend attempts',async()=>{
	const h=harness();
	for(let i=0;i<3;i++){
		const pending=h.context.sourceSwitchRetry(failure());
		assert.equal(await h.context.sourceSwitchRetry(failure()),true);
		assert.equal(h.timers.length,1);h.timers.shift()();await pending;
	}
	await h.context.sourceSwitchRetry(failure());
	assert.equal(h.calls.filter(Array.isArray).length,3);assert.equal(h.calls.at(-1),'trouble');
});
test('exhaustion opens trouble without retry',async()=>{
	const h=harness();await h.context.sourceSwitchRetry(failure('VOD_SOURCES_EXHAUSTED',{retry:false}));
	assert.deepEqual(h.calls,['trouble']);assert.equal(h.timers.length,0);
});
test('compatibility, unrelated conflicts, live and cast never source switch',async()=>{
	const h=harness();
	assert.equal(Object.hasOwn(playPayload({},false),'sourceSwitch'),false);
	assert.equal(Object.hasOwn(playPayload({},true),'sourceSwitch'),false);
	assert.equal(h.context.compatibilityRequiredFailure(failure('VOD_COMPATIBILITY_REQUIRED')),true);
	assert.equal(h.context.compatibilityRequiredFailure(failure()),false);
	assert.equal(await h.context.sourceSwitchRetry(failure('VOD_COMPATIBILITY_REQUIRED')),false);
	assert.equal(await h.context.sourceSwitchRetry(failure('OTHER')),false);
	assert.equal(h.context.compatibilityRequiredFailure({status:409}),false);
	for(const [target,key] of [[h.context.state,'live'],[h.context.casting,'active']]){
		target[key]=true;assert.equal(await h.context.sourceSwitchRetry(failure()),false);target[key]=false;
	}
	h.context.state.playing.Type='TvChannel';assert.equal(await h.context.sourceSwitchRetry(failure()),false);
	assert.equal(h.timers.length,0);
});
test('close or superseding playback cancels delayed retry',async()=>{
	for(const change of [h=>h.context.player.open=false,h=>h.context.playGeneration++]){
		const h=harness(),pending=h.context.sourceSwitchRetry(failure());change(h);h.timers.shift()();await pending;
		assert.equal(h.calls.length,0);
	}
});
test('200 heartbeat overlay is informational; 204 clears only its own text',async()=>{
	const h=harness();h.context.api=async()=>({state:'switching',message:'<unsafe>'});
	assert.equal((await h.context.sendHeartbeat('progress','old','')).error,null);
	assert.equal(h.nodes.get('#playerStatus').textContent,'Trying another source...');
	h.context.api=async()=>({state:'reconnecting'});await h.context.sendHeartbeat('progress','old','');
	assert.equal(h.nodes.get('#playerStatus').textContent,'Reconnecting...');
	h.context.api=async()=>null;await h.context.sendHeartbeat('progress','old','');
	assert.equal(h.nodes.get('#playerStatus').textContent,'');
	h.nodes.get('#playerStatus').textContent='Unrelated error';await h.context.sendHeartbeat('progress','old','');
	assert.equal(h.nodes.get('#playerStatus').textContent,'Unrelated error');
});
test('old-session and cast heartbeat cannot overwrite current status',async()=>{
	const h=harness();h.context.api=async()=>({state:'switching'});
	await h.context.sendHeartbeat('progress','obsolete','');assert.equal(h.nodes.size,0);
	h.context.casting.active=true;await h.context.sendHeartbeat('progress','old','');assert.equal(h.nodes.size,0);
});

test('live switching shows once and a normal heartbeat dismisses it',async()=>{
	const h=harness();
	h.context.state.live=true;
	await h.context.sendHeartbeat('progress','old','');
	assert.equal(h.nodes.size,0);
	h.context.api=async()=>({state:'switching',message:'provider message'});
	await h.context.sendHeartbeat('progress','old','');
	const timer=h.timers[0];
	assert.equal(h.nodes.get('#playerStatus').textContent,'Trying another source...');
	await h.context.sendHeartbeat('progress','old','');
	assert.deepEqual(h.timers,[timer]);
	assert.equal(h.calls.length,0);
	h.context.api=async()=>null;
	await h.context.sendHeartbeat('progress','old','');
	assert.equal(h.nodes.get('#playerStatus').textContent,'');
	assert.equal(h.timers.length,0);
});

test('live overlay expires without a heartbeat and leaves live relay handling unchanged',async()=>{
	const h=harness();
	h.context.state.live=true;
	h.context.api=async()=>({state:'reconnecting'});
	await h.context.sendHeartbeat('progress','old','');
	assert.equal(h.nodes.size,0);
	h.context.api=async()=>({state:'switching'});
	await h.context.sendHeartbeat('progress','old','');
	assert.equal(h.timers[0].delay,12000);
	h.timers.shift()();
	assert.equal(h.nodes.get('#playerStatus').textContent,'');
});
