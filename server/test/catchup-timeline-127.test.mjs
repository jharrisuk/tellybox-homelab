import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createCatchupPlayer,catchupManifest,planPrune} from '../catchup-player.mjs';

const ffmpeg=spawnSync('ffmpeg',['-version']).status===0&&spawnSync('ffprobe',['-version']).status===0;
const base=Date.parse('2026-11-20T20:00:00Z');
const channel={id:'01234567-0123-0123-0123-012345678901'};
const width=280,height=90,bits=14;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function run(command,args,options={}){
	const result=spawnSync(command,args,{maxBuffer:256*1024*1024,timeout:180000,stdio:['pipe','pipe','pipe'],...options});
	assert.equal(result.status,0,command+': '+(result.error||String(result.stderr).slice(0,400)));
	return result.stdout;
}

let cachedSource,sourceFile;
// A 900-second source whose luma encodes the content time (0.1 s units) in
// 14 vertical bits. Decoding one frame therefore proves which programme
// moment a segment really contains, not merely which PTS the muxer was told
// to write.
function source(){
	if(cachedSource)return cachedSource;
	const expression=`geq=lum='16+220*mod(floor(floor(T*10)/pow(2,floor(X*${bits}/W))),2)':cb=128:cr=128,format=yuv420p`;
	const buffer=run('ffmpeg',['-v','error','-f','lavfi','-i',`color=c=black:s=${width}x${height}:r=25`,
		'-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-vf',expression,
		'-c:v','libx264','-preset','ultrafast','-threads','2','-g','100','-keyint_min','100','-sc_threshold','0',
		'-crf','18','-c:a','aac','-b:a','64k','-t','900','-f','mpegts','pipe:1']);
	const info=JSON.parse(run('ffprobe',['-v','error','-show_streams','-of','json','pipe:0'],{input:buffer}));
	const video=info.streams.find(stream=>stream.codec_type==='video');
	cachedSource={buffer,start:Number(video.start_time)};
	return cachedSource;
}

async function decode(file){
	const raw=run('ffmpeg',['-v','error','-i',file,'-frames:v','1','-f','rawvideo','-pix_fmt','gray','pipe:1']);
	assert.equal(raw.length,width*height,'Decoded frame must be a full luma plane');
	let value=0;
	for(let bit=0;bit<bits;bit++){
		const x=Math.floor(width*(bit+0.5)/bits),y=Math.floor(height/2);
		if(raw[y*width+x]>128)value|=1<<bit;
	}
	return value/10;
}

function sourcePath(){
	if(!sourceFile){sourceFile=path.join(os.tmpdir(),'tellybox-timeline-source-'+process.pid+'.ts');writeFileSync(sourceFile,source().buffer);}
	return sourceFile;
}

function firstPts(file){
	const raw=run('ffprobe',['-v','error','-select_streams','v:0','-show_frames','-show_entries','frame=best_effort_timestamp_time','-read_intervals','%+0.2','-of','json',file]);
	const frames=JSON.parse(raw).frames||[];
	return Number(frames[0]?.best_effort_timestamp_time);
}

/**
 * A Dispatcharr-shaped provider: the returned slice starts `delta` seconds
 * before the requested minute and keeps a global PTS clock. `extraPts`
 * simulates the provider restarting its clock.
 */
function provider({delta=()=>0,extraPts=()=>0,lengthMinutes=6,lengthFor=()=>null,cache=new Map()}={}){
	return async (id,start,minutes)=>{
		const seconds=(Date.parse(start)-base)/1000;
		const key=seconds+':'+minutes;
		if(!cache.has(key)){
			const actual=seconds-delta(seconds);
			const requestedLength=lengthFor(seconds);
			const sliceSeconds=Number.isFinite(requestedLength)?requestedLength:Math.max(minutes,lengthMinutes)*60;
			const slice=run('ffmpeg',['-v','error','-ss',String(actual),'-i',sourcePath(),'-t',String(sliceSeconds),
				'-c','copy','-output_ts_offset',String(actual+extraPts(seconds)),'-f','mpegts','pipe:1']);
			cache.set(key,slice);
		}
		return {open:async()=>new Response(cache.get(key)),stop:async()=>{}};
	};
}

test('planPrune never deletes the unplayed window and evicts oldest first',()=>{
	const entries=Array.from({length:10},(_,index)=>({name:`segment${index}.ts`,index,bytes:10}));
	assert.deepEqual(planPrune(entries,5,4,100).map(entry=>entry.index),[0,1,2,3,4]);
	assert.deepEqual(planPrune(entries,0,100,100),[],'Every segment is unplayed: nothing may be pruned');
	assert.deepEqual(planPrune(entries,5,4,30).map(entry=>entry.index),[0,1,2,3,4],
		'Byte pressure may only evict played segments');
	for(const requested of [0,3,7]){
		const removed=planPrune(entries,requested,2,10);
		assert.ok(removed.every(entry=>entry.index<requested),'Protected segments must never be returned');
	}
});

test('manifest uses measured EXTINF durations, a safe target and explicit resets',()=>{
	const item={StartDate:new Date(base).toISOString(),EndDate:new Date(base+10000).toISOString()};
	const durations=new Map([[0,3.92],[1,4.04],[2,1.98]]);
	const discontinuities=new Set([2]);
	const manifest=catchupManifest(item,base+20000,0,{durations,discontinuities,targetDuration:4});
	assert.match(manifest,/#EXTINF:3\.920,/);
	assert.match(manifest,/#EXTINF:4\.040,/);
	assert.match(manifest,/#EXTINF:1\.980,/);
	assert.match(manifest,/#EXT-X-TARGETDURATION:5\n/);
	assert.match(manifest,/#EXT-X-DISCONTINUITY-SEQUENCE:0/);
	assert.equal((manifest.match(/#EXT-X-DISCONTINUITY\n/g)||[]).length,1,'Exactly one reset before segment 2');
	const marker=manifest.indexOf('#EXT-X-DISCONTINUITY\n');
	assert.ok(marker>=0&&marker<manifest.indexOf('segment000000002.ts'));
	const nominal=catchupManifest(item,base+20000,0);
	assert.match(nominal,/#EXTINF:4\.000,/,'An aligned archive keeps the nominal four-second estimate');
	assert.doesNotMatch(nominal,/#EXT-X-DISCONTINUITY/);
});

test('a provider that starts 1.2s early does not jump at the 300s boundary',{skip:!ffmpeg,timeout:300000},async()=>{
	const directory=await mkdtemp(path.join(os.tmpdir(),'tellybox-timeline-'));
	const windows=[];
	const service=createCatchupPlayer({paceInput:false,clock:()=>base+1000000,onWindow:record=>windows.push(record),
		openArchive:provider({delta:seconds=>seconds===300?1.2:(seconds===0?0:0.8)})});
	let session;
	try{
		source();sourcePath();
		session=await service.start(channel,{StartDate:new Date(base).toISOString(),EndDate:new Date(base+900000).toISOString()});
		const saved=new Map();
		for(let n=0;n<=80;n++){
			const bytes=await session.read('segment'+String(n).padStart(9,'0')+'.ts');
			if([0,74,75,79,80].includes(n)){
				const file=path.join(directory,'segment'+n+'.ts');
				await writeFile(file,bytes);saved.set(n,file);
			}
		}
		const times={};
		for(const [n,file] of saved)times[n]=await decode(file);
		assert.ok(Math.abs(times[0]-0)<.2,'Segment zero content starts at programme zero: '+times[0]);
		assert.ok(Math.abs(times[74]-296)<.25,'Last segment of window one: '+times[74]);
		assert.ok(Math.abs(times[75]-300)<.25,'First segment of window two must be continuous: '+times[75]);
		assert.ok(Math.abs(times[80]-320)<.25,'Window two content stays aligned: '+times[80]);
		assert.ok(Math.abs(firstPts(saved.get(75))-firstPts(saved.get(74))-4)<.3,'Segment PTS must advance by one segment');
		const manifest=(await session.read('index.m3u8')).toString();
		const durations=[...manifest.matchAll(/#EXTINF:([0-9.]+),/g)].map(match=>Number(match[1]));
		const cumulative=durations.slice(0,75).reduce((sum,duration)=>sum+duration,0);
		assert.ok(Math.abs(cumulative-300)<.25,'Playlist cumulative time must match real content: '+cumulative);
		assert.doesNotMatch(manifest,/#EXT-X-DISCONTINUITY/,'A continuous window needs no reset');
		for(let wait=0;wait<300&&!windows.some(record=>record.reason==='prefetch'&&record.segment===75);wait++)await sleep(100);
		assert.ok(windows.some(record=>record.reason==='prefetch'&&record.segment===75),'The boundary must be pre-encoded');
		assert.ok(!windows.some(record=>record.reason==='cache-miss'&&record.segment<=80),'Normal playback must not cache-miss');
	}finally{await session?.stop();await rm(directory,{recursive:true,force:true});}
});

test('a provider that starts 1.2s late recovers from the earlier minute without a jump',{skip:!ffmpeg,timeout:300000},async()=>{
	const directory=await mkdtemp(path.join(os.tmpdir(),'tellybox-timeline-late-'));
	const opens=[];
	const providerAt=provider({delta:seconds=>seconds===300?-1.2:0});
	const service=createCatchupPlayer({paceInput:false,clock:()=>base+1000000,onWindow:()=>{},
		openArchive:async(...args)=>{opens.push((Date.parse(args[1])-base)/1000);return providerAt(...args);}});
	let session;
	try{
		source();sourcePath();
		session=await service.start(channel,{StartDate:new Date(base).toISOString(),EndDate:new Date(base+900000).toISOString()});
		let boundary;
		for(let n=0;n<=76;n++){
			const bytes=await session.read('segment'+String(n).padStart(9,'0')+'.ts');
			if(n===75){const file=path.join(directory,'segment75.ts');await writeFile(file,bytes);boundary=await decode(file);}
		}
		assert.ok(Math.abs(boundary-300)<.25,'A late window must be recovered from the earlier minute: '+boundary);
		assert.ok(opens.includes(240),'The provider must be reopened at the earlier containing minute');
		const manifest=(await session.read('index.m3u8')).toString();
		assert.doesNotMatch(manifest,/#EXT-X-DISCONTINUITY/,'Recovering an earlier minute is continuous, not a reset');
	}finally{await session?.stop();await rm(directory,{recursive:true,force:true});}
});

test('a short provider slice continues at the real content end, not n*4',{skip:!ffmpeg,timeout:300000},async()=>{
	const directory=await mkdtemp(path.join(os.tmpdir(),'tellybox-timeline-short-window-'));
	const service=createCatchupPlayer({paceInput:false,clock:()=>base+1000000,onWindow:()=>{},
		openArchive:provider({lengthFor:seconds=>seconds===0?297.2:null})});
	let session;
	try{
		source();sourcePath();
		session=await service.start(channel,{StartDate:new Date(base).toISOString(),EndDate:new Date(base+900000).toISOString()});
		let boundary;
		for(let n=0;n<=75;n++){
			const bytes=await session.read('segment'+String(n).padStart(9,'0')+'.ts');
			if(n===75){const file=path.join(directory,'segment75.ts');await writeFile(file,bytes);boundary=await decode(file);}
		}
		const manifest=(await session.read('index.m3u8')).toString();
		const durations=[...manifest.matchAll(/#EXTINF:([0-9.]+),/g)].map(match=>Number(match[1]));
		const cumulative=durations.slice(0,75).reduce((sum,duration)=>sum+duration,0);
		assert.ok(Math.abs(boundary-297.2)<.3,'The next window must start at the real content end: '+boundary);
		assert.ok(Math.abs(cumulative-297.2)<.3,'The playlist must report the same real content end: '+cumulative);
	}finally{await session?.stop();await rm(directory,{recursive:true,force:true});}
});

test('a first window that starts late keeps a constant offset but no boundary jump',{skip:!ffmpeg,timeout:300000},async()=>{
	const directory=await mkdtemp(path.join(os.tmpdir(),'tellybox-timeline-late-first-'));
	const service=createCatchupPlayer({paceInput:false,clock:()=>base+1000000,onWindow:()=>{},
		openArchive:provider({delta:seconds=>seconds===0?-1.2:0})});
	let session;
	try{
		source();sourcePath();
		session=await service.start(channel,{StartDate:new Date(base).toISOString(),EndDate:new Date(base+900000).toISOString()});
		const times={};
		for(const n of [0,1,74,75]){
			const bytes=await session.read('segment'+String(n).padStart(9,'0')+'.ts');
			const file=path.join(directory,'segment'+n+'.ts');await writeFile(file,bytes);times[n]=await decode(file);
		}
		assert.ok(times[0]>=.5,'The first window carries a non-zero constant offset: '+times[0]);
		assert.ok(Math.abs(times[1]-times[0]-4)<.25,'Content must advance one segment, not jump: '+times[1]);
		assert.ok(Math.abs(times[74]-(times[0]+296))<.25,'Window one stays on the constant offset: '+times[74]);
		assert.ok(Math.abs(times[75]-times[74]-4)<.25,'The window boundary must be continuous: '+times[75]);
		assert.ok(Math.abs(times[75]-(times[0]+300))<.25,'The offset stays constant across the boundary: '+times[75]);
		const manifest=(await session.read('index.m3u8')).toString();
		assert.doesNotMatch(manifest,/#EXT-X-DISCONTINUITY/,'A constant first-window offset needs no mid-programme reset');
	}finally{await session?.stop();await rm(directory,{recursive:true,force:true});}
});
test('the final short segment reports its real duration and no truncation',{skip:!ffmpeg,timeout:120000},async()=>{
	const directory=await mkdtemp(path.join(os.tmpdir(),'tellybox-timeline-short-'));
	let session;
	try{
		source();sourcePath();
		const item={StartDate:new Date(base).toISOString(),EndDate:new Date(base+10000).toISOString()};
		const service=createCatchupPlayer({paceInput:false,clock:()=>base+20000,onWindow:()=>{},
			openArchive:provider({lengthMinutes:1})});
		session=await service.start(channel,item);
		const seconds=[];
		for(let n=0;n<=2;n++){
			const bytes=await session.read('segment'+String(n).padStart(9,'0')+'.ts');
			const file=path.join(directory,'segment'+n+'.ts');await writeFile(file,bytes);
			const info=JSON.parse(run('ffprobe',['-v','error','-show_format','-of','json',file]));
			seconds.push(Number(info.format.duration));
		}
		const manifest=(await session.read('index.m3u8')).toString();
		const durations=[...manifest.matchAll(/#EXTINF:([0-9.]+),/g)].map(match=>Number(match[1]));
		assert.equal(durations.length,3,'A ten-second item has three segments');
		assert.ok(Math.abs(durations[2]-seconds[2])<.2,`Last EXTINF ${durations[2]} must match the real ${seconds[2]}`);
		assert.ok(Math.abs(durations.reduce((sum,duration)=>sum+duration,0)-10)<.25,'Playlist time must equal the item duration');
		assert.match(manifest,/#EXT-X-TARGETDURATION:[4-9]\n/);
	}finally{await session?.stop();await rm(directory,{recursive:true,force:true});}
});

test('a provider clock reset emits a discontinuity instead of a silent jump',{skip:!ffmpeg,timeout:240000},async()=>{
	const directory=await mkdtemp(path.join(os.tmpdir(),'tellybox-timeline-reset-'));
	const windows=[];
	const service=createCatchupPlayer({paceInput:false,clock:()=>base+1000000,onWindow:record=>windows.push(record),
		openArchive:provider({extraPts:seconds=>seconds>=200?10000:0})});
	let session;
	try{
		source();sourcePath();
		session=await service.start(channel,{StartDate:new Date(base).toISOString(),EndDate:new Date(base+900000).toISOString()});
		let boundary, afterReset;
		for(let n=0;n<=76;n++){
			const bytes=await session.read('segment'+String(n).padStart(9,'0')+'.ts');
			if(n>=75){
				const file=path.join(directory,'segment'+n+'.ts');await writeFile(file,bytes);
				const value=await decode(file);
				if(n===75)boundary=value;else afterReset=value;
			}
		}
		assert.ok(Math.abs(boundary-300)<.3,'After a reset the re-anchored content must be the requested moment: '+boundary);
		assert.ok(Math.abs(afterReset-304)<.3,'Post-reset content must advance continuously: '+afterReset);
		const manifest=(await session.read('index.m3u8')).toString();
		assert.match(manifest,/#EXT-X-DISCONTINUITY-SEQUENCE:0/,'A reset playlist must declare its sequence');
		const marker=manifest.indexOf('#EXT-X-DISCONTINUITY\n');
		assert.ok(marker>=0,'A provider clock reset must emit a discontinuity');
		assert.ok(marker<manifest.indexOf('segment000000076.ts'),'The reset must precede the new window content');
		for(let wait=0;wait<40&&!windows.some(record=>record.discontinuity===true);wait++)await sleep(200);
		assert.ok(windows.some(record=>record.discontinuity===true),'The window log must record the reset');
	}finally{await session?.stop();await rm(directory,{recursive:true,force:true});}
});
