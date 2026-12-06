// Audit fixes: transcode final-segment end verification (P2) and the shared
// per-job byte budget for caption files / probe output (P3). Unit-level
// fixtures only: no network and no provider media. Tests that need media
// generate tiny files with the local ffmpeg and skip cleanly when it is
// unavailable.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createVodPlayer,vodPrune,vodTranscodeEndValid,watchProbeBytes,segmentEndTimes} from '../vod-player.mjs';

const hasFfmpeg=spawnSync('ffmpeg',['-version']).status===0&&spawnSync('ffprobe',['-version']).status===0;
const mib=1024*1024;

function rangeOpener(bytes){
	return async(source,{range}={})=>{
		const parts=range?.match(/^bytes=(\d+)-(\d*)$/),first=parts?Number(parts[1]):0;
		const last=parts&&parts[2]?Math.min(bytes.length-1,Number(parts[2])):bytes.length-1;
		return new Response(bytes.subarray(first,last+1),{status:parts?206:200,headers:{'Content-Type':'video/x-matroska','Content-Length':String(last-first+1),'Accept-Ranges':'bytes',...(parts?{'Content-Range':`bytes ${first}-${last}/${bytes.length}`}:{})}});
	};
}

function buildSource(file,seconds,{size='160x90',bitrate}={}){
	const built=spawnSync('ffmpeg',['-v','error',
		'-f','lavfi','-i',`testsrc2=size=${size}:rate=25:duration=${seconds}`,
		'-f','lavfi','-i',`sine=frequency=440:sample_rate=48000:duration=${seconds}`,
		'-map','0:v:0','-map','1:a:0','-c:v','libx264','-preset','ultrafast','-g','100','-keyint_min','100','-sc_threshold','0','-pix_fmt','yuv420p',
		...(bitrate?['-b:v',String(bitrate)]:[]),
		'-c:a','aac','-b:a','64k','-ac','2','-f','matroska',file],{timeout:120000,maxBuffer:8*mib});
	assert.equal(built.status,0,String(built.stderr));
}

// --- Fix A: the end validator (pure, deterministic) -------------------------

test('transcode end validator accepts a complete finish and fails closed on truncation',()=>{
	assert.equal(vodTranscodeEndValid({videoEnd:7.96,audioEnd:7.98},8),true,'a normal final segment passes');
	assert.equal(vodTranscodeEndValid({videoEnd:7.25,audioEnd:NaN},8),true,'exactly at the copy tail tolerance');
	assert.equal(vodTranscodeEndValid({videoEnd:7.24,audioEnd:NaN},8),false,'beyond tolerance fails closed');
	assert.equal(vodTranscodeEndValid({videoEnd:3.2,audioEnd:3.3},8),false,'a truncated final file is not a successful finish');
	assert.equal(vodTranscodeEndValid({videoEnd:5,audioEnd:7.99},8),true,'audio may legitimately outlast video');
	assert.equal(vodTranscodeEndValid({videoEnd:NaN,audioEnd:NaN},8),false,'an unmeasurable end fails closed');
	assert.equal(vodTranscodeEndValid({},8),false);
	assert.equal(vodTranscodeEndValid(null,8),false);
	assert.equal(vodTranscodeEndValid({videoEnd:7.96},0),false,'no usable advertised end');
	assert.equal(vodTranscodeEndValid({videoEnd:7.96},NaN),false);
	assert.equal(vodTranscodeEndValid({videoEnd:7.6},8,0.25),false,'the tolerance is configurable');
});

// --- Fix A: serve-time verification (tiny local media) ----------------------

test('a truncated final transcode segment fails closed; a normal one passes with exactly one probe',{skip:!hasFfmpeg,timeout:120000},async t=>{
	const dir=await mkdtemp(path.join(os.tmpdir(),'vod-end-fix-'));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	const source=path.join(dir,'source.mkv');
	// 10 s: the final grid segment (8 s .. end) carries real frames, so the
	// producer emits it and the end check is exercised on a served file.
	buildSource(source,10);
	// A genuinely short final file under the expected segment number: valid
	// MPEG-TS media that ends far before the advertised end.
	const short=path.join(dir,'short.ts');
	const built=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=25:duration=1',
		'-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=1',
		'-map','0:v:0','-map','1:a:0','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p',
		'-c:a','aac','-b:a','64k','-ac','2','-f','mpegts',short],{timeout:60000,maxBuffer:8*mib});
	assert.equal(built.status,0,String(built.stderr));
	const bytes=await readFile(source),shortBytes=await readFile(short);
	let probes=0;const dirs=new Set();
	const player=createVodPlayer({open:rangeOpener(bytes),deps:{
		readdir:async d=>{dirs.add(d);return readdir(d);},
		segmentEndTimes:async file=>{probes++;return segmentEndTimes(file);}
	}});
	// No client capabilities: the session is a Transcode, the path that never
	// verified its final segment before this fix.
	const session=await player.start({type:'movie',uuid:'end-fix'});
	try{
		assert.equal(session.method,'Transcode');
		const total=session.producer().total;
		assert.ok(total>=2);
		const finalName='segment'+String(total-1).padStart(9,'0')+'.ts';
		const manifest=(await session.read('video.m3u8')).toString();
		assert.match(manifest,/#EXT-X-ENDLIST/,'the manifest advertises a complete title');
		await session.read('segment000000000.ts');
		// Wait for the whole short window to finish (encoder exit code 0), so no
		// later write can race the fixture overwrite below.
		for(let wait=0;wait<300;wait++){
			const state=JSON.parse(session.diagnostics());
			if(session.producer().produced>=total-1&&state.exitCode===0)break;
			await new Promise(r=>setTimeout(r,100));
		}
		assert.ok(session.producer().produced>=total-1,'the final segment must be produced');
		const jobDir=[...dirs].find(d=>path.basename(d).startsWith('tellybox-vod-'));
		assert.ok(jobDir,'the player job directory must be observable through the io seam');
		// Normal final segment: served unchanged, and repeated reads reuse the
		// single bounded probe.
		const before=probes;
		const good=await session.read(finalName);
		assert.ok(good.length>100);
		await session.read(finalName);
		assert.equal(probes-before,1,'the final segment is probed exactly once');
		// Truncated final file under the expected number: a terminal media error,
		// never a successful serve.
		await writeFile(path.join(jobDir,finalName),shortBytes);
		await assert.rejects(()=>session.read(finalName),error=>error.status===502&&error.code==='VOD_END_TRUNCATED');
		assert.equal(probes-before,2,'the rewritten file is re-verified once');
		await assert.rejects(()=>session.read(finalName),error=>error.status===502&&error.code==='VOD_END_TRUNCATED');
		assert.equal(probes-before,2,'the cached failure does not probe again');
	}finally{await session.stop();}
});

// --- Fix B: shared caption/asset budget in vodPrune (pure filesystem) -------

async function captionBudgetFixture(t){
	const dir=await mkdtemp(path.join(os.tmpdir(),'vod-caption-budget-'));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	const seg=index=>path.join(dir,`segment${String(index).padStart(9,'0')}.ts`);
	await writeFile(seg(10),Buffer.alloc(mib));
	await writeFile(seg(11),Buffer.alloc(mib/2));
	const captionWindows=new Map(),captionAssets=[];
	for(const offset of [0,32,64]){
		const file=`embedded-${offset}.ass`;
		await writeFile(path.join(dir,file),Buffer.alloc(mib));
		const info=await stat(path.join(dir,file));
		captionAssets.push({offset,file,size:info.size,mtimeMs:info.mtimeMs});
		captionWindows.set(offset,Promise.resolve({file:true,localName:file}));
	}
	await writeFile(path.join(dir,'captions-2.vtt'),Buffer.alloc(mib/4));
	await writeFile(path.join(dir,'captions-2-40.vtt'),Buffer.alloc(mib/4));
	const job={stopped:false,pruning:false,directory:dir,generation:1,requested:10,windowStart:10,windowEnd:39,windowSegments:30,
		segmentSeconds:4,copyMode:false,shiftReady:true,fileShift:0,start:10,child:null,
		captionFiles:[{track:2,startSegment:0,endSegment:9,file:'captions-2.vtt'},{track:2,startSegment:10,endSegment:39,file:'captions-2-40.vtt'}],
		captionAssets,captionWindows};
	return {dir,job};
}

test('caption windows beyond the shared budget are evicted with their files and promises',async t=>{
	const {dir,job}=await captionBudgetFixture(t);
	const exists=async name=>Boolean(await stat(path.join(dir,name)).catch(()=>null));
	// Under budget: behaviour identical, nothing is evicted.
	await vodPrune(job,{readdir,stat,rm},256*mib);
	for(const offset of [0,32,64])assert.ok(await exists(`embedded-${offset}.ass`));
	assert.equal(job.captionWindows.size,3);
	assert.equal(job.captionAssets.length,3);
	assert.equal(job.captionFiles.length,2);
	// 1.5 MiB segments + 3 MiB burned assets + 0.5 MiB native vtt = 5 MiB.
	// A 3.5 MiB budget evicts the two oldest completed .ass windows, then stops.
	await vodPrune(job,{readdir,stat,rm},3.5*mib);
	assert.equal(await exists('embedded-0.ass'),false,'the oldest completed window file is removed');
	assert.equal(await exists('embedded-32.ass'),false);
	assert.ok(await exists('embedded-64.ass'),'eviction stops once the job fits the budget');
	assert.deepEqual([...job.captionWindows.keys()],[64],'the completed window promise is evicted with its file');
	assert.deepEqual(job.captionAssets.map(a=>a.offset),[64]);
	assert.equal(job.captionFiles.length,2,'native windows fit once the assets are evicted');
	assert.ok(await exists('segment000000010.ts'));
	assert.ok(await exists('segment000000011.ts'));
	assert.equal(job.pruning,false);
});

test('the live encoder caption window and the current native window are never evicted',async t=>{
	const {dir,job}=await captionBudgetFixture(t);
	job.child={exitCode:null,signalCode:null};job.start=16; // active burned offset = 16*4 = 64
	await vodPrune(job,{readdir,stat,rm},2*mib);
	assert.ok(await stat(path.join(dir,'embedded-64.ass')).catch(()=>null),'the live encoder .ass must survive');
	assert.equal(await stat(path.join(dir,'embedded-0.ass')).catch(()=>null),null);
	assert.equal(await stat(path.join(dir,'embedded-32.ass')).catch(()=>null),null);
	assert.ok(job.captionWindows.has(64));
	assert.equal(await stat(path.join(dir,'captions-2.vtt')).catch(()=>null),null,'the past native window is evicted first');
	assert.ok(await stat(path.join(dir,'captions-2-40.vtt')).catch(()=>null),'the window covering the request survives');
	assert.equal(job.captionFiles.length,1);
});

// --- Fix B: probe output budget watch (pure, deterministic) -----------------

test('probe output watch fires only past its budget and only for the probe prefix',async()=>{
	const sizes=new Map();
	const io={readdir:async()=>[...sizes.keys()],stat:async file=>{
		const size=sizes.get(path.basename(file));
		if(size===undefined)throw Object.assign(Error('missing'),{code:'ENOENT'});
		return {size};
	}};
	let fired=0;
	sizes.set('segment000000000.ts',64*mib); // unrelated job files are never counted
	sizes.set('tail-probe-a000000000.ts',100);
	sizes.set('tail-probe-a000000001.ts',100);
	const under=watchProbeBytes(io,'fixture','tail-probe-a',1024,()=>fired++,{intervalMs:10});
	assert.ok(under);
	await new Promise(r=>setTimeout(r,60));
	under();
	assert.equal(fired,0,'under budget the probe is never stopped');
	sizes.set('tail-probe-a000000001.ts',4096);
	const over=watchProbeBytes(io,'fixture','tail-probe-a',1024,()=>fired++,{intervalMs:10});
	await new Promise(r=>setTimeout(r,60));
	assert.equal(fired,1,'over budget fires exactly once');
	over();
	await new Promise(r=>setTimeout(r,30));
	assert.equal(fired,1,'the stop handle ends the watch');
	assert.equal(watchProbeBytes(io,'fixture','tail-probe-a',Infinity,()=>fired++),null,'no finite budget keeps behaviour unchanged');
	assert.equal(watchProbeBytes(io,'fixture','',1024,()=>fired++),null);
});

// --- Fix B: probe budget wiring through a real session ----------------------

// The tail probe seeks into the source, so its input arrives through Range
// requests with a positive start. Trickle those reads at a bounded pace so the
// probe deterministically outlives the budget watch poll on any machine speed;
// header/whole-file reads (start 0) stay fast.
function seekPacedOpener(bytes,{chunkBytes=65536,paceMs=15}={}){
	return async(source,{range}={})=>{
		const parts=range?.match(/^bytes=(\d+)-(\d*)$/),first=parts?Number(parts[1]):0;
		const last=parts&&parts[2]?Math.min(bytes.length-1,Number(parts[2])):bytes.length-1;
		const data=bytes.subarray(first,last+1);
		const headers={'Content-Type':'video/x-matroska','Content-Length':String(last-first+1),'Accept-Ranges':'bytes',...(parts?{'Content-Range':`bytes ${first}-${last}/${bytes.length}`}:{})};
		if(first>0){
			const stream=new ReadableStream({
				async start(controller){
					for(let off=0;off<data.length;off+=chunkBytes){
						controller.enqueue(data.subarray(off,Math.min(off+chunkBytes,data.length)));
						await new Promise(r=>setTimeout(r,paceMs));
					}
					controller.close();
				}
			});
			return new Response(stream,{status:206,headers});
		}
		return new Response(data,{status:parts?206:200,headers});
	};
}

test('tail-probe output is stopped at the job byte budget and copy fails closed to transcode',{skip:!hasFfmpeg,timeout:180000},async t=>{
	const dir=await mkdtemp(path.join(os.tmpdir(),'vod-probe-budget-'));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	const source=path.join(dir,'source.mkv');
	// 24 s of 720p at 6 Mbps: the ~8 s tail probe emits several MB, far past a
	// 64 KiB job budget. Its seeked input is paced so the budget watch always
	// observes the growing output before the probe can finish.
	buildSource(source,24,{size:'1280x720',bitrate:'6000k'});
	const bytes=await readFile(source);
	const opener=seekPacedOpener(bytes);
	const caps={videoCodecs:['h264'],audioCodecs:['aac'],maxWidth:1920,maxHeight:1080,maxBitrate:20000000,maxFps:30,hls:true,mpegTs:true};
	const errors=[],original=console.error;console.error=(...args)=>{errors.push(args.map(String).join(' '));};
	const previousDebug=process.env.VOD_DEBUG;process.env.VOD_DEBUG='1';
	try{
		const tiny=createVodPlayer({open:opener,cacheBytes:64*1024});
		const session=await tiny.start({type:'movie',uuid:'probe-budget'},{capabilities:caps,quality:8000000});
		try{
			assert.equal(session.method,'Transcode','an over-budget tail probe must reject the copy plan before playback');
			assert.ok(errors.some(line=>line.includes('vod_copy_probe_budget')),'the probe must be stopped by the budget watch');
			assert.ok(errors.some(line=>line.includes('"reason":"tail"')),'the rejected plan falls back to transcode');
		}finally{await session.stop();}
		// Control: the identical source copies under the normal budget.
		errors.length=0;
		const normal=createVodPlayer({open:opener});
		const copy=await normal.start({type:'movie',uuid:'probe-budget-ok'},{capabilities:caps,quality:8000000});
		try{
			assert.equal(copy.method,'Copy','under budget the copy path is unchanged');
			assert.ok(!errors.some(line=>line.includes('vod_copy_probe_budget')));
		}finally{await copy.stop();}
	}finally{
		console.error=original;
		if(previousDebug===undefined)delete process.env.VOD_DEBUG;else process.env.VOD_DEBUG=previousDebug;
	}
});
