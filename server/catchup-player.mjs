import {spawn, spawnSync} from 'node:child_process';
import {chmod,mkdir,mkdtemp,readFile,readdir,rm,stat,statfs,writeFile} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import path from 'node:path';

const fail=(message,status=502)=>Object.assign(Error(message),{status});
const segmentSeconds=4;
// Catch-up quality is a bounded rung, like live and VOD. Anything else keeps
// the 8 Mbps default so an unknown client value can never break the encoder
// or the stream contract.
export const catchupQualityRungs=[2000000,4000000,8000000,20000000,80000000];
const defaultCatchupQuality=8000000;
// Encode ahead of a seek in bounded windows. Reading the minute pre-roll at
// provider speed is fast, but encoding the whole remaining programme would
// evict the client's unread segments from the bounded cache.
const encodeWindowSeconds=300;
// Pre-encode a short bridge at the start of the next window shortly before the
// active one is exhausted, so the boundary segment is already on disk when it
// is requested. At most one bridge is allowed.
const prefetchLeadSeconds=30;
const prefetchSeconds=30;
// A provider PTS clock is global for the whole catch-up item. A drift larger
// than this between the anchored clock and a newly opened window means the
// provider restarted its timeline; keep the receiver safe with a
// discontinuity rather than silently jumping.
const ptsResetTolerance=600;
// Enough MPEG-TS to contain a keyframe for the PTS probe. The bytes are kept
// and fed to ffmpeg, so nothing is thrown away.
const prefixLimitBytes=8*1024*1024;
const prefixLimitMs=3000;
// FFmpeg 5.1 (the Debian worker image) does not support this newer pacing
// option. Detect it once; fall back to ordinary paced input rather than
// failing every catch-up programme on an otherwise usable worker.
const initialBurstSupported=(()=>{
	try{return spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-readrate_initial_burst','1','-version'],{stdio:'ignore'}).status===0;}catch{return false;}
})();
export const catchupFfmpegCapabilities=()=>({readrateInitialBurst:initialBurstSupported});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// Catch-up segments are disk-backed. /tmp is a 256 MB tmpfs in the container
// and a single 300 s window at the 8 Mbps ceiling is ~300 MB, so it can never
// be the cache home. The Dockerfile creates the parent owned by the runtime
// user; the runtime creates this root 0700.
export const CATCHUP_CACHE_DEFAULT='/var/cache/tellybox/catchup';
export function catchupCacheRoot(env=process.env){
	const configured=env&&typeof env.CATCHUP_CACHE_DIR==='string'?env.CATCHUP_CACHE_DIR.trim():'';
	return path.resolve(configured||CATCHUP_CACHE_DEFAULT);
}
const cacheSweepState=new Map();
const cacheFreeLogged=new Set();
const liveSessionDirs=new Set();
function processAlive(pid){
	if(!Number.isInteger(pid)||pid<=0)return false;
	try{process.kill(pid,0);return true;}catch(error){return error?.code==='EPERM';}
}
/**
 * Remove abandoned `catchup-*` session directories older than an hour.
 * Never removes a younger directory, a directory in this process's live set,
 * or one whose owner PID is still alive. Non-catch-up entries are untouched.
 */
export async function sweepCatchupCache(root,{now=Date.now(),maxAgeMs=3600000}={}){
	const removed=[];
	let entries=[];
	try{entries=await readdir(root,{withFileTypes:true});}catch{return removed;}
	for(const entry of entries){
		if(!entry.isDirectory()||!entry.name.startsWith('catchup-'))continue;
		const directory=path.join(root,entry.name);
		let info;try{info=await stat(directory);}catch{continue;}
		if(now-info.mtimeMs<=maxAgeMs)continue;
		if(liveSessionDirs.has(directory))continue;
		let owner=null;try{owner=Number((await readFile(path.join(directory,'owner'),'utf8')).trim());}catch{}
		if(processAlive(owner))continue;
		try{await rm(directory,{recursive:true,force:true});removed.push(entry.name);}catch{}
	}
	return removed;
}
async function prepareCacheRoot(root){
	await mkdir(root,{recursive:true,mode:0o700});
	try{await chmod(root,0o700);}catch{}
	if(!cacheSweepState.has(root))cacheSweepState.set(root,sweepCatchupCache(root).catch(()=>[]));
	await cacheSweepState.get(root);
}

/**
 * Plan the safe part of a cache prune.
 *
 * entries: [{name,index,bytes}]
 * requested: the segment the client will ask for next. It and every later
 *   segment are sacred: deleting them guarantees a cache-miss re-encode.
 *
 * Oldest (lowest-numbered) segments are removed first, and only once the
 * budget is exceeded. If the protected range alone is over budget, nothing
 * protected is deleted; the caller keeps the bytes and reports the pressure.
 */
export function planPrune(entries,requested=0,cacheSegments=90,cacheBytes=128*1024*1024){
	const sorted=(Array.isArray(entries)?entries:[]).slice().sort((a,b)=>a.index-b.index);
	let bytes=0;for(const entry of sorted)bytes+=Math.max(0,Number(entry.bytes)||0);
	let count=sorted.length;
	const remove=[];
	for(const entry of sorted){
		if(bytes<=cacheBytes&&count<=cacheSegments)break;
		if(entry.index>=requested)continue;
		remove.push(entry);
		bytes-=Math.max(0,Number(entry.bytes)||0);
		count--;
	}
	return remove;
}

export function catchupTimeline(item,now=Date.now()){
	const start=Date.parse(item.StartDate),end=Date.parse(item.EndDate),duration=(end-start)/1000;
	if(!Number.isFinite(duration)||duration<=0||duration>28800||start>=now)throw fail('Invalid catch-up programme.',400);
	return {start,end,duration,available:now>=end?duration:Math.min(duration,Math.max(0,Math.floor((now-start)/4000)*4)),ended:now>=end};
}

/**
 * Build the EVENT playlist. `options.durations` carries real segment durations
 * measured from the HLS muxer; segments that have not been produced yet keep
 * the nominal four-second estimate. `options.discontinuities` carries segment
 * indexes where the receiver must reset its timestamp timeline.
 */
export function catchupManifest(item,now=Date.now(),startOffset=0,options={}){
	const timeline=catchupTimeline(item,now),length=timeline.ended?timeline.duration:timeline.available;
	const start=Math.max(0,Math.min(Math.floor(length),Math.floor(Number(startOffset)||0)));
	const durations=options?.durations instanceof Map?options.durations:null;
	const discontinuities=options?.discontinuities instanceof Set?options.discontinuities:null;
	let target=4;
	if(durations)for(const duration of durations.values())if(Number.isFinite(duration)&&duration>target)target=Math.ceil(duration);
	if(Number.isFinite(options?.targetDuration)&&options.targetDuration>target)target=Math.ceil(options.targetDuration);
	const lines=['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:'+target,'#EXT-X-MEDIA-SEQUENCE:0',
		'#EXT-X-PLAYLIST-TYPE:EVENT','#EXT-X-START:TIME-OFFSET='+start+',PRECISE=YES'];
	// The playlist always starts at segment zero, so the discontinuity sequence
	// is the number of resets before it: always zero. The tag is still emitted
	// when resets exist so a receiver sees an explicit contract.
	if(discontinuities?.size)lines.push('#EXT-X-DISCONTINUITY-SEQUENCE:0');
	for(let n=0;n<Math.ceil(length/4);n++){
		if(discontinuities?.has(n)&&n>0)lines.push('#EXT-X-DISCONTINUITY');
		const measured=durations?.get(n);
		const duration=Number.isFinite(measured)?measured:Math.min(4,length-n*4);
		lines.push('#EXTINF:'+duration.toFixed(3)+',','segment'+String(n).padStart(9,'0')+'.ts');
	}
	if(timeline.ended)lines.push('#EXT-X-ENDLIST');
	return lines.concat('').join('\n');
}

/** Probe the first and last video timestamps in a buffered MPEG-TS prefix. */
function probePrefix(buffer,seconds=2){
	return new Promise(resolve=>{
		if(!buffer||buffer.length<188)return resolve(null);
		let child;
		try{
			child=spawn('ffprobe',['-v','error','-select_streams','v:0','-show_frames',
				'-show_entries','frame=best_effort_timestamp_time','-read_intervals','%+'+Math.max(1,Number(seconds)||2),'-of','json','pipe:0']);
		}catch{return resolve(null);}
		let out='',settled=false;
		const finish=value=>{if(settled)return;settled=true;clearTimeout(timer);resolve(value);};
		const timer=setTimeout(()=>{try{child.kill('SIGKILL');}catch{}finish(null);},4000);
		if(timer.unref)timer.unref();
		child.on('error',()=>finish(null));
		child.stdout.on('data',chunk=>{out+=chunk;});
		child.stderr.on('data',()=>{});
		child.once('close',()=>{
			try{
				const frames=JSON.parse(out).frames||[];
				const values=frames.map(frame=>Number(frame.best_effort_timestamp_time)).filter(Number.isFinite);
				if(!values.length)return finish(null);
				finish({first:values[0],last:values[values.length-1]});
			}catch{finish(null);}
		});
		child.stdin.on('error',()=>{});
		child.stdin.end(buffer);
	});
}

/** Read a bounded prefix and keep the reader so the rest can follow it. */
async function readPrefix(reader,maxBytes,maxMs){
	const chunks=[];let bytes=0,pending=null;
	const deadline=Date.now()+maxMs;
	while(bytes<maxBytes){
		const remaining=deadline-Date.now();
		if(remaining<=0)break;
		const next=reader.read();
		const result=await Promise.race([next,sleep(remaining).then(()=>null)]);
		if(result===null){pending=next;break;}
		if(result.done)return {chunks,bytes,reader,pending:null,done:true};
		if(result.value?.length){chunks.push(Buffer.from(result.value));bytes+=result.value.length;}
	}
	return {chunks,bytes,reader,pending,done:false};
}

async function* remainder(prefix){
	for(const chunk of prefix.chunks)yield chunk;
	if(prefix.pending){
		const result=await prefix.pending;
		if(!result.done&&result.value?.length)yield Buffer.from(result.value);
	}
	while(!prefix.done){
		const result=await prefix.reader.read();
		if(result.done)break;
		if(result.value?.length)yield Buffer.from(result.value);
	}
}

export function createCatchupPlayer({openArchive,maxSessions=3,clock=Date.now,paceInput=true,cacheSegments=90,cacheBytes=128*1024*1024,startTimeoutMs=45000,onFailure=null,onWindow=null,cacheRoot=null,freeBytes=null}){
	const cacheRootPath=path.resolve(cacheRoot||catchupCacheRoot());
	const jobs=new Set();
	// One overall deadline for a start or seek: from the first missing-segment
	// wait through the provider session POST, the archive open and the first
	// completed segment. The client's media read timeout is 65 seconds, so the
	// default 45 seconds leaves a stalled provider no way to stack its latency
	// past the client. Invalid values fall back to the default.
	const startDeadline=Number.isFinite(startTimeoutMs)?Math.min(60000,Math.max(1000,startTimeoutMs)):45000;
	// Bounded, sanitized failure records: stage name and elapsed milliseconds
	// only. Never channel names, IDs, URLs, tokens, query strings or provider
	// payloads. The default sink writes one line per failed stage, capped at
	// three per playback run.
	const failLog=typeof onFailure==='function'?onFailure:record=>{try{console.error('catch-up '+record.stage+' failed after '+record.elapsedMs+'ms');}catch{}};
	// One structured line per encode window and cache-miss re-encode. No
	// channel names, IDs, URLs or tokens: only timing and segment metadata.
	const windowLog=typeof onWindow==='function'?onWindow:record=>{try{console.log((record.event==='catch-up-cache'?'catch-up cache ':'catch-up window ')+JSON.stringify(record));}catch{}};
	async function start(channel,item,position=0,options={}){
		if(!/^[a-f0-9-]{36}$/i.test(channel.id))throw fail('Invalid channel.',400);
		// The encoder caps the video bitrate at the chosen quality rung; the
		// effective value travels back to the caller so a replacement or resume
		// can keep the same ceiling.
		const quality=catchupQualityRungs.includes(options?.quality)?options.quality:defaultCatchupQuality;
		const timeline=catchupTimeline(item,clock());
		// The playlist keeps the absolute programme timeline so the client's seek
		// bar, resume position and captions stay on one clock. The requested
		// position only changes where the first segment is encoded: segment n is
		// always exactly at programme time n*4. A replacement at 10:00 therefore
		// reuses the same playlist but starts its archive section at 10:00.
		// Clients and the API carry milliseconds; the archive timeline is seconds.
		const requestedSeconds=Math.max(0,Number(position)||0)/1000;
		const startOffset=Math.max(0,Math.min(Math.max(0,Math.floor(timeline.duration)-segmentSeconds),
			Math.floor(requestedSeconds/segmentSeconds)*segmentSeconds));
		if(jobs.size>=maxSessions)throw fail('Stop another catch-up programme before opening this one.',503);
		// The cache must be able to hold one full encode window at the chosen
		// ceiling, plus the bridge. A smaller configured budget would guarantee a
		// cache miss in the middle of every window.
		// The free-space guard reserves twice the uncapped per-session window
		// budget. The stored cache is capped at 600 MB so a very high quality
		// rung cannot monopolise the disk; the planPrune rules still apply.
		const perSessionBudget=Math.ceil(quality/8*encodeWindowSeconds);
		const storedCache=perSessionBudget;
		const windowSegments=Math.ceil((encodeWindowSeconds+prefetchSeconds)/segmentSeconds)+2;
		const job={stopped:false,cancel:new AbortController(),lastRead:clock(),queue:Promise.resolve(),
			first:-1,last:-1,requested:-1,startOffset,failures:0,generation:0,prefetchEpoch:0,prefetchedFor:null,
			active:null,prefetch:null,anchorPts:null,anchorBase:null,anchorMode:'relative',
			durations:new Map(),discontinuities:new Set(),targetDuration:4,
			restarts:0,lastEncodeMs:0,quality,cacheBudget:perSessionBudget,
			cacheBytes:storedCache,
			cacheSegments:Math.max(cacheSegments,windowSegments),
			onStopped:typeof options?.onStopped==='function'?options.onStopped:null};jobs.add(job);
		function reportFailure(stage,elapsedMs){
			if(job.failures>=3)return;
			job.failures++;
			const record={stage:String(stage),elapsedMs:Math.max(0,Math.round(Number(elapsedMs)||0))};
			try{failLog(record);}catch{}
		}
		async function currentFreeBytes(){
			try{
				if(typeof freeBytes==='function')return Number(await freeBytes());
				if(Number.isFinite(freeBytes))return Number(freeBytes);
				const info=await statfs(cacheRootPath);
				return Number(info.bavail)*Number(info.bsize);
			}catch{return null;}
		}
		async function guardCache(){
			const free=await currentFreeBytes();
			const required=2*job.cacheBudget+1024*1024*1024;
			if(!cacheFreeLogged.has(cacheRootPath)){
				cacheFreeLogged.add(cacheRootPath);
				try{windowLog({event:'catch-up-cache',root:cacheRootPath,freeBytes:Number.isFinite(free)?free:null,
					requiredBytes:required,perSessionBudget:job.cacheBudget,storedBudget:job.cacheBytes});}catch{}
			}
			if(Number.isFinite(free)&&free<required){
				throw fail('Catch-up cache is low on space: '+Math.max(0,Math.floor(free/1048576))+' MB free, need at least '
					+Math.ceil(required/1048576)+' MB. Free disk space and try again.',507);
			}
		}
		function clearRunTimers(run){for(const timer of run.timers||[]){try{clearTimeout(timer);}catch{}}run.timers=[];}
		async function stopArchive(run){
			if(!run)return;
			if(run.stopPromise)return run.stopPromise;
			const archive=run.archive;run.archive=null;
			if(!archive)return;
			run.stopPromise=Promise.resolve().then(()=>archive.stop()).catch(()=>{});
			return run.stopPromise;
		}
		async function killRun(run){
			if(!run)return;
			if(run.killed){if(run.stopPromise)await run.stopPromise;return;}
			run.killed=true;run.cancelled=true;
			run.controller?.abort();
			clearRunTimers(run);
			const child=run.child;run.child=null;
			if(child&&child.exitCode===null){
				child.kill('SIGTERM');
				await Promise.race([new Promise(resolve=>child.once('close',resolve)),sleep(1000)]);
				if(child.exitCode===null)child.kill('SIGKILL');
			}
			await stopArchive(run);
		}
		async function killAll(){
			const runs=[job.active,job.prefetch].filter(Boolean);
			job.active=null;job.prefetch=null;
			await Promise.all(runs.map(run=>killRun(run)));
		}
		async function wipe(){
			try{
				for(const name of await readdir(job.directory)){
					if(/^segment\d{9}\.ts$/.test(name)||/^encode-\d+\.m3u8$/.test(name)||name==='window.m3u8')await rm(path.join(job.directory,name),{force:true});
				}
			}catch{}
		}
		async function parseRunPlaylist(run){
			if(!run)return [];
			try{
				const text=await readFile(path.join(job.directory,'encode-'+run.start+'.m3u8'),'utf8');
				const values=[...text.matchAll(/#EXTINF:([0-9.]+)/g)].map(match=>Number(match[1])).filter(duration=>Number.isFinite(duration)&&duration>0);
				values.forEach((duration,index)=>{
					job.durations.set(run.start+index,duration);
					if(duration>job.targetDuration)job.targetDuration=Math.ceil(duration);
				});
				return values;
			}catch{return [];}
		}
		async function prune(){
			if(job.stopped)return;
			let names=[];
			try{names=(await readdir(job.directory)).filter(name=>/^segment\d{9}\.ts$/.test(name));}catch{return;}
			const entries=[];
			for(const name of names){
				try{entries.push({name,index:Number(name.slice(7,16)),bytes:(await stat(path.join(job.directory,name))).size});}catch{}
			}
			const requested=job.requested<0?0:job.requested;
			for(const entry of planPrune(entries,requested,job.cacheSegments,job.cacheBytes))await rm(path.join(job.directory,entry.name),{force:true});
		}
		// Release a provider archive exactly once, whether the session POST, the
		// archive open or stop loses.
		function releaser(run){
			return created=>{
				if(created)run.releaseTarget=created;
				if(!run.releaseTarget||typeof run.releaseTarget.stop!=='function')return Promise.resolve();
				if(!run.releasePromise)run.releasePromise=Promise.resolve().then(()=>run.releaseTarget.stop()).catch(()=>{});
				return run.releasePromise;
			};
		}
		function deadlineReject(run,message,stage,ms){
			return new Promise((resolve,reject)=>{
				const timer=setTimeout(()=>reject(Object.assign(fail(message),{stage})),Math.max(0,ms));
				if(timer.unref)timer.unref();
				run.timers.push(timer);
			});
		}
		function stopReject(){
			return new Promise((resolve,reject)=>{
				job.cancel.signal.addEventListener('abort',()=>reject(fail('Playback expired.',410)),{once:true});
			});
		}
		async function openFor(startISO,minutes,run,deadline){
			const started=Date.now();
			let opening=null,upstream;
			try{
				opening=openArchive(channel.id,startISO,minutes);
				upstream=await Promise.race([opening,
					deadlineReject(run,'The catch-up provider did not prepare this programme in time. Try again.','session',deadline-Date.now()),
					stopReject()]);
			}catch(error){
				// The race is lost; the session POST may still complete later.
				// Register its release here, even when stop won first, so the
				// provider archive is never leaked.
				void opening?.then(created=>{void releaser(run)(created);},()=>{});
				run.upstream=null;
				if(job.stopped){await killRun(run);throw fail('Playback expired.',410);}
				reportFailure('session',Date.now()-started);
				await killRun(run);throw error;
			}
			const archive={open:upstream.open,stop:()=>releaser(run)(upstream)};
			run.archive=archive;
			if(job.stopped){await archive.stop();throw fail('Playback expired.',410);}
			const controller=new AbortController();run.controller=controller;
			const openRemaining=Math.max(0,deadline-Date.now());
			const timeout=setTimeout(()=>controller.abort(),openRemaining);
			if(timeout.unref)timeout.unref();
			run.timers.push(timeout);
			try{
				const response=await Promise.race([archive.open(controller.signal),
					deadlineReject(run,'The catch-up provider could not open this programme in time. Try again.','open',openRemaining),
					stopReject()]);
				if(!response.ok||!response.body){await response.body?.cancel();throw fail('The catch-up provider could not open this programme.');}
				clearTimeout(timeout);
				return {archive,response};
			}catch(error){
				clearTimeout(timeout);
				if(job.stopped){await killRun(run);throw fail('Playback expired.',410);}
				if(error?.stage==='open'||(error?.name==='AbortError'&&controller.signal.aborted)){
					reportFailure('open',Date.now()-started);
					await killRun(run);
					throw Object.assign(fail('The catch-up provider could not open this programme in time. Try again.'),{stage:'open'});
				}
				reportFailure('open',Date.now()-started);
				await killRun(run);throw error;
			}
		}
		/**
		 * Encode `seconds` from segment `from`. Opens one provider archive,
		 * measures the real PTS of its first media frame, and places content on
		 * the absolute programme timeline using the PTS anchor. A provider that
		 * returns an earlier chunk than requested is trimmed forward; a clock
		 * reset is contained with a discontinuity.
		 */
		async function startRange(from,seconds,{reason='seek',prefetch=false,deadline=Date.now()+startDeadline,contentStart=null}={}){
			const offset=Number.isFinite(contentStart)?Math.max(0,Number(contentStart)):from*segmentSeconds;
			const available=catchupTimeline(item,clock()).available;
			const length=Math.min(timeline.duration-offset,available-offset);
			if(length<=0)throw fail('This part of the programme has not aired yet.',409);
			const window=Math.min(length,seconds);
			const run={start:from,end:from+Math.ceil(window/segmentSeconds)-1,prefetch,reason,generation:job.generation,
				child:null,archive:null,controller:null,releaseTarget:null,releasePromise:null,timers:[],
				startedAt:Date.now(),cancelled:false,killed:false,closed:false,finalized:false,contentStart:offset,
				base:0,skip:0,window:0,targetPts:null,absolute:false,delta:null,firstPts:null,lastPts:null,
				discontinuity:false,gapSeconds:0};
			try{
				await guardCache();
				let base=Math.floor(offset/60)*60,minutes=Math.max(1,Math.ceil((offset-base+window)/60)+1);
				let opened=null,prefix=null,probe=null,targetPts=null,trimStart=0,absolute=false;
				for(let attempt=0;attempt<3;attempt++){
					opened=await openFor(new Date(timeline.start+base*1000).toISOString(),minutes,run,deadline);
					if(run.cancelled||job.stopped||run.generation!==job.generation){
						await opened.response.body?.cancel().catch?.(()=>{});
						await killRun(run);throw fail('Playback expired.',410);
					}
					const reader=opened.response.body.getReader();
					prefix=await readPrefix(reader,prefixLimitBytes,Math.min(prefixLimitMs,Math.max(500,deadline-Date.now()-500)));
					probe=prefix.bytes?await probePrefix(Buffer.concat(prefix.chunks)):null;
					if(probe&&Number.isFinite(probe.first)){
						absolute=true;
						const requestedEpoch=(timeline.start+base*1000)/1000;
						if(job.anchorPts===null){
							job.anchorMode=Math.abs(probe.first-requestedEpoch)<86400?'epoch':'relative';
							job.anchorPts=job.anchorMode==='epoch'?(timeline.start/1000):probe.first;
							job.anchorBase=job.anchorMode==='epoch'?0:base;
						}
						let expected=job.anchorPts+(base-job.anchorBase);
						let drift=probe.first-expected;
						if(Math.abs(drift)>ptsResetTolerance){
							// The provider restarted its PTS clock. Re-anchor to this
							// stream and tell the receiver to reset rather than jump.
							job.anchorMode=Math.abs(probe.first-requestedEpoch)<86400?'epoch':'relative';
							job.anchorPts=job.anchorMode==='epoch'?(timeline.start/1000):probe.first;
							job.anchorBase=job.anchorMode==='epoch'?0:base;
							expected=job.anchorPts+(base-job.anchorBase);
							drift=probe.first-expected;
							if(from>0){job.discontinuities.add(from);run.discontinuity=true;}
						}
						targetPts=job.anchorPts+(offset-job.anchorBase);
						trimStart=targetPts-probe.first;
						run.delta=drift;
						// The provider archive is a finite slice. If it starts later
						// than the requested content, ask for an earlier minute.
						if(trimStart<-0.05&&base>=60&&attempt<2){
							try{await prefix.reader.cancel();}catch{}
							await killRun(run);run.killed=false;run.cancelled=false;run.controller=null;run.archive=null;run.releaseTarget=null;run.releasePromise=null;run.stopPromise=null;
							base-=60;minutes=Math.max(1,Math.ceil((offset-base+window)/60)+1);continue;
						}
						// If the provider returned an early chunk, the finite slice may
						// not reach the end of this window. Reopen with enough minutes.
						if(trimStart+window>minutes*60+0.5&&minutes<16&&attempt<2){
							try{await prefix.reader.cancel();}catch{}
							await killRun(run);run.killed=false;run.cancelled=false;run.controller=null;run.archive=null;run.releaseTarget=null;run.releasePromise=null;run.stopPromise=null;
							minutes=Math.min(16,Math.ceil((trimStart+window)/60)+1);continue;
						}
						if(trimStart<-0.05){
							// Still before the first available content. Keep the
							// receiver safe with a discontinuity and start at the
							// earliest content we have.
							targetPts=probe.first+Math.max(0,offset-base);
							trimStart=targetPts-probe.first;
							run.gapSeconds=Math.max(0,-(job.anchorPts+(offset-job.anchorBase)-probe.first));
							job.discontinuities.add(from);run.discontinuity=true;
						}
					}
					break;
				}
				if(run.cancelled||job.stopped||run.generation!==job.generation){await killRun(run);throw fail('Playback expired.',410);}
				run.base=base;run.skip=offset-base;run.window=window;run.absolute=absolute;
				run.targetPts=targetPts;run.firstPts=probe?.first??null;run.lastPts=probe?.last??null;
				if(absolute&&Number.isFinite(targetPts))run.end=from+Math.max(0,Math.ceil(window/segmentSeconds)-1);
				const paced=paceInput&&from===0&&reason!=='prefetch'&&!run.prefetch;
				const timestamp=absolute?Number(targetPts).toFixed(6):String(run.skip);
				const vf=absolute
					?`trim=start=${timestamp}:duration=${window},scale=w='min(1920,iw)':h=-2,format=yuv420p,fps=25,setpts=PTS-${timestamp}/TB+${offset}/TB`
					:`trim=start=${run.skip}:duration=${window},scale=w='min(1920,iw)':h=-2,format=yuv420p,fps=25,setpts=PTS+${base}/TB`;
				const af=absolute
					?`atrim=start=${timestamp}:duration=${window},asetpts=PTS-${timestamp}/TB+${offset}/TB`
					:`atrim=start=${run.skip}:duration=${window},asetpts=PTS+${base}/TB`;
				const args=['-hide_banner','-loglevel','error','-fflags','+genpts+discardcorrupt','-probesize','2000000','-analyzeduration','2000000',
					...(paced?['-readrate','1',...(initialBurstSupported?['-readrate_initial_burst','20']:[])]:[]),
					...(absolute?['-copyts']:['-copyts','-start_at_zero']),
					'-protocol_whitelist','pipe','-i','pipe:0',
					'-map','0:v:0','-map','0:a:0?','-sn','-dn','-c:v','libx264','-preset','veryfast','-threads','2','-crf','23','-maxrate',String(quality),'-bufsize',String(quality*2),
					'-vf',vf,'-af',af,
					'-fps_mode','passthrough','-g','100','-keyint_min','100','-sc_threshold','0','-c:a','aac','-ac','2','-b:a','160k',
					// The window is bounded by trim/atrim duration. Do not add
					// -t: ffmpeg treats it as an absolute output stop, so with a
					// non-zero segment offset it silently shortens the window.
					'-f','hls','-hls_time','4','-hls_list_size','0','-start_number',String(from),'-hls_flags','temp_file',
					'-hls_segment_filename','segment%09d.ts','encode-'+from+'.m3u8'];
				const child=spawn('ffmpeg',args,{cwd:job.directory,stdio:['pipe','ignore','ignore']});
				run.prefixBytes=prefix.bytes;run.prefixDone=prefix.done;
				run.child=child;
				child.stdin.on('error',()=>{});
				child.on('error',()=>run.controller?.abort());
				child.once('close',()=>{void finishRun(run);});
				void pipeline(Readable.from(remainder(prefix)),child.stdin,{signal:run.controller.signal})
					.catch(()=>{if(child.exitCode===null)child.stdin.destroy();});
				return run;
			}catch(error){
				await killRun(run);
				throw error;
			}
		}
		async function finishRun(run){
			if(run.closed)return;
			run.closed=true;
			clearRunTimers(run);
			run.controller?.abort();
			await stopArchive(run);
			if(run.cancelled){run.finalized=true;return;}
			const values=await parseRunPlaylist(run);
			if(values.length)run.end=run.start+values.length-1;
			else run.end=run.start-1;
			if(run.end>=run.start){
				try{
					const lastFile=path.join(job.directory,'segment'+String(run.end).padStart(9,'0')+'.ts');
					const lastProbe=await probePrefix(await readFile(lastFile),5);
					if(lastProbe&&Number.isFinite(lastProbe.last))run.lastPts=lastProbe.last;
				}catch{}
			}
			job.lastEncodeMs=Date.now()-run.startedAt;
			if(job.active===run){
				if(run.end>=0)job.last=Math.max(job.last,run.end);
				const prefetch=job.prefetch;
				if(prefetch){
					const next=run.end+1;
					const corrected=contentStartFor(next);
					const current=Number.isFinite(prefetch.contentStart)?prefetch.contentStart:prefetch.start*segmentSeconds;
					if(prefetch.start!==next||Math.abs(current-corrected)>0.25){
						await restartPrefetch(next);
					}else{
						maybePrefetch();
					}
				}else{
					maybePrefetch();
				}
			}
if(job.prefetch===run){
				job.prefetch=null;
				const activeEnd=job.active&&!job.active.cancelled?job.active.end:run.start-1;
				job.last=Math.max(activeEnd,run.end);
			}
			const lastDuration=values.length?values[values.length-1]:null;
			const record={event:'catch-up-window',segment:run.start,reason:run.reason,windowStart:run.contentStart,
				windowEnd:run.contentStart+(run.window||0),requested:job.requested,restarts:job.restarts,lastEncodeMs:job.lastEncodeMs,
				firstInputPts:run.firstPts,lastOutputPts:run.lastPts,measuredDelta:run.delta,anchorMode:job.anchorMode,segments:values.length,
				lastDuration,discontinuity:Boolean(run.discontinuity),gapSeconds:run.gapSeconds||0,
				cacheBytes:job.cacheBytes,cacheSegments:job.cacheSegments,
				prefixBytes:run.prefixBytes,prefixDone:run.prefixDone,exitCode:run.child?.exitCode};
			try{windowLog(record);}catch{}
			run.finalized=true;
		}
		function contentStartFor(n){
			// The playlist is built from measured durations, so the next window
			// must start where the previous content really ended, not at n*4.
			// A provider slice that ends mid-segment otherwise leaves a gap of
			// (4 - lastDuration) at every boundary.
			let sum=0;
			for(let index=0;index<n;index++){
				const duration=job.durations.get(index);
				sum+=Number.isFinite(duration)?duration:segmentSeconds;
			}
			return sum;
		}
		async function startActive(from,deadline,reason){
			job.generation++;
			await killAll();
			await wipe();
			job.prefetchedFor=null;
			if(job.requested>=0)job.restarts++;
			const run=await startRange(from,encodeWindowSeconds,{reason,deadline,contentStart:contentStartFor(from)});
			job.active=run;job.first=run.start;job.last=run.end;
			return run;
		}
		function beginPrefetch(from,seconds){
			const end=from+Math.ceil(seconds/segmentSeconds)-1;
			const generation=job.generation;
			const epoch=++job.prefetchEpoch;
			const reservation={start:from,end,prefetch:true,pending:true,ready:null};
			job.prefetch=reservation;job.prefetchedFor=job.active;
			job.last=Math.max(job.last,end);
			reservation.ready=startRange(from,seconds,{reason:'prefetch',prefetch:true,deadline:Date.now()+startDeadline,contentStart:contentStartFor(from)})
				.then(run=>{
					if(epoch!==job.prefetchEpoch||generation!==job.generation||job.stopped||run.cancelled){void killRun(run);return;}
					job.prefetch=run;
					if(run.end<reservation.end)job.last=Math.max(job.active?.end??-1,run.end);
				})
				.catch(()=>{
					if(epoch===job.prefetchEpoch&&generation===job.generation&&job.prefetch===reservation){
						job.prefetch=null;job.prefetchedFor=null;
						job.last=Math.max(job.active&&!job.active.cancelled?job.active.end:job.first,reservation.start-1);
					}
				});
		}
		function maybePrefetch(){
			if(job.stopped||job.prefetch||job.prefetchedFor===job.active||!job.active||job.active.cancelled)return;
			const active=job.active;
			if(active.end<active.start)return;
			const lead=(active.end-job.requested+1)*segmentSeconds;
			if(lead>prefetchLeadSeconds)return;
			const from=active.end+1;
			const remaining=timeline.duration-from*segmentSeconds;
			if(remaining<=0)return;
			beginPrefetch(from,Math.min(prefetchSeconds,remaining));
		}
		async function restartPrefetch(from){
			job.prefetchEpoch++;
			const old=job.prefetch;
			const remaining=timeline.duration-from*segmentSeconds;
			if(remaining<=0){
				job.prefetch=null;
				if(old)await killRun(old);
				job.last=Math.max(job.active&&!job.active.cancelled?job.active.end:0,from-1);
				return;
			}
			const seconds=Math.min(prefetchSeconds,remaining);
			const end=from+Math.ceil(seconds/segmentSeconds)-1;
			const reservation={start:from,end,prefetch:true,pending:true,ready:null};
			job.prefetch=reservation;job.prefetchedFor=job.active;
			job.last=Math.max(job.last,end);
			if(old)await killRun(old);
			try{
				for(const name of await readdir(job.directory)){
					const match=/^segment(\d{9})\.ts$/.exec(name);
					if(match&&Number(match[1])>=from)await rm(path.join(job.directory,name),{force:true});
				}
			}catch{}
			const generation=job.generation;
			const epoch=++job.prefetchEpoch;
			reservation.ready=startRange(from,seconds,{reason:'prefetch',prefetch:true,deadline:Date.now()+startDeadline,contentStart:contentStartFor(from)})
				.then(run=>{
					if(epoch!==job.prefetchEpoch||generation!==job.generation||job.stopped||run.cancelled){void killRun(run);return;}
					job.prefetch=run;
					if(run.end<reservation.end)job.last=Math.max(job.active?.end??-1,run.end);
				})
				.catch(()=>{
					if(epoch===job.prefetchEpoch&&generation===job.generation&&job.prefetch===reservation){
						job.prefetch=null;job.prefetchedFor=null;
						job.last=Math.max(job.active&&!job.active.cancelled?job.active.end:job.first,reservation.start-1);
					}
				});
		}		async function chunk(n){
			const available=catchupTimeline(item,clock());
			if(!Number.isSafeInteger(n)||n<0||n>=Math.ceil((available.ended?available.duration:available.available)/4))throw fail('This part of the programme is unavailable.',404);
			const file=path.join(job.directory,'segment'+String(n).padStart(9,'0')+'.ts');
			const started=Date.now(),deadline=started+startDeadline;
			const read=async()=>{try{return await readFile(file);}catch{return null;}};
			// A prefetched boundary must not be served before the active window
			// has finalised: a provider slice can end mid-segment, and the real
			// content start of the next window is only known once the active
			// durations are parsed. Serving early would hand the receiver a
			// segment at n*4 and then jump back when the bridge is corrected.
			const gate=()=>Boolean(job.prefetch&&n>=job.prefetch.start&&n<=job.prefetch.end&&job.active&&!job.active.finalized);
			let bytes=gate()?null:await read();
			if(bytes)return bytes;
			const covers=run=>Boolean(run&&!run.pending&&n>=run.start&&n<=run.end);
			const willCover=run=>Boolean(run&&n>=run.start&&n<=run.end);
			// A forward read may legitimately run several segments ahead of the
			// last served one while the current window still covers it. Only a
			// genuine seek (outside every live range) or a backward seek into
			// pruned territory needs a new encode.
			// Any missing backward read must re-encode. Cached backward reads are
			// served by the file check above; a 1-2 segment rewind into pruned
			// territory must not wait for the deadline.
			const seekBack=job.requested>=0&&n<job.requested;
			if(seekBack||(!willCover(job.active)&&!willCover(job.prefetch))){
				const reason=job.requested<0?'start':(seekBack?'seek-back':(n===job.last+1?'boundary':'cache-miss'));
				await startActive(n,deadline,reason);
			}
			for(;;){
				if(!gate()){
					bytes=await read();
					if(bytes){
						job.requested=n;
						if(n>job.last)job.last=n;
						const run=covers(job.active)?job.active:(covers(job.prefetch)?job.prefetch:null);
						await parseRunPlaylist(run);
						maybePrefetch();
						return bytes;
					}
				}
				if(job.stopped)throw fail('Playback expired.',410);
				if(Date.now()>=deadline)break;
				if(!willCover(job.active)&&!willCover(job.prefetch))break;
				await sleep(100);
			}
			if(job.stopped){await killAll();throw fail('Playback expired.',410);}
			reportFailure('segment',Date.now()-started);
			await killAll();
			throw fail('The catch-up provider did not supply this position in time. Try again.');
		}
		async function stop(){if(job.stopped)return;job.stopped=true;
			// Settle every pending start/seek race first, so a read waiting on a
			// provider that ignores cancellation is released promptly instead of
			// holding the client until the deadline.
			job.cancel.abort();
			clearInterval(job.watchdog);clearInterval(job.cleanup);await killAll();
			if(job.directory){liveSessionDirs.delete(job.directory);await rm(job.directory,{recursive:true,force:true});job.directory=null;}jobs.delete(job);
			if(typeof job.onStopped==='function'){try{job.onStopped();}catch{}}}
		try{
			try{
				await prepareCacheRoot(cacheRootPath);
				job.directory=await mkdtemp(path.join(cacheRootPath,'catchup-'));
				await writeFile(path.join(job.directory,'owner'),String(process.pid),{mode:0o600});
				liveSessionDirs.add(job.directory);
			}catch(error){
				if(job.directory){liveSessionDirs.delete(job.directory);await rm(job.directory,{recursive:true,force:true}).catch(()=>{});job.directory=null;}
				throw fail('Catch-up cache is not writable. Check the cache directory permissions.',503);
			}
			job.watchdog=setInterval(()=>{if(clock()-job.lastRead>120000)void stop();},15000).unref();
			// Serialize eviction with reads/seeks so cleanup cannot delete a newly opened run.
			job.cleanup=setInterval(()=>{
				if(job.stopped||job.pruning)return;job.pruning=true;
				job.queue=job.queue.then(prune).catch(()=>{}).finally(()=>{job.pruning=false;});
			},2000).unref();
			return {stop,touch:()=>{job.lastRead=clock();},duration:timeline.duration,position:startOffset,quality,method:'Transcode',audio:[],
				cacheRoot:cacheRootPath,cacheBytes:job.cacheBytes,cacheBudget:job.cacheBudget,
				read:async file=>{
					if(job.stopped)throw fail('Playback expired.',410);job.lastRead=clock();
					if(file==='index.m3u8'){
						await parseRunPlaylist(job.active);await parseRunPlaylist(job.prefetch);
						return Buffer.from(catchupManifest(item,clock(),job.startOffset,
							{durations:job.durations,discontinuities:job.discontinuities,targetDuration:job.targetDuration}));
					}
					const match=/^segment(\d{9})\.ts$/.exec(file);if(!match)throw fail('Invalid stream resource.',400);
					const result=job.queue.then(()=>{if(job.stopped)throw fail('Playback expired.',410);return chunk(Number(match[1]));});job.queue=result.catch(()=>{});return result;
				}};
		}catch(error){await stop();throw error;}
	}
	return {start};
}
