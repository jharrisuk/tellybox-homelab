// Remote screen reservations. Counted per linked account, never per app token.
// acquire() is synchronous, so the count and insert cannot be interleaved by async
// preparation. Downloads and exempt viewers never reserve a screen.
export const SESSION_LIMIT='SESSION_LIMIT';
export const SESSION_PREPARING='SESSION_PREPARING';
const busy=(message,device)=>Object.assign(Error(message),{status:429,code:SESSION_LIMIT,retry:true,retryAfter:5,...(device?{device}:{})});
const preparing=()=>Object.assign(Error('This account is starting a stream on another screen. Try again in a moment.'),{status:409,code:SESSION_PREPARING,retry:true,retryAfter:3});
export function createSessionLimits({accountLimits,clock=Date.now,exists=()=>true,idleMs=90000,preparedMs=45000,pendingMs=60000,pendingHoldMs=2*60000}={}){
	const bySession=new Map(),byAccount=new Map();
	const exempt=(viewer,admin)=>Boolean(admin||viewer?.local||viewer?.home);
	const limitFor=key=>accountLimits.maxSessions(key);
	function active(key){return byAccount.get(key)?.size||0;}
	function detach(id){
		const entry=bySession.get(id);if(!entry)return null;
		bySession.delete(id);
		const members=byAccount.get(entry.key);
		if(members){members.delete(id);if(!members.size)byAccount.delete(entry.key);}
		return entry;
	}
	function release(id){return Boolean(detach(id));}
	function message(limit){
		return limit===1
			?'This account is already watching on another screen. Stop playback there before starting here.'
			:`This account is already watching on ${limit} screens. Stop playback on one of them before starting here.`;
	}
	// A device name is the only viewer detail ever repeated back. Never fall back
	// to an account email or person id: if no name is known, use the generic text.
	const deviceName=entry=>String(entry?.viewer?.deviceName||'').replace(/[\u0000-\u001f\u007f]+/g,' ').trim().replace(/\s+/g,' ').slice(0,80);
	const recency=entry=>Math.max(Number(entry.at)||0,Number(entry.media)||0,Number(entry.heartbeat)||0);
	function blockers(key){return [...(byAccount.get(key)||[])].map(id=>bySession.get(id)).filter(Boolean);}
	// A pending reservation is a preparation, not a screen someone is watching.
	// Describing it as busy is what told viewers to stop playback that did not
	// exist, so the refusal depends on what the blockers actually are.
	function refusal(key,limit){
		const entries=blockers(key);
		if(entries.length&&entries.every(entry=>entry.pending))return preparing();
		const watching=entries.filter(entry=>entry.started&&deviceName(entry)).sort((a,b)=>recency(b)-recency(a));
		const name=watching.length?deviceName(watching[0]):'';
		return name?busy(`This account is already watching on ${name}. Stop playback there before starting here.`,name):busy(message(Math.max(limit,entries.length)));
	}
	// One sweep shared by the 15 s tick and acquire(). Capacity must never be
	// checked against a reservation that the next tick would have released.
	function sweep(now=clock()){
		for(const [id,entry] of bySession){
			// Pending preparation is not in the sessions map yet. Only its bounded
			// TTL may release it.
			if(entry.pending){
				if(now-entry.at>=pendingMs||now-entry.since>=pendingHoldMs)release(id);
				continue;
			}
			if(!exists(id)){release(id);continue;}
			// A prepared or warm-up session that never played must not hold a screen.
			if(!entry.started&&now-entry.at>=preparedMs){release(id);continue;}
			if(now-Math.max(entry.at,entry.media,entry.heartbeat)>=idleMs)release(id);
		}
	}
	function acquire(id,viewer,{admin=false,download=false,pending=false}={}){
		const key=download?'':accountLimits.key(viewer);
		// Exempt viewers still take no reservation. An unlimited account is not
		// exempt: its remote screens are tracked so a later finite cap can preserve
		// them and reject new sessions.
		if(exempt(viewer,admin)||!key){detach(id);return null;}
		// Sweep before counting so an expired reservation cannot block a request
		// between ticks. A prior entry for this same session may also have expired.
		const now=clock();
		sweep(now);
		const prior=bySession.get(id);
		// The same session may refresh its own slot even if an administrator has
		// since lowered the cap. A different account is a new transition and must
		// find free capacity.
		if(prior&&prior.key===key){prior.viewer=viewer;return prior;}
		if(prior)detach(id);
		const limit=limitFor(key);
		if(limit>0&&active(key)>=limit)throw refusal(key,limit);
		const entry={id,key,viewer,at:now,since:now,media:0,heartbeat:0,started:false,pending:Boolean(pending),admin:Boolean(admin)};
		bySession.set(id,entry);
		if(!byAccount.has(key))byAccount.set(key,new Set());
		byAccount.get(key).add(id);
		return entry;
	}
	// Preparation holds a pending reservation until the session exists. Without
	// this explicit commit the next sweep could mistake a slow preparation for a
	// failed one and admit a second stream.
	function commit(id){
		const entry=bySession.get(id);if(!entry)return false;
		entry.pending=false;entry.at=clock();
		return true;
	}
	// A live preparation may legitimately outlive the pending TTL (tail probes,
	// subtitle lookup, relay prepare). Refresh keeps a slow-but-live preparation
	// counted. The total hold is capped so a hung preparation still expires.
	function refresh(id){
		const entry=bySession.get(id);
		if(!entry||!entry.pending)return false;
		if(clock()-entry.since>=pendingHoldMs)return false;
		entry.at=clock();
		return true;
	}
	// Publishing is only allowed while a reservation is held. A reservation can
	// expire during preparation, so re-acquire atomically here; a full account
	// throws the existing busy error and the caller can revoke what it prepared.
	async function hold(id,viewer,{admin=false,download=false,onRefuse}={}){
		let entry;
		try{entry=acquire(id,viewer,{admin,download});}
		catch(error){
			// Nothing was published, so the preparation's pending entry must not
			// outlive the refusal even if the caller forgets to release it.
			release(id);
			if(typeof onRefuse==='function'){try{await onRefuse(error);}catch{}}
			throw error;
		}
		if(entry){entry.pending=false;entry.at=clock();}
		return true;
	}
	// Re-resolve linked accounts on every heartbeat and media request. A move to a
	// different account must acquire that account's capacity; it is never bypassed.
	function touch(id,viewer,{admin=false,download=false,media=false,heartbeat=false,started=false}={}){
		const entry=acquire(id,viewer,{admin,download});
		if(!entry)return null;
		const now=clock();
		entry.pending=false;
		entry.viewer=viewer;
		if(media){entry.media=now;entry.started=true;}
		if(heartbeat)entry.heartbeat=now;
		if(started)entry.started=true;
		return entry;
	}
	function count(viewer,{admin=false}={}){
		if(exempt(viewer,admin))return 0;
		const key=accountLimits.key(viewer);
		return key?active(key):0;
	}
	const media=(id,viewer,options={})=>touch(id,viewer,{...options,media:true});
	const heartbeat=(id,viewer,options={})=>touch(id,viewer,{...options,heartbeat:true});
	const tick=()=>sweep();
	return {acquire,commit,refresh,hold,release,touch,count,tick,active,media,heartbeat,snapshot:()=>[...bySession.values()].map(entry=>({...entry}))};
}
