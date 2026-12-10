// Hardening regressions for 0.26.109. Every test here is deterministic and
// needs no media or ffmpeg: they exercise the exported gates and the extracted
// overrun guard directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	vodCopyPlanKey,vodCopyTailPlan,vodManifest,vodOverrunGuard,vodUsableDuration
} from '../vod-player.mjs';

const noDuration=error=>error.status===502&&error.message==='This title has no usable duration.';

test('an unusable provider duration is refused before anything is sized from it',()=>{
	// A finite but absurd header used to reach ceil(duration/step) and
	// Array.from({length}) before vodManifest ever saw it.
	for(const value of [NaN,Infinity,-Infinity,0,-1,-0.5,86400.001,1e12,undefined,null,'','abc']) {
		assert.throws(()=>vodUsableDuration(value),noDuration,`${String(value)} must be refused`);
	}
	assert.equal(vodUsableDuration(86400),86400);
	assert.equal(vodUsableDuration('12.5'),12.5);
	// The manifest keeps the same refusal and the same user-facing message.
	assert.throws(()=>vodManifest(1e12),noDuration);
	assert.throws(()=>vodManifest(NaN),noDuration);
	// A copy-mode durations list is still authoritative and needs no duration.
	assert.match(vodManifest(0,2,[2,2,0.08]),/#EXTINF:2\.000,\nsegment000000000\.ts/);
});

test('the tail plan refuses a missing or absurd source video end',()=>{
	const shipped={duration:2.08,firstPts:10,videoEnd:12.04,audioEnd:12.08};
	for(const sourceVideoEnd of [NaN,undefined,null,Infinity,-Infinity,0,-1,86401]) {
		assert.equal(vodCopyTailPlan({step:2,sourceVideoEnd,sourceAudioEnd:12.08,segments:[shipped]}),null,
			`sourceVideoEnd ${String(sourceVideoEnd)} must refuse, never skip the comparison`);
	}

	// A correct short tail is still preserved.
	const short=vodCopyTailPlan({step:2,sourceVideoEnd:12.04,sourceAudioEnd:12.08,
		segments:[{duration:0.08,firstPts:12,videoEnd:12.04,audioEnd:12.08}]});
	assert.ok(short);
	assert.equal(short.total,7);
	assert.equal(short.tailSeconds,0.08);

	// A genuinely truncated tail still refuses.
	assert.equal(vodCopyTailPlan({step:2,sourceVideoEnd:12.04,sourceAudioEnd:12.08,
		segments:[{duration:1.5,firstPts:8,videoEnd:10.5,audioEnd:10.6}]}),null);
	// The selected audio track ending early still refuses.
	assert.equal(vodCopyTailPlan({step:2,sourceVideoEnd:12.04,sourceAudioEnd:12.08,
		segments:[{duration:2.08,firstPts:10,videoEnd:12.04,audioEnd:10.2}]}),null);
});

test('a duration-derived index cannot size an unbounded array',()=>{
	const video={duration:0.02,firstPts:1e9,videoEnd:12.04,audioEnd:12.04};
	// Before the bound this reached Array.from({length:5e8}).
	assert.equal(vodCopyTailPlan({step:2,sourceVideoEnd:12.04,segments:[video]}),null);
	assert.equal(vodCopyTailPlan({step:2,sourceVideoEnd:12.04,segments:[{...video,firstPts:1e300}]}),null);
	// A million one-second segments is also beyond the 24 h ceiling. The length
	// is rejected before the list is mapped, so a sparse array is enough.
	assert.equal(vodCopyTailPlan({step:1,sourceVideoEnd:86400,segments:new Array(1000001)}),null);
});

test('the copy plan cache key identifies the full source',()=>{
	const audio={index:2,codec_name:'aac'};
	const base={type:'movie',uuid:'u1',account:1,streamId:10};
	const key=vodCopyPlanKey(base,'mpegts',audio);
	assert.ok(key);
	// Stable for the same source.
	assert.equal(vodCopyPlanKey({...base},'mpegts',{...audio}),key);
	// Every identifying part changes the key.
	assert.notEqual(vodCopyPlanKey({...base,uuid:'u2'},'mpegts',audio),key);
	assert.notEqual(vodCopyPlanKey({...base,account:2},'mpegts',audio),key);
	assert.notEqual(vodCopyPlanKey({...base,streamId:11},'mpegts',audio),key);
	assert.notEqual(vodCopyPlanKey({...base},'matroska',audio),key);
	assert.notEqual(vodCopyPlanKey({...base},'mpegts',{index:3,codec_name:'aac'}),key);
	assert.notEqual(vodCopyPlanKey({...base},'mpegts',{index:2,codec_name:'ac3'}),key);
	assert.notEqual(vodCopyPlanKey({...base},'mpegts',null),key);
	// Recordings carry neither a uuid nor a route: the recording id must still
	// separate two different recordings.
	const first=vodCopyPlanKey({type:'recording',id:41},'mpegts',audio);
	const second=vodCopyPlanKey({type:'recording',id:42},'mpegts',audio);
	assert.ok(first&&second);
	assert.notEqual(first,second);
	// Local Jellyfin routes are identified by their route.
	assert.notEqual(
		vodCopyPlanKey({type:'local',route:'/Videos/1/stream?Static=true&MediaSourceId=a'},'mp4',audio),
		vodCopyPlanKey({type:'local',route:'/Videos/2/stream?Static=true&MediaSourceId=b'},'mp4',audio));
	// An incomplete identity yields no key, so no cached plan is consulted or
	// stored and the source is probed again.
	assert.equal(vodCopyPlanKey({type:'recording'},'mpegts',audio),'');
	assert.equal(vodCopyPlanKey({type:'local'},'mpegts',audio),'');
	assert.equal(vodCopyPlanKey({type:'movie'},'mpegts',audio),'');
	assert.equal(vodCopyPlanKey({route:'/Videos/1/stream'},'mpegts',audio),'');
	assert.equal(vodCopyPlanKey({type:'movie',uuid:'u1',account:1,streamId:10},'',audio),'');
});

function deferred(){
	let resolve;
	const promise=new Promise(r=>{resolve=r;});
	return {promise,resolve};
}

function overrunJob(child,generation,overrides={}){
	return {stopped:false,directory:'C:/tmp/tellybox-vod-test',copyMode:false,
		windowStart:0,windowEnd:1,generation,encoderStartedAt:500,
		child,start:0,overrunChecking:false,...overrides};
}

test('an overrun scan that loses the producer to a seek never detaches the new child',async()=>{
	const barrier=deferred();
	const io={readdir:()=>barrier.promise.then(()=>['segment000000002.ts']),stat:async()=>({mtimeMs:1000})};
	const a={exitCode:null,signalCode:null,__vodGeneration:1};
	const b={exitCode:null,signalCode:null,__vodGeneration:2};
	const job=overrunJob(a,1);
	let kills=0;
	const guarded=vodOverrunGuard(job,io,{kill:async()=>{kills+=1;job.child=null;job.start=-1;}});
	// The scan is blocked in readdir. A seek replaces the producer: killEncoder
	// nulls A, encode publishes generation 2 and spawns B.
	job.generation=2;job.child=b;job.start=5;job.windowStart=5;job.windowEnd=6;
	barrier.resolve();
	assert.equal(await guarded,false);
	assert.equal(kills,0,'a stale scan must not kill anything');
	assert.equal(job.child,b,'the new producer must still be published');
	assert.equal(job.start,5,'the new window must not be clobbered');
	assert.equal(job.windowStart,5);
	assert.equal(job.overrunChecking,false,'the re-entrancy flag must be released');
});

test('an overrun scan that loses the producer while stat is in flight also returns',async()=>{
	const barrier=deferred();
	const io={readdir:async()=>['segment000000002.ts'],stat:()=>barrier.promise.then(()=>({mtimeMs:1000}))};
	const a={exitCode:null,signalCode:null,__vodGeneration:4};
	const b={exitCode:null,signalCode:null,__vodGeneration:5};
	const job=overrunJob(a,4);
	let kills=0;
	const guarded=vodOverrunGuard(job,io,{kill:async()=>{kills+=1;}});
	// The scan has read the directory and is now blocked in stat.
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(job.overrunChecking,true,'the scan must still be in flight');
	job.generation=5;job.child=b;job.start=9;
	barrier.resolve();
	assert.equal(await guarded,false);
	assert.equal(kills,0);
	assert.equal(job.child,b);
	assert.equal(job.start,9);
});

test('a genuine overrun stops the child through the killer and waits for its close',async()=>{
	const barrier=deferred();
	const io={readdir:()=>barrier.promise.then(()=>['segment000000009.ts']),stat:async()=>({mtimeMs:1000})};
	const child={exitCode:null,signalCode:null,__vodGeneration:3};
	const job=overrunJob(child,3);
	const killBarrier=deferred();
	let killStarted=false,closed=false,settled=false,killArgument=null;
	const guarded=vodOverrunGuard(job,io,{kill:argument=>{
		killStarted=true;killArgument=argument;
		// Mirrors killEncoder: the child is detached first, then its close is
		// awaited before the guard may resolve.
		job.child=null;job.start=-1;
		return killBarrier.promise.then(()=>{closed=true;});
	}}).then(value=>{settled=true;return value;});
	barrier.resolve();
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(killStarted,true,'the guard must stop the overrunning producer');
	assert.deepEqual(killArgument,{child,generation:3},'the kill must carry the scanned producer identity');
	assert.equal(settled,false,'the guard must not resolve before the child closed');
	killBarrier.resolve();
	assert.equal(await guarded,true);
	assert.equal(closed,true);
	assert.equal(job.child,null);
	assert.equal(job.start,-1);
	assert.equal(child.killed,undefined,'the guard itself must not detach the child');
});
