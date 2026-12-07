import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parsePlaylist,isNonstop,createDispatcharr} from '../dispatcharr.mjs';
import {parseEpg,xmltvTime,createDispatcharrGuide,channelView} from '../dispatcharr-guide.mjs';
import {mediaFile,encodingArgs,probeTargets,probeNeedsMore,livePreset} from '../dispatcharr-player.mjs';

const origin='http://dispatch.test:9191', a='11111111-1111-1111-1111-111111111111',b='22222222-2222-2222-2222-222222222222';
const channels=[{id:a,name:'BBC',number:'1',epgId:'bbc',nonstop:false},{id:b,name:'24/7 Show',number:'1000',epgId:'loop',nonstop:true}];
const now=Date.parse('2026-10-22T18:00:00Z');
const xml=text=>new Response(text).body;
test('the admin read allowlist accepts the M3U account route and rejects the old SPA path',async t=>{
	const dir=mkdtempSync(path.join(os.tmpdir(),'dispatch-read-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
	writeFileSync(path.join(dir,'dispatcharr.json'),JSON.stringify({key:'test-key'}));
	const calls=[];
	const client=createDispatcharr({file:path.join(dir,'dispatcharr.json'),origin,fetcher:async url=>{
		calls.push(String(url));
		return Response.json({results:[]});
	}});
	await client.read('/api/m3u/accounts/?page_size=200');
	assert.deepEqual(calls,[origin+'/api/m3u/accounts/?page_size=200']);
	await assert.rejects(client.read('/api/accounts/accounts/?page_size=200'),error=>error.status===400);
	assert.equal(calls.length,1);
});
test('channel browsing serves stale metadata immediately, coalesces refreshes and survives a restart', {timeout:2000}, async t=>{
	const dir=mkdtempSync(path.join(os.tmpdir(),'channel-cache-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
	const file=path.join(dir,'config.json');let time=now,calls=0,release;
	const gate=new Promise(resolve=>{release=resolve;});
	const playlist=name=>`#EXTM3U\n#EXTINF:-1 tvg-logo="https://external.test/secret?token=hidden" group-title="24/7 TV",${name}\n${origin}/proxy/ts/stream/${a}`;
	const client=createDispatcharr({file,origin,clock:()=>time,fetcher:async()=>{calls++;if(calls>1)await gate;return new Response(playlist(calls===1?'First':'Updated'));}});
	await client.channels();time+=61000;
	assert.equal((await client.channels())[0].name,'First');assert.equal((await client.channels())[0].name,'First');assert.equal(calls,2);
	release();assert.equal((await client.channels(true))[0].name,'Updated');assert.equal(calls,2);
	assert.equal((await client.channels(true))[0].logo,'');
	assert.doesNotMatch(readFileSync(file+'.channels-cache.json','utf8'),/secret|token|hidden|proxy\/ts/);
	const restored=createDispatcharr({file,origin,clock:()=>time,fetcher:async()=>{throw Error('offline');}});
	assert.equal((await restored.channels())[0].name,'Updated');
	time+=86400001;await assert.rejects(restored.channels(),/offline/);
});
test('a failed background playlist refresh retains the last list and bounds retries', async t=>{
	const dir=mkdtempSync(path.join(os.tmpdir(),'channel-retry-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));let time=now,calls=0;
	const client=createDispatcharr({file:path.join(dir,'config.json'),origin,clock:()=>time,fetcher:async()=>{if(++calls>1)throw Error('offline');return new Response(`#EXTM3U\n#EXTINF:-1 group-title="24/7",Channel\n${origin}/proxy/ts/stream/${a}`);}});
	await client.channels();time+=61000;assert.equal((await client.channels()).length,1);await new Promise(resolve=>setImmediate(resolve));
	assert.equal((await client.channels()).length,1);assert.equal(calls,2);time+=15001;await client.channels();assert.equal(calls,3);
});
test('playlist preserves quoted commas, numbers and groups, excludes other origins and repeated streams',()=>{
	const lines=['#EXTM3U',`#EXTINF:-1 tvg-name="One, Two" tvg-chno="1000" group-title="24/7, TV Series",One, Two`,origin+'/proxy/ts/stream/'+a,
		'#EXTINF:-1 tvg-chno="2" group-title="News",News',origin+'/proxy/ts/stream/'+b,
		'#EXTINF:-1,Duplicate',origin+'/proxy/ts/stream/'+a,'#EXTINF:-1,External','https://evil.test/proxy/ts/stream/'+b];
	const result=parsePlaylist(lines.join('\n'),origin);
	assert.equal(result.length,2);assert.equal(result[0].number,'2');assert.equal(result[1].name,'One, Two');assert.equal(result[1].nonstop,true);
	assert.equal(isNonstop('24/7 Movies'),true);assert.equal(isNonstop('Channel 2470'),false);
});
test('channel artwork always exposes the same-origin route and versions only a real cache path',()=>{
	const base={...channels[0],logo:'/api/channels/logos/42/cache/'};
	assert.equal(channelView(base).Artwork,'/api/dispatcharr/channels/'+a+'/image?v=42');
	// Anything that is not a same-origin cache path carries no version token;
	// the route then serves a generated tile instead of a broken image.
	for(const logo of ['','https://evil.test/logo.png','/api/channels/logos/42/cache/?token=secret','/api/channels/logos/42/other/','//evil.test/logo.png']) {
		assert.equal(channelView({...base,logo}).Artwork,'/api/dispatcharr/channels/'+a+'/image',logo);
	}
	const textOnly=channelView({...base,logo:''});
	assert.equal(textOnly.Name,'BBC');assert.equal(textOnly.ChannelNumber,'1');
	assert.equal(textOnly.Artwork,'/api/dispatcharr/channels/'+a+'/image');
	assert.equal(channelView(channels[0]).Artwork,'/api/dispatcharr/channels/'+a+'/image');
});

test('distinct news channels keep their own provider logo identity',()=>{
	const bbc={...channels[0],name:'BBC NEWS',number:'300',logo:'/api/channels/logos/221/cache/'};
	const gb={...channels[1],name:'GB NEWS',number:'303',logo:'/api/channels/logos/224/cache/'};
	assert.equal(channelView(bbc).Artwork,'/api/dispatcharr/channels/'+a+'/image?v=221');
	assert.equal(channelView(gb).Artwork,'/api/dispatcharr/channels/'+b+'/image?v=224');
	assert.notEqual(channelView(bbc).Artwork,channelView(gb).Artwork);
	const parsed=parsePlaylist(['#EXTM3U',
		`#EXTINF:-1 tvg-chno="300" tvg-logo="${origin}/api/channels/logos/221/cache/" group-title="UK News",BBC NEWS`,origin+'/proxy/ts/stream/'+a,
		`#EXTINF:-1 tvg-chno="303" tvg-logo="${origin}/api/channels/logos/224/cache/" group-title="UK News",GB NEWS`,origin+'/proxy/ts/stream/'+b].join('\n'),origin);
	assert.deepEqual(parsed.map(c=>[c.name,c.logo]),[['BBC NEWS',origin+'/api/channels/logos/221/cache/'],['GB NEWS',origin+'/api/channels/logos/224/cache/']]);
});

test('XMLTV offsets survive UK summer time, winter time and invalid calendar values',()=>{
	assert.equal(xmltvTime('20261022190000 +0100'),now);
	assert.equal(xmltvTime('20261022180000 +0000'),now);
	assert.equal(xmltvTime('20261022130000 -0500'),now);
	assert.ok(Number.isNaN(xmltvTime('20260230180000 +0000')));
	assert.ok(Number.isNaN(xmltvTime('20261022250000 +0000')));
});
test('guide uses exact channel IDs, decodes text, excludes 24/7, duplicates, expired and invalid listings',async()=>{
	const p=(id,title,start='20261022190000 +0100',stop='20261022200000 +0100')=>`<programme channel="${id}" start="${start}" stop="${stop}"><title>${title}</title><desc>News &amp; weather</desc></programme>`;
	const result=await parseEpg(xml('<tv>'+p('bbc','A &amp; B')+p('bbc','A &amp; B')+p('loop','Loop')+p('other','Other')+p('bbc','Expired','20261022160000 +0100','20261022170000 +0100')+p('bbc','Invalid','oops')+'</tv>'),channels,now);
	assert.equal(result.channels.length,1);assert.equal(result.channels[0].programmes.length,1);assert.equal(result.channels[0].programmes[0].Name,'A & B');assert.equal(result.current,1);assert.equal(result.invalid,1);
});
test('overlapping schedules are flagged instead of displayed as a confident match; DTDs rejected',async()=>{
	const result=await parseEpg(xml('<tv><programme channel="bbc" start="20261022180000 +0000" stop="20261022190000 +0000"><title>A</title></programme><programme channel="bbc" start="20261022183000 +0000" stop="20261022200000 +0000"><title>B</title></programme></tv>'),channels,now);
	assert.equal(result.conflicts,2);assert.equal(result.channels[0].programmes.length,0);
	await assert.rejects(()=>parseEpg(xml('<!DOCTYPE tv SYSTEM "file:///etc/passwd"><tv/>'),channels,now));
});
test('the guide forward horizon follows the requested window',async()=>{
	const start=now+5*86400000,end=start+3600000;
	const stamp=ms=>{const d=new Date(ms),p=v=>String(v).padStart(2,'0');return `${d.getUTCFullYear()}${p(d.getUTCMonth()+1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0000`;};
	const build=()=>xml('<tv><programme channel="bbc" start="'+stamp(start)+'" stop="'+stamp(end)+'"><title>Later</title></programme></tv>');
	const count=data=>data.channels.reduce((total,channel)=>total+channel.programmes.length,0);
	assert.equal(count(await parseEpg(build(),channels,now)),0,'the default window stops at one day');
	assert.equal(count(await parseEpg(build(),channels,now,8)),1,'an eight-day window keeps a five-day-ahead programme');
});
test('guide coalesces requests and keeps only unexpired listings after a refresh failure',async()=>{
	let count=0,clock=now,fail=false;
	const guide=createDispatcharrGuide({origin,channels:async()=>channels},async()=>{count++;if(fail)throw Error('offline');return new Response('<tv><programme channel="bbc" start="20261022180000 +0000" stop="20261022190000 +0000"><title>A</title></programme></tv>');},()=>clock);
	await Promise.all([guide(),guide()]);assert.equal(count,1);
	clock+=130000;fail=true;await guide();const stale=await guide(true);assert.equal(stale.stale,true);assert.equal(stale.channels[0].programmes.length,1);
	clock+=3600000;assert.equal((await guide()).channels[0].programmes.length,0);
});
test('identical schedules on distinct channels are flagged without silently guessing a corrected mapping',async()=>{
	const items=[channels[0],{id:b,name:'Different channel',number:'2',epgId:'other',nonstop:false}];
	let text='<tv>';
	for(const channel of ['bbc','other'])for(let i=0;i<3;i++)text+=`<programme channel="${channel}" start="20261022${18+i}0000 +0000" stop="20261022${19+i}0000 +0000"><title>Programme ${i}</title></programme>`;
	const data=await parseEpg(xml(text+'</tv>'),items,now);
	assert.deepEqual(data.sharedSchedules,[['BBC','Different channel']]);
	assert.ok(data.channels.every(c=>c.GuideWarning&&c.programmes.length===3));
});
test('connection credentials persist only after validation, and returned status never includes secrets',async t=>{
	const dir=mkdtempSync(path.join(os.tmpdir(),'dispatch-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
	let denied=false;
	const client=createDispatcharr({file:path.join(dir,'config.json'),origin,fetcher:async(url,options)=>{
		if(url.pathname.endsWith('/token/'))return Response.json({access:'temporary-secret',refresh:'refresh-secret'});
		if(denied)return new Response('provider-secret',{status:401});
		assert.ok(options.headers.Authorization);return Response.json({results:[]});
	}});
	await client.connect({username:'user',password:'not-stored'});
	assert.deepEqual(JSON.parse(readFileSync(path.join(dir,'config.json'),'utf8')),{refresh:'refresh-secret'});
	assert.equal(JSON.stringify(client.status()).includes('secret'),false);
	denied=true;await assert.rejects(()=>client.connect({key:'rejected'}),/not accepted/);
	assert.equal(JSON.parse(readFileSync(path.join(dir,'config.json'),'utf8')).refresh,'refresh-secret');
});
test('HLS resources cannot traverse directories; supported video remuxes and unsupported or oversized video converts',()=>{
	for(const file of ['../secret','/etc/passwd','segment0.ts?url=http://evil','index.m3u8/..'])assert.throws(()=>mediaFile(file));
	assert.equal(mediaFile('segment000000001.ts'),'segment000000001.ts');
	assert.equal(encodingArgs({codec:'h264',bitrate:4000000,quality:8000000}).convert,false);
	assert.equal(encodingArgs({codec:'hevc',quality:8000000}).convert,true);
	assert.equal(encodingArgs({codec:'h264',bitrate:12000000,quality:4000000}).convert,true);
});

test('live capabilities can copy only a bounded compatible source and default to ultrafast',()=>{
	const caps={videoCodecs:['h264'],audioCodecs:['aac'],maxWidth:1920,maxHeight:1080,maxBitrate:8000000,hevcMain10:false,hls:true,mpegTs:true};
	const h264=encodingArgs({codec:'h264',pixelFormat:'yuv420p',width:1920,height:1080,bitrate:4000000,quality:8000000,capabilities:caps});
	assert.equal(h264.convert,false);
	assert.equal(h264.args[h264.args.indexOf('-c:v')+1],'copy');
	assert.equal(livePreset('superfast'),'superfast');
	assert.equal(livePreset('invalid'),'ultrafast');
	const converted=encodingArgs({codec:'hevc',pixelFormat:'yuv420p10le',width:1920,height:1080,bitrate:4000000,quality:8000000,capabilities:caps});
	assert.equal(converted.convert,true);
	assert.equal(converted.args[converted.args.indexOf('-preset')+1],'ultrafast');
	assert.equal(converted.args[converted.args.indexOf('-threads')+1],'2');
	const main10={...caps,videoCodecs:['hevc'],hevcMain10:true,maxWidth:3840,maxHeight:2160,maxBitrate:80000000,
		hevcMaxWidth:3840,hevcMaxHeight:2160,hevcMaxBitrate:80000000,hevcMaxFps:60,hevcMaxLevel:120,
		hevcProfiles:['main','main10'],hevcPixelFormats:['yuv420p','yuv420p10le'],hevcEvidence:true};
	assert.equal(encodingArgs({codec:'hevc',profile:'Main 10',level:120,pixelFormat:'yuv420p10le',width:1920,height:1080,frameRate:'25/1',bitrate:4000000,quality:8000000,capabilities:main10}).convert,false);
	assert.equal(encodingArgs({codec:'h264',pixelFormat:'yuv420p',bitrate:4000000,quality:8000000}).convert,false,'older clients keep the legacy H.264 copy path');
	assert.equal(encodingArgs({codec:'h264',pixelFormat:'yuv420p',bitrate:4000000,quality:8000000,capabilities:null}).convert,true,'invalid metadata fails closed');
});
test('probe warms with 256 KiB and only escalates to 512 KiB when needed',()=>{
	assert.deepEqual(probeTargets(),[262144,524288]);
	assert.equal(probeNeedsMore({streams:[{codec_type:'video'}]}),true);
	assert.equal(probeNeedsMore({streams:[{codec_type:'video'},{codec_type:'audio'},{codec_type:'subtitle'}]}),false);
	assert.equal(probeNeedsMore({streams:[]}),true);
});

test('expired sign-in is reported without repeated upstream refresh attempts; API key reconnect restores catalogue',async t=>{
	const dir=mkdtempSync(path.join(os.tmpdir(),'dispatch-expired-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
	const file=path.join(dir,'config.json'),refresh='synthetic.'+Buffer.from(JSON.stringify({exp:now/1000-1})).toString('base64url')+'.secret';
	writeFileSync(file,JSON.stringify({refresh}));let calls=0;
	const client=createDispatcharr({file,origin,clock:()=>now,fetcher:async(url,options)=>{calls++;assert.equal(options.headers['X-API-Key'],'test-key');return Response.json({results:[{id:1}]});}});
	assert.equal(client.status().needsReconnect,true);assert.equal(client.status().connected,true);assert.equal(JSON.stringify(client.status()).includes('secret'),false);
	for(let i=0;i<2;i++)await assert.rejects(client.api('/api/vod/movies/'),/sign-in has expired/);
	assert.equal(calls,0);
	const status=await client.connect({key:'test-key'});assert.equal(status.authMode,'api-key');assert.equal(status.needsReconnect,false);assert.equal(status.expiresAt,null);
	assert.equal((await client.api('/api/vod/movies/')).results[0].id,1);assert.equal(calls,2);
});

test('revoked refresh gives an actionable safe error, while valid concurrent refreshes coalesce and persist rotation',async t=>{
	const dir=mkdtempSync(path.join(os.tmpdir(),'dispatch-renew-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
	const file=path.join(dir,'config.json');writeFileSync(file,JSON.stringify({refresh:'old-refresh'}));let denied=true,refreshes=0;
	const client=createDispatcharr({file,origin,fetcher:async(url,options)=>{
		if(url.pathname.endsWith('/refresh/')){refreshes++;return denied?new Response('private upstream body',{status:401}):Response.json({access:'new-access',refresh:'new-refresh'});}
		assert.equal(options.headers.Authorization,'Bearer new-access');return Response.json({results:[]});
	}});
	await assert.rejects(client.api('/api/vod/movies/'),error=>error.status===503&&/personal API key/.test(error.message)&&!error.message.includes('private'));
	assert.equal(refreshes,1);denied=false;
	await Promise.all([client.api('/api/vod/movies/'),client.api('/api/vod/series/')]);assert.equal(refreshes,2);
	assert.equal(JSON.parse(readFileSync(file,'utf8')).refresh,'new-refresh');
});
