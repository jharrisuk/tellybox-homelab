import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// A pending preparation is not a screen anyone is watching. The refusal must say
// so, a real second stream must name the device, and a dropped request must not
// keep the account blocked.

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}

test('screen refusals distinguish a preparation from a real second screen',{timeout:30000},async t=>{
	const directory=mkdtempSync(path.join(os.tmpdir(),'session-preparing-')),servers=[];
	const showId='1'.repeat(32),slowId='2'.repeat(32),now=Date.now();
	t.after(()=>{rmSync(directory,{recursive:true,force:true});for(const server of servers){server.closeAllConnections();server.close();}});
	const listen=async handler=>{const server=http.createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));servers.push(server);return server;};

	const showGate=deferred(),showArrived=deferred(),slowGate=deferred(),slowArrived=deferred();
	const upstream=await listen(async (req,res)=>{
		try{
			const item=req.url.match(/^\/Users\/[^/]+\/Items\/([a-f0-9]+)/);
			if(item){
				if(item[1]===slowId){slowArrived.resolve();await slowGate.promise;res.writeHead(500,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'fixture failure'}));}
				if(item[1]===showId){showArrived.resolve();await showGate.promise;}
				return res.end(JSON.stringify({Id:item[1],Name:'Fixture',Type:'Movie',RunTimeTicks:600000000,MediaSources:[{Id:'source'}]}));
			}
			if(req.url.includes('/PlaybackInfo')){
				const id=req.url.match(/\/Items\/([a-f0-9-]+)\/PlaybackInfo/)?.[1]||showId;
				return res.end(JSON.stringify({PlaySessionId:'fixture',MediaSources:[{Id:'source',Container:'mp4',TranscodingUrl:`/Videos/${id}/master.m3u8`,MediaStreams:[]}]}));
			}
			if(req.url.endsWith('master.m3u8'))return res.setHeader('Content-Type','application/vnd.apple.mpegurl'),res.end('#EXTM3U\n#EXTINF:6,\nfirst.ts\n');
			if(req.url.endsWith('first.ts')){res.setHeader('Content-Type','video/mp2t');return res.end('first-segment');}
			res.writeHead(204);res.end();
		}catch{res.destroy();}
	});
	const local=await listen(),remote=await listen();
	Object.assign(process.env,{NODE_ENV:'test',PORT:String(local.address().port),AUTH_DIR:directory,DATA_DIR:directory,
		JELLYFIN_URL:`http://127.0.0.1:${upstream.address().port}`,DISPATCHARR_URL:`http://127.0.0.1:${upstream.address().port}`,
		LOCAL_HOSTS:'127.0.0.1',LOCAL_NETWORKS:'127.0.0.0/8',PUBLIC_ORIGIN:'https://remote.test'});
	writeFileSync(path.join(directory,'connection.json'),JSON.stringify({userId:'test',token:'fixture-only'}));
	(await import('./enabled-fixture.mjs')).enableIntegrations();
	const {app}=await import('../server.mjs');
	local.on('request',app);remote.on('request',app);
	const base=side=>`http://127.0.0.1:${(side==='local'?local:remote).address().port}`;
	const request=(side,route,body,token,signal)=>fetch(base(side)+route,{method:body===undefined&&!signal?'GET':'POST',
		headers:{'Content-Type':'application/json',Origin:base(side),...(token?{Authorization:'Bearer '+token}:{})},
		body:body===undefined?undefined:JSON.stringify(body),...(signal?{signal}:{})});

	const device=await(await request('local','/api/apps/enroll',{name:'Living room TV'})).json();
	assert.ok(device.token);
	assert.equal(device.name,'Living room TV');
	const capped=await request('local','/api/account-limits/device:'+device.id,{minutes:0,downloads:true,maxSessions:1});
	assert.equal(capped.status,200,await capped.text());

	// 1. One preparation in flight. A second request is told to retry, not to
	// stop playback on a screen that does not exist.
	const preparing=request('remote','/api/play',{id:showId},device.token);
	await showArrived.promise;
	const during=await request('remote','/api/play',{id:showId},device.token);
	assert.equal(during.status,409);
	assert.equal(during.headers.get('retry-after'),'3');
	assert.deepEqual(await during.json(),{
		error:'This account is starting a stream on another screen. Try again in a moment.',
		code:'SESSION_PREPARING',retry:true,retryAfter:3
	});

	showGate.resolve();
	const accepted=await preparing;
	if(accepted.status!==200)assert.fail(await accepted.text());
	const play=await accepted.json();
	assert.ok(play.session);

	// Mark the session as genuinely started by pulling one media segment.
	const playlist=await(await request('remote',play.url,undefined,device.token)).text();
	const segment=playlist.split('\n').find(line=>line&&!line.startsWith('#'));
	assert.ok(segment);
	assert.equal((await request('remote',segment,undefined,device.token)).status,200);

	// 2. A real started screen is named in the refusal.
	const started=await request('remote','/api/play',{id:showId},device.token);
	assert.equal(started.status,429);
	assert.equal(started.headers.get('retry-after'),'5');
	assert.deepEqual(await started.json(),{
		error:'This account is already watching on Living room TV. Stop playback there before starting here.',
		code:'SESSION_LIMIT',retry:true,retryAfter:5,device:'Living room TV'
	});

	assert.equal((await request('remote','/api/sessions/'+play.session,{action:'stop'},device.token)).status,204);
	assert.equal((await(await request('remote','/api/viewing-status',undefined,device.token)).json()).activeSessions,0);

	// 3. A dropped preparation releases its pending reservation without waiting
	// for the sweep or the two-minute cap. The failed source settles afterwards.
	const controller=new AbortController();
	const dropped=request('remote','/api/play',{id:slowId},device.token,controller.signal).catch(()=>null);
	await slowArrived.promise;
	controller.abort();
	await wait(200);
	const afterDrop=await request('remote','/api/play',{id:showId},device.token);
	assert.equal(afterDrop.status,200,'a disconnected preparation must not block the next request');
	const resumed=await afterDrop.json();
	await request('remote','/api/sessions/'+resumed.session,{action:'stop'},device.token);
	slowGate.resolve();
	await dropped;
	await wait(100);
	const leaked=await(await request('remote','/api/viewing-status',undefined,device.token)).json();
	assert.equal(leaked.activeSessions,0,'a failed preparation must not leave a screen behind');
});
