import test from 'node:test';
import assert from 'node:assert/strict';
import { loadVodSourceCandidates, orderProviderSources, shouldFailoverVod, startVodSources } from '../vod-library.mjs';

const uuid='11111111-1111-1111-1111-111111111111';
const movieRaw={type:'Movie',id:41,data:{uuid}};
const episodeRaw={type:'Episode',id:42,data:{uuid}};
const record=(id,name,priority,streamId,accountId,active=true)=>({
	id,
	m3u_account:{id:accountId,name,priority,is_active:active},
	stream_id:streamId
});

test('provider source candidates keep Dispatcharr order, dedupe relations and end with the UUID fallback',()=>{
	const records=[
		record(20,'Provider A',5,'a5',17),
		record(3,'Provider B',20,'b20',3),
		record(4,'Provider B',20,'b20',3),
		record(99,'Disabled',99,'disabled',9,false),
		record(98,'',100,'unnamed',8)
	];
	const sources=orderProviderSources(records,movieRaw);
	assert.equal(sources.length,3);
	assert.deepEqual(sources[0],{type:'movie',uuid,account:3,streamId:'b20',provider:'Provider B'});
	assert.deepEqual(sources[1],{type:'movie',uuid,account:17,streamId:'a5',provider:'Provider A'});
	assert.deepEqual(sources[2],{type:'movie',uuid,account:undefined,streamId:undefined,provider:'Provider B'});
	assert.notEqual(sources[0].provider,sources[1].provider,'priority order is preserved');
});

test('episode candidates pin the account and only add a numeric provider stream id',()=>{
	const records=[
		record(2,'Episode provider',10,'42',7),
		record(3,'Other episode provider',5,'not-numeric',8),
		record(4,'Episode provider',10,'42',7)
	];
	const sources=orderProviderSources(records,episodeRaw);
	assert.equal(sources.length,3);
	assert.deepEqual(sources[0],{type:'episode',uuid,account:7,streamId:42,provider:'Episode provider'});
	assert.deepEqual(sources[1],{type:'episode',uuid,account:8,provider:'Other episode provider'});
	assert.equal(Object.hasOwn(sources[1],'streamId'),false);
	assert.deepEqual(sources[2],{type:'episode',uuid,account:undefined,streamId:undefined,provider:'Episode provider'});
});

test('a failed provider lookup still yields the account-less UUID route',async()=>{
	const fallback=[{type:'movie',uuid,account:undefined,streamId:undefined,provider:'Dispatcharr'}];
	assert.deepEqual(await loadVodSourceCandidates(movieRaw,async()=>{throw Error('provider API offline');}),fallback);
	assert.deepEqual(await loadVodSourceCandidates(episodeRaw,async()=>null),[
		{type:'episode',uuid,account:undefined,streamId:undefined,provider:'Dispatcharr'}
	]);
	assert.deepEqual(orderProviderSources([],{type:'Series',data:{uuid}}),[]);
});

test('failover classification accepts provider/encoder failures and refuses compatibility, capability, auth and cancellation',()=>{
	assert.equal(shouldFailoverVod(Object.assign(Error('gateway'),{status:502})),true);
	assert.equal(shouldFailoverVod(Object.assign(Error('encoder'),{status:502,code:'VOD_ENCODER_HTTP_STATUS'})),true);
	assert.equal(shouldFailoverVod(Object.assign(Error('open'),{status:502,code:'VOD_ENCODER_INPUT_OPEN'})),true);
	assert.equal(shouldFailoverVod(Object.assign(Error('category'),{category:'input_open'})),true);
	assert.equal(shouldFailoverVod(Object.assign(Error('code'),{code:'timeout'})),true);
	assert.equal(shouldFailoverVod(Object.assign(Error('compat'),{status:409,code:'VOD_COMPATIBILITY_REQUIRED'})),false);
	assert.equal(shouldFailoverVod(Object.assign(Error('This title needs compatibility playback.'),{status:502})),false,'a wrapped 409 stays a compatibility retry');
	assert.equal(shouldFailoverVod(Object.assign(Error('conflict'),{status:409})),false);
	assert.equal(shouldFailoverVod(Object.assign(Error('auth'),{status:403})),false);
	assert.equal(shouldFailoverVod(Object.assign(Error('client'),{status:409,code:'RELAY_CLIENT_UNSUPPORTED'})),false);
	const cancelled=Object.assign(Error('cancelled'),{name:'AbortError'});
	assert.equal(shouldFailoverVod(cancelled),false);
});

test('a failed first provider starts the second and the winning source names the response and session provider',async()=>{
	const candidates=[
		{type:'movie',uuid,account:3,streamId:'b20',provider:'Provider B'},
		{type:'movie',uuid,account:17,streamId:'a5',provider:'Provider A'}
	];
	const attempts=[];
	const result=await startVodSources(candidates,async source=>{
		attempts.push(source.provider);
		if(source.provider==='Provider B')throw Object.assign(Error('provider gateway'),{status:502,code:'VOD_ENCODER_HTTP_STATUS'});
		return {method:'Transcode',provider:source.provider,stop:async()=>{}};
	});
	assert.deepEqual(attempts,['Provider B','Provider A']);
	assert.equal(result.source.provider,'Provider A');
	const response={provider:result.source.provider};
	const session={direct:result.direct};
	assert.equal(response.provider,'Provider A');
	assert.equal(session.direct.provider,'Provider A');
});

test('a 409 compatibility requirement stops the loop instead of switching providers',async()=>{
	let attempts=0;
	await assert.rejects(()=>startVodSources([
		{provider:'Provider B'},{provider:'Provider A'}
	],async()=>{
		attempts++;
		throw Object.assign(Error('This title needs compatibility playback.'),{status:409,code:'VOD_COMPATIBILITY_REQUIRED'});
	}),error=>error.code==='VOD_COMPATIBILITY_REQUIRED');
	assert.equal(attempts,1);
});

test('when every candidate fails the last provider error is thrown',async()=>{
	const first=Object.assign(Error('first provider'),{status:502,code:'VOD_ENCODER_INPUT_OPEN'});
	const last=Object.assign(Error('last provider'),{status:502,code:'VOD_ENCODER_HTTP_STATUS'});
	const seen=[];
	await assert.rejects(()=>startVodSources([{provider:'A'},{provider:'B'}],async source=>{
		seen.push(source.provider);
		throw source.provider==='A'?first:last;
	}),error=>error===last);
	assert.deepEqual(seen,['A','B']);
});

test('a partial direct object attached to a failed candidate is stopped before the retry',async()=>{
	let stopped=0,attempts=0;
	const partial={stop:async()=>{stopped++;}};
	const failure=Object.assign(Error('encoder died'),{status:502,code:'VOD_ENCODER_EXIT',direct:partial});
	const result=await startVodSources([{provider:'A'},{provider:'B'}],async source=>{
		attempts++;
		if(source.provider==='A')throw failure;
		return {provider:'B',stop:async()=>{}};
	});
	assert.equal(attempts,2);
	assert.equal(stopped,1);
	assert.equal(result.source.provider,'B');
});
