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

test('a 4-hour TBA block overlapping a real programme keeps the real one, drops the TBA, no conflict',async()=>{
	const data=await parse(prog('To Be Announced',t(18),t(22))+prog('Real Show',t(19),t(20)));
	assert.equal(data.conflicts,0);
	assert.deepEqual(names(data),['Real Show']);
	const kept=data.channels[0].programmes[0];
	assert.equal(kept.Id,'quest-1:'+Date.parse('2026-10-22T19:00:00Z'));
	assert.equal(kept.StartDate,'2026-10-22T19:00:00.000Z');
	assert.equal(kept.EndDate,'2026-10-22T20:00:00.000Z');
	assertNoOverlap(data.channels[0].programmes);
});

test('two real programmes overlapping still drop both sides and count two conflicts',async()=>{
	const data=await parse(prog('A',t(18),t(19))+prog('B',t(18,30),t(20)));
	assert.equal(data.conflicts,2);
	assert.deepEqual(names(data),[]);
});

test('two TBA blocks overlapping keep the current behaviour: both dropped, two conflicts',async()=>{
	const data=await parse(prog('To Be Announced',t(18),t(19))+prog('TBA',t(18,30),t(20)));
	assert.equal(data.conflicts,2);
	assert.deepEqual(names(data),[]);
});

test('real / TBA / real chain resolves deterministically with no overlap in the output',async()=>{
	const data=await parse(prog('Real A',t(18),t(19))+prog('To Be Announced',t(18,30),t(20))+prog('Real B',t(19,30),t(20,30)));
	assert.equal(data.conflicts,0);
	assert.deepEqual(names(data),['Real A','Real B']);
	assertNoOverlap(data.channels[0].programmes);
});

test('placeholder spelling, case, whitespace and trailing punctuation variants all yield to a real programme',async()=>{
	for(const title of ['TBA','tba','To Be Announced','to be announced','  To Be Announced  ','To Be Announced.','TBA!','T.B.A.','To Be Announced…','To  Be  Announced']){
		const data=await parse(prog(title,t(18),t(22))+prog('Real Show',t(19),t(20)));
		assert.equal(data.conflicts,0,`variant: ${title}`);
		assert.deepEqual(names(data),['Real Show'],`variant: ${title}`);
	}
});

test('a real title that merely contains TBA is not treated as a placeholder',async()=>{
	const data=await parse(prog('TBA: The Beginning',t(18),t(19))+prog('Real Show',t(18,30),t(20)));
	assert.equal(data.conflicts,2);
	assert.deepEqual(names(data),[]);
});

test('a wide TBA block yields to every real programme it covers, preserving start order',async()=>{
	const data=await parse(
		prog('Early',t(18),t(18,30))+
		prog('To Be Announced',t(18,30),t(22))+
		prog('Mid',t(19),t(20))+
		prog('Late',t(20,30),t(21)));
	assert.equal(data.conflicts,0);
	assert.deepEqual(names(data),['Early','Mid','Late']);
	assertNoOverlap(data.channels[0].programmes);
});

test('non-overlapping listings are untouched by the placeholder rule',async()=>{
	const data=await parse(prog('To Be Announced',t(18),t(19))+prog('Real Show',t(19),t(20)));
	assert.equal(data.conflicts,0);
	assert.deepEqual(names(data),['To Be Announced','Real Show']);
});
