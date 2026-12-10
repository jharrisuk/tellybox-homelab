import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sourceVideoSupported } from './capabilities.mjs';
import { createDiagnosticsBuffer, createProducerProgress } from './producer-progress.mjs';

const failure = message => Object.assign(new Error(message), {status:502});
const LIVE_PRESETS = new Set(['veryfast', 'superfast', 'ultrafast']);
export const DEFAULT_LIVE_PRESET = 'ultrafast';
/** A true live upstream end gets three reopens (1s/2s/4s) inside a 15s budget. */
export const LIVE_RECONNECT_DELAYS = [1000, 2000, 4000];
export const LIVE_RECONNECT_BUDGET_MS = 15000;
/**
 * A live encoder that has not served a segment (a `.ts` read) for this long is
 * abandoned. Playlist polls are deliberately excluded: an app that keeps
 * refreshing index.m3u8 while paused or frozen must not hold the encoder and
 * its temp HLS directory open forever.
 */
export const LIVE_ENCODER_IDLE_MS = 120000;

/** The idle ceiling: an explicit option/env override wins when it is positive. */
export function liveEncoderIdleMs(value = process.env.TELLYBOX_LIVE_ENCODER_IDLE_MS) {
	const ms = Number(value);
	return Number.isFinite(ms) && ms > 0 ? ms : LIVE_ENCODER_IDLE_MS;
}

/**
 * Upstream deadlines for proxied media. The open deadline covers headers only.
 * The body-idle deadline is re-armed for every chunk, so a body that stops
 * producing is aborted instead of holding a transfer and its session forever.
 */
export const MEDIA_OPEN_TIMEOUT_MS = 60000;
export const MEDIA_BODY_IDLE_MS = 60000;
export const MEDIA_PLAYLIST_LIMIT_BYTES = 4 * 1024 * 1024;

export function createMediaDeadline({ controller, res, openMs = MEDIA_OPEN_TIMEOUT_MS, idleMs = MEDIA_BODY_IDLE_MS,
	onTimeout = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
	let openTimer = null, idleTimer = null, closed = false, timedOut = false;
	function clear(timer) { if (timer !== null) clearTimer(timer); return null; }
	function fire(reason) {
		if (closed || timedOut) return;
		timedOut = true;
		try { onTimeout(reason); } catch {}
		try { controller?.abort(); } catch {}
		// A body that already started must be destroyed: the client must never wait
		// on a response that will not produce another byte. Before headers the
		// response is left usable so the handler can answer 504.
		try { if (res && res.headersSent && !res.writableEnded && !res.destroyed && typeof res.destroy === 'function') res.destroy(); } catch {}
	}
	return {
		open(ms = openMs) {
			openTimer = clear(openTimer);
			// Deliberately ref'd: this timer is the only thing that will end a
			// stalled request, so it must never be dropped by an idle event loop.
			openTimer = setTimer(() => fire('open'), Math.max(1, Number(ms) || openMs));
			return this;
		},
		clearOpen() { openTimer = clear(openTimer); return this; },
		touch(ms = idleMs) {
			if (closed) return this;
			idleTimer = clear(idleTimer);
			idleTimer = setTimer(() => fire('idle'), Math.max(1, Number(ms) || idleMs));
			return this;
		},
		clearIdle() { idleTimer = clear(idleTimer); return this; },
		close() { closed = true; openTimer = clear(openTimer); idleTimer = clear(idleTimer); return this; },
		get timedOut() { return timedOut; }
	};
}

/** Read an upstream body with a hard byte ceiling instead of buffering it whole. */
export async function readBoundedStream(body, limit = MEDIA_PLAYLIST_LIMIT_BYTES, onChunk) {
	const chunks = [];
	let size = 0;
	if (!body) return Buffer.alloc(0);
	for await (const chunk of body) {
		if (typeof onChunk === 'function') onChunk();
		size += chunk?.length || 0;
		if (size > limit) throw Object.assign(Error('The upstream playlist was too large.'), { status: 502, code: 'MEDIA_PLAYLIST_TOO_LARGE' });
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

/** Live/direct and relay live share this preset; VOD and catchup keep theirs. */
export function livePreset(value = process.env.TELLYBOX_LIVE_PRESET) {
	return LIVE_PRESETS.has(value) ? value : DEFAULT_LIVE_PRESET;
}

export function mediaFile(value) {
	if (!/^(?:(?:index|video|captions-\d+)\.m3u8|segment\d+\.ts|caption-\d+-\d+\.vtt)$/.test(value)) throw Object.assign(Error('Invalid stream resource.'),{status:400});
	return value;
}

export function encodingArgs({codec,pixelFormat,profile,level,width,height,bitrate,frameRate,quality,compatibility,audioIndex,capabilities,preset,threads,blockers}={}) {
	if (compatibility && Array.isArray(blockers)) blockers.push('compatibility');
	const convert = Boolean(compatibility) || !sourceVideoSupported({codec,pixelFormat,profile,level,width,height,bitrate,frameRate,quality,capabilities,allowUnknownBitrate:true,blockers});
	const args = ['-hide_banner','-loglevel','error','-nostats','-progress','pipe:2','-fflags','+genpts+discardcorrupt','-probesize','2000000','-analyzeduration','2000000','-protocol_whitelist','pipe','-i','pipe:0',
		'-map','0:v:0','-map',Number.isInteger(audioIndex) ? `0:${audioIndex}` : '0:a:0?', '-sn','-dn'];
	if (convert) {
		const selectedPreset = LIVE_PRESETS.has(preset) ? preset : livePreset();
		const selectedThreads = Number.isInteger(threads) && threads >= 1 && threads <= 8 ? threads : 2;
		args.push('-c:v','libx264','-preset',selectedPreset,'-threads',String(selectedThreads),'-crf','23','-maxrate',String(quality),'-bufsize',String(quality*2),
			'-vf',"scale=w='min(1920,iw)':h=-2,format=yuv420p",'-r','25','-g','50','-keyint_min','50','-sc_threshold','0');
	} else args.push('-c:v','copy');
	args.push('-c:a','aac','-ac','2','-b:a','160k','-max_muxing_queue_size','2048','-f','hls','-hls_time','2','-hls_list_size','30',
		'-hls_delete_threshold','8','-hls_flags','delete_segments+temp_file','-hls_segment_filename','segment%09d.ts','index.m3u8');
	return {args,convert};
}

// Most live streams identify their first video track well before 512 KiB.
// Start with 256 KiB and read a second block only when ffprobe needs it.
export function probeTargets() { return [256 * 1024, 512 * 1024]; }
export function probeNeedsMore(info) {
	const streams = info?.streams || [];
	return !streams.some(stream => stream.codec_type === 'video') || !streams.some(stream => stream.codec_type === 'audio');
}

async function probe(buffer) {
	return new Promise(resolve => {
		const child = spawn('ffprobe',['-v','error','-probesize','2000000','-analyzeduration','2000000','-protocol_whitelist','pipe','-show_streams','-show_format','-of','json','pipe:0'],{stdio:['pipe','pipe','ignore']});
		let output = '';
		const timer = setTimeout(()=>child.kill('SIGKILL'),5000);
		child.stdout.on('data',chunk=>{if(output.length<200000)output+=chunk;});
		child.stdin.on('error',()=>{}); child.stdin.end(buffer);
		child.on('error',()=>{clearTimeout(timer);resolve({});});
		child.on('close',()=>{clearTimeout(timer);try{resolve(JSON.parse(output));}catch{resolve({});}});
	});
}

export function createDirectPlayer({origin, fetcher = fetch, maxSessions = 6, progressTimeoutMs = 60000, watchdogMs = 10000,
	reconnectDelays = LIVE_RECONNECT_DELAYS, reconnectBudgetMs = LIVE_RECONNECT_BUDGET_MS,
	liveOpenMs = 10000, encoderIdleMs = liveEncoderIdleMs(), logEvent = event => console.error(JSON.stringify(event)),
	now = Date.now, spawnProcess = spawn, readPlaylist = readFile, probeFn = probe} = {}) {
	const jobs = new Set();
	async function start(channel, options = {}) {
		if (jobs.size >= maxSessions) throw Object.assign(Error('All TV playback slots are busy. Stop another stream and try again.'),{status:503});
		const job = {controller:new AbortController(),directory:null,child:null,stopped:false,exited:false,exitCode:null,state:'playing',reconnecting:false,
			startedAt:now(),lastSegmentRead:now(),lastPlaylistRead:now(),progress:{},diagnostics:createDiagnosticsBuffer(),onStopped:options.onStopped,onState:options.onState};
		jobs.add(job);
		job.tracker = createProducerProgress({timeoutMs: progressTimeoutMs, now, onStall: () => { void stop(); }});
		function setState(state) {
			job.state = state;
			if (typeof job.onState === 'function') { try { job.onState(state); } catch {} }
		}
		async function stop() {
			if (job.stopped) return;
			job.stopped = true;
			job.tracker.stop();
			job.controller.abort(); clearInterval(job.watchdog); clearTimeout(job.startupTimer);
			if(job.child && job.child.exitCode === null) {
				job.child.kill('SIGTERM');
				await Promise.race([new Promise(resolve=>job.child.once('close',resolve)),new Promise(resolve=>setTimeout(resolve,1500))]);
				if(job.child.exitCode===null) job.child.kill('SIGKILL');
			}
			if(job.directory) await rm(job.directory,{recursive:true,force:true});
			jobs.delete(job);
			if (typeof job.onStopped === 'function') { try { job.onStopped(); } catch {} }
		}
		const open=signal=>options.openStream?options.openStream(signal):fetcher(new URL('/proxy/ts/stream/'+channel.id,origin),{redirect:'error',signal});
		let reader=null, reopenedFirst=null;
		function wait(ms) {
			return new Promise(resolve=>{
				if(job.stopped||job.controller.signal.aborted)return resolve();
				const timer=setTimeout(done,ms);
				function done(){clearTimeout(timer);job.controller.signal.removeEventListener('abort',done);resolve();}
				job.controller.signal.addEventListener('abort',done,{once:true});
			});
		}
		// The reopen deadline covers the open phase only. A separate controller is
		// used for it and is never left armed, so expiry cannot abort the body of a
		// successful reopen; the body stays bound to the session controller alone.
		function openWithin(factory, ms, initial=false) {
			const attempt=new AbortController();
			let timer=null;
			const expiry=new Promise((_,reject)=>{
				timer=setTimeout(()=>{attempt.abort();reject(initial?Object.assign(Error('The TV service took too long to answer.'),{status:504,code:'LIVE_OPEN_TIMEOUT'}):failure('The live stream did not reopen in time.'));},Math.max(1,ms));
				timer.unref?.();
			});
			return Promise.race([factory(AbortSignal.any([job.controller.signal,attempt.signal])),expiry])
				.finally(()=>{if(timer)clearTimeout(timer);});
		}
		// Wait for the first chunk of a reopened body without waiting forever.
		async function firstChunk(candidate, ms) {
			let timer=null;
			try {
				return await Promise.race([candidate.read().catch(()=>null),new Promise(resolve=>{
					timer=setTimeout(()=>resolve(null),Math.max(1,ms));timer.unref?.();
				})]);
			} finally { if(timer)clearTimeout(timer); }
		}
		// A relay live upstream can end without the session ending: reopen the
		// same channel with bounded backoff while the encoder and HLS output
		// stay alive. Finite (archive) inputs keep their end-of-input behaviour.
		async function reconnect() {
			if(job.stopped||options.finite||!options.openStream)return false;
			const deadline=now()+Math.min(LIVE_RECONNECT_BUDGET_MS,Math.max(0,Number(reconnectBudgetMs)||LIVE_RECONNECT_BUDGET_MS));
			job.reconnecting=true; setState('reconnecting');
			let reopened=false;
			try {
				for(const delay of reconnectDelays.slice(0,3)) {
					await wait(Math.max(0,Math.min(delay,deadline-now())));
					if(job.stopped||now()>=deadline)break;
					try {
						const response=await openWithin(signal=>open(signal),Math.max(1,deadline-now()));
						if(!response?.ok||!response.body){try{await response?.body?.cancel?.();}catch{}continue;}
						const candidate=response.body.getReader();
						// An accepted connection that produces no bytes is a failed
						// attempt: it must consume the retry budget, not reset it.
						const first=await firstChunk(candidate,Math.max(1,deadline-now()));
						if(!first||first.done||!first.value||first.value.byteLength===0){try{await candidate.cancel();}catch{}continue;}
						reader=candidate;reopenedFirst=Buffer.from(first.value);reopened=true;break;
					} catch {}
				}
			} finally {
				job.reconnecting=false;
				// Only a reopen that actually delivered data counts as progress.
				if(reopened){job.lastSegmentRead=now();job.lastPlaylistRead=now();job.tracker.resume();setState('playing');}
			}
			return reopened;
		}
		try {
			// Only a channel obtained from the trusted playlist can choose the input URL.
			if(!/^[a-f0-9-]{36}$/i.test(channel.id))throw failure('Invalid channel.');
			job.startupTimer=setTimeout(()=>{job.startupExpired=true;job.controller.abort();},45000);
			job.startupTimer.unref?.();
			job.watchdog=setInterval(()=>{
				if(job.reconnecting)return;
				// Playback liveness is measured in segments served, never in
				// playlist polls: a client that keeps refreshing index.m3u8 while
				// paused or frozen must not extend the encoder's life.
				if(now()-job.lastSegmentRead>encoderIdleMs) {
					try{logEvent({event:'live_encoder_stopped',reason:'no_segments',durationMs:Math.max(0,now()-job.startedAt),channelId:channel.id});}catch{}
					void stop(); return;
				}
				job.tracker.tick();
			}, Math.max(10, Math.min(10000, Number(watchdogMs) || 10000))).unref();
			// Bound time to headers separately from probing/encoding a slow but open source.
			let response;
			try {
				response=options.finite ? await open(job.controller.signal)
					: await openWithin(signal=>open(signal),liveOpenMs,true);
			} catch(error) {
				const cause=error?.cause?.code||error?.code;
				if(['ECONNREFUSED','ENOTFOUND','EHOSTUNREACH','ENETUNREACH'].includes(cause))
					throw Object.assign(Error('Cannot reach the TV service. Try again shortly.'),{status:503,code:'LIVE_NO_ROUTE'});
				throw error;
			}
			if(response.status===429) {
				void response.body?.cancel?.().catch(()=>{});
				throw Object.assign(Error('The TV provider is busy. Try again shortly.'),{status:503,code:'LIVE_PROVIDER_BUSY'});
			}
			if(!response.ok||!response.body)throw failure('Dispatcharr could not open this channel. Please try another channel.');
			reader=response.body.getReader(); const initial=[]; let bytes=0;
			const [firstTarget, fullTarget] = probeTargets();
			async function fill(target) {
				while(bytes<target) {
					const next=!options.finite&&bytes===0 ? await firstChunk(reader,liveOpenMs) : await reader.read();
					if(!next)throw Object.assign(Error('The TV service opened the channel but sent no media in time.'),{status:504,code:'LIVE_START_TIMEOUT'});
					if(next.done||!next.value?.byteLength)throw failure('This channel is currently unavailable.');
					initial.push(Buffer.from(next.value)); bytes+=next.value.byteLength;
				}
			}
			await fill(firstTarget);
			let buffer=Buffer.concat(initial), info=await probeFn(buffer), video=info.streams?.find(s=>s.codec_type==='video');
			if(probeNeedsMore(info)&&bytes<fullTarget) {
				await fill(fullTarget);
				buffer=Buffer.concat(initial); info=await probeFn(buffer); video=info.streams?.find(s=>s.codec_type==='video');
			}
			const audio=(info.streams||[]).filter(s=>s.codec_type==='audio');
			const selected=audio.find(s=>s.index===options.audioIndex);
			const copyBlockers=[];
			const encoding=encodingArgs({codec:video?.codec_name,pixelFormat:video?.pix_fmt,profile:video?.profile,level:video?.level,width:video?.width,height:video?.height,
				frameRate:video?.r_frame_rate||video?.avg_frame_rate,bitrate:Number(info.format?.bit_rate)||Number(video?.bit_rate)||0,quality:options.quality||20000000,compatibility:options.compatibility,
				audioIndex:selected?.index,capabilities:options.capabilities,blockers:copyBlockers});
			// Archive playback is paced and retains ten minutes; a long programme cannot fill the disk.
			if(options.finite){encoding.args.splice(encoding.args.indexOf('-i'),0,'-readrate','1');encoding.args[encoding.args.indexOf('-hls_list_size')+1]='300';}
			job.directory=await mkdtemp(path.join(os.tmpdir(),'tellybox-tv-'));
			job.child=spawnProcess('ffmpeg',encoding.args,{cwd:job.directory,stdio:['pipe','ignore','pipe']});
			try{logEvent({event:'live_encoder_started',channelId:channel.id,method:encoding.convert?'Transcode':'Remux'});}catch{}
			job.child.on('error',()=>void stop());
			job.child.on('close',(code)=>{job.exited=true;job.exitCode=Number(code)||0;job.tracker.exit(code);if(!job.stopped)void stop();});
			job.child.stderr?.setEncoding?.('utf8');
			let stderrBuffer='';
			job.child.stderr?.on('data',chunk=>{
				stderrBuffer+=chunk;
				let newline;
				while((newline=stderrBuffer.indexOf('\n'))>=0) {
					const line=stderrBuffer.slice(0,newline).trim(); stderrBuffer=stderrBuffer.slice(newline+1);
					if(!line)continue;
					const match=/^([a-z_]+)=(.*)$/.exec(line);
					if(match&&['frame','fps','out_time_us','out_time_ms','speed','progress'].includes(match[1]))job.progress[match[1]]=match[2];
					else job.diagnostics.push(line);
				}
				if(stderrBuffer.length>8192)stderrBuffer=stderrBuffer.slice(-8192);
			});
			job.child.stdin.on('error',()=>{});
			const input=Readable.from((async function*(){yield buffer;while(!job.stopped){
				if(reopenedFirst){const head=reopenedFirst;reopenedFirst=null;yield head;continue;}
				let next;
				try{next=await reader.read();}catch(error){if(options.finite||!options.openStream||job.stopped)throw error;next={done:true};}
				if(next.done){if(options.finite||!options.openStream)break;if(await reconnect())continue;if(!job.stopped)void stop();break;}
				yield Buffer.from(next.value);
			}})());
			void pipeline(input,job.child.stdin,{signal:job.controller.signal}).catch(()=>{if(!job.stopped)void stop();});
			let playlist;
			while(!job.stopped&&!job.exited&&!job.startupExpired) {
				try { playlist=await readPlaylist(path.join(job.directory,'index.m3u8'),'utf8'); if(playlist.includes('.ts'))break; } catch {}
				await new Promise(resolve=>setTimeout(resolve,150));
			}
			clearTimeout(job.startupTimer); job.startupTimer=null;
			if(!playlist?.includes('.ts')||job.stopped||job.startupExpired)throw failure('This channel did not start. Please try again or choose another channel.');
			job.tracker.observe(playlist);
			return {stop, method:encoding.convert?'Transcode':'Remux', videoCodec:video?.codec_name||'', audioCodec:'aac', copyBlockers,
				audio:audio.map((s,i)=>({index:s.index,label:s.tags?.language||`Audio ${i+1}`,selected:s.index===(selected?.index??audio[0]?.index)})),
				diagnostics:()=>job.diagnostics.text(),
				read:async (file, options={}) => {
					mediaFile(file);if(job.stopped||job.exited)throw Object.assign(Error('Playback expired.'),{status:410});
					const content=await readPlaylist(path.join(job.directory,file));
					// A served segment is playback; anything else (the playlist, captions)
					// is a poll and only recorded for diagnostics. A HEAD probe or an
					// empty segment body is not playback and must not extend encoder
					// life, and neither must a failed segment read.
					if(!options.head) {
						if(file.endsWith('.ts')) { if(content?.length>0) job.lastSegmentRead=now(); }
						else job.lastPlaylistRead=now();
					}
					if(file==='index.m3u8')job.tracker.observe(content.toString());return content;}};
		} catch(error) {await stop();if(job.startupExpired)throw Object.assign(Error('The channel did not start in time.'),{status:504,code:'LIVE_START_TIMEOUT'});if(['LIVE_NO_ROUTE','LIVE_PROVIDER_BUSY','LIVE_OPEN_TIMEOUT','LIVE_START_TIMEOUT'].includes(error.code))throw error;const wrapped=failure(error.status ? error.message : 'Dispatcharr could not prepare this channel. Please try again.');wrapped.cause=error;throw wrapped;}
	}
	return {start};
}
