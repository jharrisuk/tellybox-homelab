import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readdir,readFile,rm,stat,utimes,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {CATCHUP_CACHE_DEFAULT,catchupCacheRoot,createCatchupPlayer,sweepCatchupCache} from '../catchup-player.mjs';

const base=Date.parse('2026-11-20T20:00:00Z');
const item={StartDate:new Date(base).toISOString(),EndDate:new Date(base+600000).toISOString()};
const channel={id:'01234567-0123-0123-0123-012345678901'};
const other={id:'11234567-0123-0123-0123-012345678902'};
const now=()=>base+900000;
const ffmpeg=spawnSync('ffmpeg',['-version']).status===0;

test('the catch-up cache defaults to /var/cache/tellybox/catchup and honours the env override',async()=>{
	assert.equal(CATCHUP_CACHE_DEFAULT,'/var/cache/tellybox/catchup');
	assert.equal(catchupCacheRoot({}),'/var/cache/tellybox/catchup');
	assert.equal(catchupCacheRoot({CATCHUP_CACHE_DIR:'/srv/tellybox-cache'}),'/srv/tellybox-cache');
	assert.equal(catchupCacheRoot({CATCHUP_CACHE_DIR:'   '}),'/var/cache/tellybox/catchup');
	const root=await mkdtemp(path.join(os.tmpdir(),'catchup-env-'));
	const previous=process.env.CATCHUP_CACHE_DIR;
	process.env.CATCHUP_CACHE_DIR=path.join(root,'from-env');
	try{
		const service=createCatchupPlayer({clock:now});
		const session=await service.start(channel,item);
		try{assert.equal(session.cacheRoot,path.resolve(process.env.CATCHUP_CACHE_DIR));}
		finally{await session.stop();}
	}finally{
		if(previous===undefined)delete process.env.CATCHUP_CACHE_DIR;else process.env.CATCHUP_CACHE_DIR=previous;
		await rm(root,{recursive:true,force:true});
	}
});

test('per-session cache dirs are isolated, 0700, and removed on stop',async()=>{
	const root=await mkdtemp(path.join(os.tmpdir(),'catchup-dirs-'));
	const service=createCatchupPlayer({cacheRoot:root,maxSessions:2,clock:now});
	const first=await service.start(channel,item);
	const second=await service.start(other,item);
	try{
		const rootInfo=await stat(root);
		assert.equal(rootInfo.mode&0o777,0o700,'The cache root must be 0700');
		const names=(await readdir(root)).filter(name=>name.startsWith('catchup-')).sort();
		assert.equal(names.length,2,'Each session gets its own directory');
		assert.notEqual(names[0],names[1]);
		for(const name of names){
			const info=await stat(path.join(root,name));
			assert.equal(info.mode&0o777,0o700,'A session directory must be 0700');
			assert.equal((await readFile(path.join(root,name,'owner'),'utf8')).trim(),String(process.pid));
		}
	}finally{
		await first.stop();await second.stop();
	}
	assert.deepEqual((await readdir(root)).filter(name=>name.startsWith('catchup-')),[],'Stopped sessions remove their directory');
	await rm(root,{recursive:true,force:true});
});

test('the startup sweep removes only old, ownerless catch-up directories',async()=>{
	const root=await mkdtemp(path.join(os.tmpdir(),'catchup-sweep-'));
	const old=Date.now()-2*3600000,young=Date.now();
	const make=async(name,pid)=>{
		const directory=path.join(root,name);
		await mkdir(directory,{mode:0o700});
		if(pid!==undefined)await writeFile(path.join(directory,'owner'),String(pid));
		await utimes(directory,old/1000,old/1000);
		return directory;
	};
	const dead=await make('catchup-127-dead',999999);
	const live=await make('catchup-127-live',process.pid);
	const fresh=await make('catchup-127-fresh',999999);
	await utimes(fresh,young/1000,young/1000);
	const otherDirectory=await make('not-a-catchup-dir',999999);
	const removed=await sweepCatchupCache(root,{now:Date.now()});
	assert.deepEqual(removed,['catchup-127-dead']);
	await assert.rejects(stat(dead),/ENOENT/,'An old dir with no live owner is removed');
	await stat(live);await stat(fresh);await stat(otherDirectory);
	// An old directory with a live owner in this process is also protected.
	const before=(await readdir(root)).sort();
	const removedAgain=await sweepCatchupCache(root,{now:Date.now()});
	assert.deepEqual(removedAgain,[]);
	assert.deepEqual((await readdir(root)).sort(),before);
	await rm(root,{recursive:true,force:true});
});

test('the first player use sweeps its cache root before creating a session',async()=>{
	const root=await mkdtemp(path.join(os.tmpdir(),'catchup-startup-sweep-'));
	const old=Date.now()-2*3600000;
	const dead=path.join(root,'catchup-999-dead');
	await mkdir(dead,{mode:0o700});
	await writeFile(path.join(dead,'owner'),'999999');
	await utimes(dead,old/1000,old/1000);
	const service=createCatchupPlayer({cacheRoot:root,clock:now});
	const session=await service.start(channel,item);
	try{
		await assert.rejects(stat(dead),/ENOENT/,'Startup must sweep the abandoned directory');
		assert.equal((await readdir(root)).filter(name=>name.startsWith('catchup-')).length,1,'The new session directory remains');
	}finally{await session.stop();await rm(root,{recursive:true,force:true});}
});

test('low free space fails the session with a clear 507 error before any provider call',async()=>{
	const root=await mkdtemp(path.join(os.tmpdir(),'catchup-space-'));
	const events=[];let opens=0;
	const service=createCatchupPlayer({cacheRoot:root,clock:now,freeBytes:()=>1024*1024,onWindow:record=>events.push(record),
		openArchive:async()=>{opens++;throw Error('provider must not be called');}});
	const session=await service.start(channel,item,0,{quality:2000000});
	try{
		await assert.rejects(session.read('segment000000000.ts'),error=>{
			assert.equal(error.status,507);
			assert.match(error.message,/cache is low on space/i);
			assert.match(error.message,/free disk space/i);
			return true;
		});
		assert.equal(opens,0,'The guard must run before the provider session');
		const cacheEvents=events.filter(event=>event.event==='catch-up-cache');
		assert.equal(cacheEvents.length,1,'The free-space figure is logged once');
		assert.equal(cacheEvents[0].freeBytes,1024*1024);
		assert.equal(cacheEvents[0].requiredBytes,2*75000000+1024*1024*1024);
	}finally{await session.stop();await rm(root,{recursive:true,force:true});}
});

test('every quality rung stores one full window; no silent cap breaks the guarantee',async()=>{
	const root=await mkdtemp(path.join(os.tmpdir(),'catchup-budget-'));
	const service=createCatchupPlayer({cacheRoot:root,clock:now});
	try{
		for(const [quality,budget] of [[2000000,75000000],[8000000,300000000],[20000000,750000000],[80000000,3000000000]]){
			const session=await service.start(channel,item,0,{quality});
			try{
				assert.equal(session.cacheBudget,budget,quality+' budget');
				assert.equal(session.cacheBytes,budget,quality+' must store a full window');
			}finally{await session.stop();}
		}
	}finally{await rm(root,{recursive:true,force:true});}
});

test('a zero-segment encoder failure fails fast instead of waiting for the deadline',{skip:!ffmpeg,timeout:20000},async()=>{
	const root=await mkdtemp(path.join(os.tmpdir(),'catchup-empty-'));
	const events=[];let opens=0;
	const service=createCatchupPlayer({cacheRoot:root,clock:now,startTimeoutMs:5000,paceInput:false,onWindow:record=>events.push(record),
		openArchive:async()=>{opens++;return {open:async()=>new Response(new Uint8Array([0x47,0,0])),stop:async()=>{}};}});
	const session=await service.start(channel,item);
	const started=Date.now();
	try{
		await assert.rejects(session.read('segment000000000.ts'),error=>{
			assert.equal(error.status,502);
			assert.match(error.message,/did not supply this position in time/i);
			return true;
		});
		const elapsed=Date.now()-started;
		assert.ok(elapsed<4000,'A zero-segment failure must not wait for the 5 s deadline: '+elapsed+' ms');
		assert.equal(opens,1);
		await new Promise(resolve=>setTimeout(resolve,300));
		assert.ok(events.some(record=>record.event==='catch-up-window'&&record.segments===0),'The empty run must be logged');
	}finally{await session.stop();await rm(root,{recursive:true,force:true});}
});
test('a failed start unwinds through the shaped cache error, not a ReferenceError',async()=>{
	const parent=await mkdtemp(path.join(os.tmpdir(),'catchup-blocked-'));
	const blocked=path.join(parent,'blocked');
	await writeFile(blocked,'not a directory');
	try{
		const service=createCatchupPlayer({cacheRoot:blocked,clock:now});
		await assert.rejects(service.start(channel,item),error=>{
			assert.equal(error.status,503,'A failed start must keep its shaped status');
			assert.match(error.message,/cache is not writable/i);
			assert.doesNotMatch(error.message,/stop is not defined/i);
			return true;
		});
	}finally{await rm(parent,{recursive:true,force:true});}
});
test('the production player contains no os.tmpdir segment path',async()=>{
	const source=await readFile(new URL('../catchup-player.mjs',import.meta.url),'utf8');
	assert.doesNotMatch(source,/os\.tmpdir/);
	assert.doesNotMatch(source,/tellybox-catchup-/);
	assert.match(source,/\/var\/cache\/tellybox\/catchup/);
});
