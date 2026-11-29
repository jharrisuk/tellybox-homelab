import test from 'node:test';
import assert from 'node:assert/strict';
import {parseEpg} from '../dispatcharr-guide.mjs';

// QUEST-style lineup: one normal channel mapped to the "quest" XMLTV id.
const channels=[{id:'quest-1',name:'QUEST',number:'12',epgId:'quest',nonstop:false}];
const now=Date.parse('2026-10-22T18:00:00Z');
const xml=text=>new Response(text).body;
const t=(h,m=0)=>`20261022${String(h).padStart(2,'0')}${String(m).padStart(2,'0')}00 +0000`;
const prog=(title,start,stop)=>`<programme channel="quest" start="${start}" stop="${stop}"><title>${title}</title></programme>`;
const parse=body=>parseEpg(xml('<tv>'+body+'</tv>'),channels,now);
const names=data=>data.channels[0].programmes.map(p=>p.Name);
const assertNoOverlap=programmes=>{
	for(let i=0;i<programmes.length;i++)for(let j=i+1;j<programmes.length;j++){
		const a=programmes[i],b=programmes[j];
		const overlap=Date.parse(a.StartDate)<Date.parse(b.EndDate)&&Date.parse(a.EndDate)>Date.parse(b.StartDate);
		assert.equal(overlap,false,`${a.Name} overlaps ${b.Name}`);
	}
};

test('a short 15-min row inside a 4-hour block drops the short row, keeps the block, 0 conflicts',async()=>{
	const data=await parse(prog('Long Live Event',t(18),t(22))+prog('Short Show',t(19),t(19,15)));
	assert.equal(data.conflicts,0);
	assert.deepEqual(names(data),['Long Live Event']);
	assertNoOverlap(data.channels[0].programmes);
});

test('a short row inside a 3-hour block keeps the existing drop-both behaviour at the threshold',async()=>{
	const data=await parse(prog('Three Hour Block',t(18),t(21))+prog('Short Show',t(19),t(19,15)));
	assert.equal(data.conflicts,2);
	assert.deepEqual(names(data),[]);
});

test('two overlapping non-contained reals still drop both sides and count two conflicts',async()=>{
	const data=await parse(prog('A',t(18),t(19))+prog('B',t(18,30),t(20)));
	assert.equal(data.conflicts,2);
	assert.deepEqual(names(data),[]);
});

test('TBA vs real is unchanged by the containment rule',async()=>{
	const data=await parse(prog('To Be Announced',t(18),t(22))+prog('Real Show',t(19),t(20)));
	assert.equal(data.conflicts,0);
	assert.deepEqual(names(data),['Real Show']);
	assertNoOverlap(data.channels[0].programmes);
});

test('a containment chain keeps only the longest container with no overlap in the output',async()=>{
	const data=await parse(
		prog('Outer Block',t(18),t(23))+
		prog('Inner Block',t(19),t(22))+
		prog('Innermost Show',t(19,30),t(20)));
	assert.equal(data.conflicts,0);
	assert.deepEqual(names(data),['Outer Block']);
	assertNoOverlap(data.channels[0].programmes);
});
