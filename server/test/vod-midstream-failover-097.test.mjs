import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { createVodSourceFailures, vodSourceKey } from '../vod-library.mjs';
import { vodStallMs } from '../vod-player.mjs?real';

// The real player needs ffmpeg. This route test swaps only the player factory
// with a scripted direct object so a segment read can fail exactly like a
// stalled producer while prepareVod, the stream route and the failover memory
// stay real.
const playerHref=pathToFileURL(fileURLToPath(new URL('../vod-player.mjs',import.meta.url))).href;
registerHooks({
	load(url,context,nextLoad){
		if(url===playerHref)return {format:'module',source:`export function createVodPlayer(){
			return {start:async source=>globalThis.__tellyboxVod097.start(source)};
		}`,shortCircuit:true};
		return nextLoad(url,context);
	}
});

test('the stall budget is bounded and defaults to fifteen seconds',()=>{
	assert.equal(vodStallMs(''),15000);
	assert.equal(vodStallMs(),15000);
	assert.equal(vodStallMs('5000'),10000);
	assert.equal(vodStallMs('30000'),30000);
	assert.equal(vodStallMs('90000'),60000);
});

test('a failed source is remembered per owner and expires after five minutes',()=>{
	let now=1000;
	const failures=createVodSourceFailures({clock:()=>now});
	const first={type:'movie',uuid:'a'.repeat(36),account:3,streamId:'a20'};
	const second={type:'movie',uuid:'a'.repeat(36),account:17,streamId:'b5'};
	assert.equal(failures.mark('owner-a','dispatch-movie-1',first),1);
	assert.deepEqual(failures.filter('owner-a','dispatch-movie-1',[first,second]),[second]);
	assert.deepEqual(failures.filter('owner-b','dispatch-movie-1',[first,second]),[first,second],'another owner still has every source');
	assert.equal(failures.hasKey('owner-a','dispatch-movie-1',vodSourceKey(first)),true);
	failures.remember('owner-b','dispatch-movie-1',second);
	assert.equal(failures.markLast('owner-b','dispatch-movie-1'),1,'the remembered relay source can be marked on retry');
	assert.equal(failures.hasKey('owner-b','dispatch-movie-1',vodSourceKey(second)),true);
	now+=5*60000;
	assert.deepEqual(failures.filter('owner-a','dispatch-movie-1',[first,second]),[first,second],'the failure expires');
	const bounded=createVodSourceFailures({clock:()=>now,maxEntries:2});
	for(const id of ['one','two','three'])bounded.mark('owner',id,first);
	assert.equal(bounded.count('owner','one'),0,'the oldest owner/item entry is evicted');
	assert.equal(bounded.count('owner','three'),1);
});

test('mid-stream VOD failover switches sources, exhausts them and resets on a fresh play',{timeout:60000},async t=>{
	const directory=mkdtempSync(path.join(os.tmpdir(),'vod-midstream-097-'));
	t.after(()=>rmSync(directory,{recursive:true,force:true}));
	const uuid='a'.repeat(36);
	const film={id:1,name:'Failover Film',uuid,type:'movie'};
	const relation=(id,accountId,name,priority,streamId)=>({id,m3u_account:{id:accountId,name,priority,is_active:true},stream_id:streamId});
	const upstream=express();
	upstream.get('/api/vod/movies/1/',(req,res)=>res.json(film));
	upstream.get('/api/vod/movies/',(req,res)=>res.json({results:[film]}));
	upstream.get('/api/vod/movies/1/providers/',(req,res)=>res.json([
		relation(20,3,'Provider A',20,'a20'),
		relation(21,17,'Provider B',5,'b5')
	]));
	const dispatcharr=upstream.listen(0,'127.0.0.1');await once(dispatcharr,'listening');
	const dispatcharrUrl='http://127.0.0.1:'+dispatcharr.address().port;
	writeFileSync(path.join(directory,'capabilities.json'),JSON.stringify({library:false,vod:true,relayMedia:false}));
	writeFileSync(path.join(directory,'dispatcharr.json'),JSON.stringify({key:'test-key'}));
	Object.assign(process.env,{NODE_ENV:'test',DATA_DIR:directory,AUTH_DIR:directory,DISPATCHARR_URL:dispatcharrUrl,
		PUBLIC_ORIGIN:'https://watch.example.test',LOCAL_HOSTS:'127.0.0.1',LOCAL_NETWORKS:'127.0.0.0/8'});
	const front=express(),server=front.listen(0,'127.0.0.1');await once(server,'listening');
	process.env.PORT=String(server.address().port);
	t.after(()=>{server.closeAllConnections?.();server.close();dispatcharr.closeAllConnections?.();dispatcharr.close();});

	const starts=[],stops=[],reads=[],readError=new Map();
	let sessionB,sessionFallback;
	const label=source=>source.account===3?'A':source.account===17?'B':'fallback';
	globalThis.__tellyboxVod097={start:async source=>{
		const name=label(source);
		starts.push(name);
		return {
			stop:async()=>{stops.push(name);},
			read:async file=>{
				reads.push({name,file});
				const error=readError.get(name);
				if(error)throw error;
				if(file.endsWith('.m3u8'))return Buffer.from('#EXTM3U\n#EXT-X-ENDLIST\n');
				return Buffer.from('segment-data');
			},
			duration:100,method:'Transcode',videoCodec:'h264',audioCodec:'aac',subtitleIndex:-1,subtitles:[],audio:[],captionSources:null,
			producer:()=>({}),diagnostics:()=>''
		};
	}};
	front.use((await import('../server.mjs')).app);
	const base='http://127.0.0.1:'+server.address().port;
	const post=(route,body)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:base},body:JSON.stringify(body)});
	const stream=session=>fetch(base+`/stream/${session}/`+Buffer.from('segment000000000.ts').toString('base64url'));
	const stall=()=>Object.assign(Error('The provider stream stalled. Try playing again.'),{status:502,code:'VOD_PRODUCER_STALL'});
	const compatibility=()=>Object.assign(Error('This title needs compatibility playback.'),{status:409,code:'VOD_COMPATIBILITY_REQUIRED'});
	const id='dispatch-movie-1';

	await t.test('a stalled segment returns VOD_SOURCE_SWITCH and the retry starts the next source',async()=>{
		readError.set('A',stall());
		const first=await post('/api/play',{id,position:42000});
		assert.equal(first.status,200,await first.clone().text());
		const firstBody=await first.json();
		assert.deepEqual(starts,['A']);
		const switched=await stream(firstBody.session);
		assert.equal(switched.status,409,await switched.clone().text());
		assert.deepEqual(await switched.json(),{error:'Trying another source.',code:'VOD_SOURCE_SWITCH',retry:true,position:42,attempt:1,remaining:2});
		assert.ok(stops.includes('A'),'the failed direct session was stopped so the slot was released');
		const retry=await post('/api/play',{id,position:42000,sourceSwitch:true});
		assert.equal(retry.status,200,await retry.clone().text());
		const retryBody=await retry.json();
		sessionB=retryBody.session;
		assert.equal(retryBody.provider,'Provider B');
		assert.deepEqual(starts,['A','B'],'the retry started the next source and never retried A');
		const segment=await stream(retryBody.session);
		assert.equal(segment.status,200,await segment.clone().text());
		assert.equal(await segment.text(),'segment-data');
		assert.deepEqual(reads.filter(entry=>entry.name==='A').length,1);
	});

	await t.test('all failed sources return VOD_SOURCES_EXHAUSTED',async()=>{
		const before=starts.length;
		readError.set('B',stall());
		const bSwitch=await stream(sessionB);
		assert.equal(bSwitch.status,409);
		assert.deepEqual(await bSwitch.json(),{error:'Trying another source.',code:'VOD_SOURCE_SWITCH',retry:true,position:42,attempt:2,remaining:1});
		readError.set('fallback',stall());
		const fallbackPlay=await post('/api/play',{id,position:42000,sourceSwitch:true});
		assert.equal(fallbackPlay.status,200,await fallbackPlay.clone().text());
		const fallbackBody=await fallbackPlay.json();
		sessionFallback=fallbackBody.session;
		assert.deepEqual(starts.slice(before),['fallback']);
		const exhausted=await stream(sessionFallback);
		assert.equal(exhausted.status,409,await exhausted.clone().text());
		assert.deepEqual(await exhausted.json(),{error:'No other source is available for this title.',code:'VOD_SOURCES_EXHAUSTED',retry:false,position:42});
		const retry=await post('/api/play',{id,position:42000,sourceSwitch:true});
		assert.equal(retry.status,409,await retry.clone().text());
		assert.deepEqual(await retry.json(),{error:'No other source is available for this title.',code:'VOD_SOURCES_EXHAUSTED',retry:false,position:42});
		assert.equal(starts.length,before+1,'a retry cannot start any of the failed sources');
	});

	await t.test('a fresh play at position zero resets the failed set',async()=>{
		readError.clear();
		const fresh=await post('/api/play',{id,position:0});
		assert.equal(fresh.status,200,await fresh.clone().text());
		const body=await fresh.json();
		assert.equal(starts.at(-1),'A','a new play starts the first source again');
		assert.equal(body.provider,'Provider A');
	});

	await t.test('a compatibility 409 is never marked failed',async()=>{
		const before=starts.length;
		const active=await post('/api/play',{id,position:0});
		assert.equal(active.status,200,await active.clone().text());
		const session=(await active.json()).session;
		readError.set('A',compatibility());
		const compat=await stream(session);
		assert.equal(compat.status,409);
		assert.equal(compat.headers.get('x-tellybox-compatibility'),'required');
		assert.equal(await compat.text(),'Compatibility playback is required.');
		readError.clear();
		const retry=await post('/api/play',{id,position:42000});
		assert.equal(retry.status,200,await retry.clone().text());
		assert.equal(starts.length,before+2);
		assert.equal(starts.at(-1),'A','compatibility must not suppress the source');
	});
});
