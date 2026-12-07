import test from 'node:test';
import assert from 'node:assert/strict';
import { projectGuide } from '../guide-projection.mjs';

const hour = 3600000;
const programme = (start,end) => ({Id:String(start),StartDate:new Date(start*hour).toISOString(),EndDate:new Date(end*hour).toISOString()});
const series = [programme(-1,0),programme(-1,1),programme(7,9),programme(8.5,10),programme(25,26)];
const guide = {available:true, channels:[{Id:'one',programmes:series},{Id:'two',programmes:[]}]};
test('grid keeps overlapping programmes and empty channels in order without mutating the full snapshot',()=>{
	const result = projectGuide(guide,{window:'grid'},0);
	assert.deepEqual(result.channels[0].programmes,series.slice(1,3));
	assert.deepEqual(result.channels[1],guide.channels[1]);
	assert.equal(result.gridUntil,8.5*hour);
	assert.equal(guide.channels[0].programmes.length,5);
});
test('legacy callers keep full schedule; channel drilldown sees only exact visible ids',()=>{
	assert.equal(projectGuide(guide,{},0),guide);
	assert.deepEqual(projectGuide(guide,{channel:'one'},0).channels,[guide.channels[0]]);
	assert.deepEqual(projectGuide(guide,{channel:'hidden'},0).channels,[]);
});

test('a recently ended programme remains visible within the displayed half-hour on grid reads only',async()=>{
	const {createDispatcharrGuide}=await import('../dispatcharr-guide.mjs');
	const now=Date.parse('2026-12-07T15:22:00Z');
	const xml='<tv><programme channel="bbc" start="20261207150000 +0000" stop="20261207151500 +0000"><title>Earlier</title></programme></tv>';
	const guide=createDispatcharrGuide({origin:'http://localhost',channels:async()=>[{id:'one',name:'One',epgId:'bbc'}]},async()=>new Response(xml),()=>now);
	assert.equal((await guide()).channels[0].programmes.length,0);
	const result=projectGuide(await guide(false,true),{window:'grid'},now);
	assert.deepEqual(result.channels[0].programmes.map(p=>p.Name),['Earlier']);
});
