import { guideGridStart } from './guide-projection.mjs';
import sax from 'sax';
import {readFile,writeFile,rename} from 'node:fs/promises';
import {broadcastEpisode} from './broadcast-resume.mjs';
import {createGuideArchive} from './guide-archive.mjs';

export const channelGroupName=value=>String(value||'Other').replace(/^UK\b\s*[|:\-]?\s*/i,'').trim()||'Other';

// XMLTV offsets describe the broadcast time, independently of the browser's zone.
export function xmltvTime(value) {
	const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\s*(?:([+-])(\d{2})(\d{2})|Z)?$/.exec(String(value || '').trim());
	if (!m) return NaN;
	const [, y, mo, d, h, mi, s, sign, oh = '0', om = '0'] = m;
	const date = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
	if (date.getUTCFullYear() !== +y || date.getUTCMonth() !== +mo - 1 || date.getUTCDate() !== +d || +h > 23 || +mi > 59 || +s > 59 || +oh > 23 || +om > 59) return NaN;
	return date.valueOf() - (sign === '-' ? -1 : 1) * (+oh * 60 + +om) * 60000;
}

export function channelView(channel) {
	const logo = /^\/api\/channels\/logos\/(\d+)\/cache\/$/.exec(channel.logo || '');
	// The provider fallback is resolved by the server from the playlist; the
	// browser only ever receives this same-origin artwork route.
	// Only advertise artwork that exists. Advertising the route for every
	// channel made clients request an image for each of the ~1,800 guide rows,
	// and that request storm starved playback. The route still serves a
	// generated tile when one is asked for, but nothing asks unless a real logo
	// or provider logo is present.
	const artwork = logo || channel.sourceLogo
		? '/api/dispatcharr/channels/' + channel.id + '/image' + (logo ? '?v=' + logo[1] : '')
		: undefined;
	return { Id:'dispatch-live-' + channel.id, Name:channel.name, Type:'TvChannel', ChannelNumber:channel.number, Group:channelGroupName(channel.group),
		Nonstop:channel.nonstop, Provider:'Dispatcharr', ...(artwork ? { Artwork:artwork } : {}), ImageTags:{} };
}

// Coarse "To Be Announced"/TBA blocks carry no real programme identity. When one
// overlaps a genuine listing it is the placeholder that yields, not both rows.
const isPlaceholderTitle = value => /^\s*(?:to\s+be\s+announced|t\.?\s*b\.?\s*a\.?)[\s.!?…]*$/i.test(String(value ?? ''));

// A real container longer than this is allowed to absorb a shorter real row it
// wholly contains (e.g. a live-event block emitted alongside the base schedule).
const GUIDE_CONTAINER_MS = 3 * 3600000;

export async function parseEpg(body, channels, now = Date.now(), historyDays = 0) {
	const until = now + Math.max(1, historyDays) * 86400000;
	const wanted = new Set(channels.filter(c => !c.nonstop).map(c => c.epgId).filter(Boolean));
	const listings = new Map([...wanted].map(id => [id, new Map()]));
	const parser = sax.parser(true, { trim:false, normalize:false });
	let current, field, depth = 0, fieldDepth = 0, bytes = 0, invalid = 0;
	parser.ondoctype = () => { throw Error('Unsupported guide document.'); };
	parser.onopentag = tag => {
		depth++;
		if (tag.name === 'programme') {
			const start = xmltvTime(tag.attributes.start), end = xmltvTime(tag.attributes.stop);
			current = wanted.has(tag.attributes.channel) && start < until && end > now - historyDays * 86400000 && end > start
				? { channel:tag.attributes.channel, start, end, title:'', description:'' } : null;
			if (wanted.has(tag.attributes.channel) && (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)) invalid++;
		} else if (current && ['title', 'desc', 'sub-title', 'episode-num', 'category', 'date'].includes(tag.name) && !field) {
			field = { name:tag.name, text:'', system:tag.attributes.system, english:/^en(?:g|-|$)/i.test(tag.attributes.lang || '') }; fieldDepth = depth;
		}
	};
	const text = value => { if (field) field.text = (field.text + value).slice(0, 12000); };
	parser.ontext = text; parser.oncdata = text;
	parser.onclosetag = name => {
		if (field && depth === fieldDepth) {
			const value=field.text.trim();
			if(field.name==='episode-num') {
				if(['xmltv_ns','onscreen'].includes(field.system))Object.assign(current,broadcastEpisode(value,field.system));
			} else if(field.name==='category') {
				if(/^(?:film|movie|cinema)$/i.test(value))current.IsMovie=true;
			} else if(field.name==='date') {
				if(/^(?:19|20)\d{2}(?:\d{4})?$/.test(value))current.ProductionYear=Number(value.slice(0,4));
			} else {
				const key={title:'title',desc:'description','sub-title':'EpisodeTitle'}[field.name];
				if (!current[key] || field.english) current[key] = value;
			}
			field = null;
		}
		if (name === 'programme' && current) {
			if (current.title) listings.get(current.channel).set(current.start + ':' + current.end + ':' + current.title, current);
			current = null;
		}
		depth--;
	};
	const decoder = new TextDecoder();
	for await (const chunk of body) {
		bytes += chunk.byteLength;
		if (bytes > 80 * 1024 * 1024) throw Error('Guide is larger than supported.');
		parser.write(decoder.decode(chunk, { stream:true }));
	}
	parser.write(decoder.decode()).close();
	let conflicts = 0;
	const result = channels.filter(c => !c.nonstop).map(channel => {
		const entries = [...(listings.get(channel.epgId)?.values() || [])].sort((a,b) => a.start - b.start || a.end - b.end);
		// Ambiguous overlapping listings are omitted, rather than choosing an invented winner.
		// Two exceptions:
		//  - a placeholder block overlapping a real programme drops only the placeholder and
		//    keeps the real listing, without counting a conflict; real-vs-real and
		//    placeholder-vs-placeholder overlaps still drop both sides and count as before.
		//  - a short real programme wholly contained in a much longer (>3h) real container is
		//    dropped in favour of the container (e.g. a live-event block over the base schedule),
		//    again without counting a conflict. Containers of <=3h keep the split-friendly
		//    drop-both behaviour.
		const programmes = entries.filter((entry, i) => {
			const overlapping = entries.filter((other, j) => j !== i && other.start < entry.end && other.end > entry.start);
			if (!overlapping.length) return true;
			const placeholder = isPlaceholderTitle(entry.title);
			if (!placeholder) {
				// A real row wholly contained in a >3h real container yields to the container.
				if (overlapping.some(other => !isPlaceholderTitle(other.title) && other.start <= entry.start && entry.end <= other.end && (other.end - other.start) > (entry.end - entry.start) && (other.end - other.start) > GUIDE_CONTAINER_MS)) return false;
				const ambiguous = overlapping.some(other => {
					if (isPlaceholderTitle(other.title) !== placeholder) return false;
					// A >3h container keeping its slot over a shorter contained row is not a conflict.
					return !(entry.start <= other.start && other.end <= entry.end && (entry.end - entry.start) > (other.end - other.start) && (entry.end - entry.start) > GUIDE_CONTAINER_MS);
				});
				if (ambiguous) { conflicts++; return false; }
				return true;
			}
			const ambiguous = overlapping.some(other => isPlaceholderTitle(other.title) === placeholder);
			if (ambiguous) { conflicts++; return false; }
			return false;
		}).map(entry => ({ Id:channel.id + ':' + entry.start, Name:entry.title, Overview:entry.description, StartDate:new Date(entry.start).toISOString(), EndDate:new Date(entry.end).toISOString(),
			...(entry.EpisodeTitle?{EpisodeTitle:entry.EpisodeTitle}:{}),...(Number.isInteger(entry.ParentIndexNumber)?{ParentIndexNumber:entry.ParentIndexNumber,IndexNumber:entry.IndexNumber}:{}),
			...(entry.IsMovie?{IsMovie:true,...(entry.ProductionYear?{ProductionYear:entry.ProductionYear}:{})}:{}) }));
		return { ...channelView(channel), programmes };
	});
	const signatures=new Map();
	for(const channel of result) {
		if(channel.programmes.length<3)continue;
		const signature=JSON.stringify(channel.programmes.slice(0,3).map(p=>[p.Name,p.StartDate,p.EndDate]));
		signatures.set(signature,[...(signatures.get(signature)||[]),channel]);
	}
	const sharedSchedules=[...signatures.values()].filter(group=>group.length>1);
	for(const group of sharedSchedules)for(const channel of group)channel.GuideWarning='This channel shares an identical schedule with other channels. Its guide mapping may need checking.';
	return { channels:result, until, invalid, conflicts, sharedSchedules:sharedSchedules.map(group=>group.map(c=>c.Name)), current:result.filter(c => c.programmes.some(p => Date.parse(p.StartDate) <= now && Date.parse(p.EndDate) > now)).length };
}

export function createDispatcharrGuide(dispatcharr, fetcher = fetch, clock = Date.now, file = '', { archiveFile = '', archiveDays = 8 } = {}) {
	let cached, pending, lastAttempt = 0;
	// Catch-up history does not depend on Dispatcharr keeping it: past programmes
	// seen in any refresh are folded into this rolling archive.
	const archive = archiveFile ? createGuideArchive({ file: archiveFile, clock, retentionDays: archiveDays }) : null;
	const restored=file?readFile(file,'utf8').then(text=>{const value=JSON.parse(text);if(Array.isArray(value.channels)&&clock()-value.fetchedAt<24*3600000)cached=value;})
		.then(()=>{if(archive&&cached)void archive.ready.then(()=>{archive.merge(cached.channels);void archive.flush();}).catch(()=>{});})
		.catch(()=>{}):Promise.resolve();
	async function refresh(force = false) {
		await restored;
		if (pending) return pending;
		if (cached && clock() - lastAttempt < (force ? 10000 : 120000)) return cached;
		lastAttempt = clock();
		pending = (async () => {
			const channels = await dispatcharr.channels();
			try {
				const response = await fetcher(new URL('/output/epg?days=8&prev_days=7', dispatcharr.origin), { redirect:'error', signal:AbortSignal.timeout(45000) });
				if (!response.ok) throw Error('Guide unavailable');
				const data = await parseEpg(response.body, channels, clock(), 8);
				cached = { ...data, historyDays:8, fetchedAt:clock(), available:true, stale:false, provider:'Dispatcharr' };
				if (archive) { try { await archive.ready; archive.merge(data.channels); void archive.flush(); } catch {} }
				if(file)try{await writeFile(file+'.tmp',JSON.stringify(cached),{mode:0o600});await rename(file+'.tmp',file);}catch{}
			} catch {
				const previous = new Map((cached?.channels || []).map(c => [c.Id, c]));
				cached = { channels:channels.filter(c => !c.nonstop).map(c => ({ ...channelView(c), programmes:previous.get('dispatch-live-' + c.id)?.programmes.filter(p => Date.parse(p.EndDate) > guideGridStart(clock())) || [] })),
					fetchedAt:cached?.fetchedAt || 0, available:false, stale:true, provider:'Dispatcharr', until:clock()+6*3600000 };
			}
			return cached;
		})();
		try { return await pending; } finally { pending = null; }
	}
	const get=async(force=false, grid=false)=>{
		await restored;
		if(force||!cached)await refresh(force);
		if(clock()-cached.fetchedAt>120000)void refresh().catch(()=>{});
		const from = grid ? guideGridStart(clock()) : clock();
		return {...cached,refreshing:Boolean(pending),channels:cached.channels.map(c=>({...c,Group:channelGroupName(c.Group),programmes:c.programmes.filter(p=>Date.parse(p.EndDate)>from)}))};
	};
	get.archive=async()=>{
		await restored;
		if(!cached||cached.historyDays!==8||clock()-cached.fetchedAt>120000)await refresh(true);
		if(!archive)return cached;
		try{
			await archive.ready;
			return {...cached,channels:archive.snapshot(cached.channels)};
		}catch{return cached;}
	};
	return get;
}
