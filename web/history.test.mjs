import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildAccounts, buildSeries, isAccountStale, resetMarkers, rangeStart, supportsWindow} from './history.mjs';

test('Today starts at midnight IST, including across the UTC date boundary', () => {
  assert.equal(new Date(rangeStart(Date.parse('2026-11-12T05:45:00Z'),'today')).toISOString(),'2026-11-11T18:30:00.000Z');
  assert.equal(new Date(rangeStart(Date.parse('2026-11-11T19:00:00Z'),'today')).toISOString(),'2026-11-11T18:30:00.000Z');
});

// row creates a saved poll within one known allowance period.
function row(minute, left, extra = {}) {
  return {at:new Date(Date.UTC(2026,10,10,0,minute)).toISOString(), epoch:'enabled', every_s:300, plan:'Pro', windows:[{id:'five_hour', kind:'5h', left, reset_at:'2026-11-10T05:00:00Z'}], ...extra};
}

test('combined history keeps account drains separate and preserves empty accounts', () => {
  const accounts = [{key:'a',provider:'claude',label:'First'}, {key:'b',provider:'codex',label:'Second'}, {key:'c',provider:'claude',label:'Waiting'}];
  const rows = [row(5,.6,{account:'a'}),row(0,.9,{account:'b'}),row(0,.8,{account:'a'}),row(5,.85,{account:'b'})];
  const groups = buildAccounts(rows,accounts,'5h');
  assert.equal(groups.length,3);
  assert.ok(Math.abs(groups[0].series.drop-20)<.001);
  assert.ok(Math.abs(groups[1].series.drop-5)<.001);
  assert.equal(groups[2].series.observations.length,0);
  assert.equal(buildSeries([row(0,.9,{account:'a'}),row(5,.2,{account:'b'})],'5h').drop,0);
});

test('unchanged readings remain observed and drops use percentage points', () => {
  const result=buildSeries([row(0,.6),row(5,.6),row(10,.4),row(15,.45)],'5h');
  assert.equal(result.segments.length,1);
  assert.equal(result.observations.length,4);
  assert.ok(Math.abs(result.drop-20)<.001);
  assert.ok(Math.abs(result.increase-5)<.001);
});

test('failures, missing windows, inferred values and recording pauses break lines', () => {
  for (const gap of [row(5,0,{failure:'fetch_failed'}),row(5,0,{failure:'account_disabled'}),row(5,0,{windows:[]}),row(5,0,{windows:[{kind:'5h',left:0,inferred:true}]})]) {
    const result=buildSeries([row(0,.6),gap,row(10,.4)],'5h');
    assert.equal(result.segments.length,2);
    assert.equal(result.drop,0);
  }
  assert.equal(buildSeries([row(0,.6),row(5,.4,{epoch:'re-enabled'})],'5h').segments.length,2);
  assert.equal(buildSeries([row(0,.6),row(30,.4)],'5h').segments.length,2);
});

test('resets and plan changes never count as drain or assumed refills', () => {
  const reset=row(5,.2,{windows:[{id:'five_hour',kind:'5h',left:.2,reset_at:'2026-11-10T10:00:00Z'}]});
  for (const next of [reset,row(5,.4,{plan:'Max'}),row(5,.4,{windows:[{kind:'5h',left:.4}]})]) {
    const result=buildSeries([row(0,.6),next],'5h');
    assert.equal(result.segments.length,2);
    assert.equal(result.drop,0);
    assert.equal(result.increase,0);
  }
});

test('relative reset timestamps tolerate small drift', () => {
  const a=row(0,.6),b=row(5,.5);
  a.windows[0].reset_estimated=true;
  b.windows[0].reset_estimated=true;
  b.windows[0].reset_at='2026-11-10T05:00:30Z';
  assert.equal(buildSeries([a,b],'5h').segments.length,1);
});

test('a measured increase at a changed reset stays separate from drain', () => {
  const next=row(5,.8,{windows:[{id:'five_hour',kind:'5h',left:.8,reset_at:'2026-11-10T10:00:00Z'}]});
  const result=buildSeries([row(0,.2),next],'5h');
  assert.equal(result.segments.length,2);
  assert.equal(result.drop,0);
  assert.ok(Math.abs(result.increase-60)<.001);
});

test('reset markers keep reported times and collapse drift without inferring a refill', () => {
  const estimated = row(10,.4);
  estimated.windows[0].reset_estimated = true;
  estimated.windows[0].reset_at = '2026-11-10T05:00:30Z';
  const failed = row(15,0,{failure:'fetch_failed'});
  failed.windows[0].reset_at = '2026-11-10T06:00:00Z';
  const inferred = row(20,0);
  inferred.windows[0].inferred = true;
  inferred.windows[0].reset_at = '2026-11-10T07:00:00Z';
  const series = buildSeries([row(0,.6),row(5,.5),estimated,failed,inferred],'5h');
  const markers = resetMarkers(series,Date.parse('2026-11-10T00:00:00Z'),Date.parse('2026-11-10T06:30:00Z'));
  assert.deepEqual(markers,[{time:Date.parse('2026-11-10T05:00:00Z'),estimated:false}]);
  assert.deepEqual(resetMarkers(series,Date.parse('2026-11-10T06:00:00Z'),Date.parse('2026-11-10T08:00:00Z')),[]);
});

test('antigravity and grok series tolerate missing supplemental plans and break on real plan changes', () => {
  const grokRow = (minute, left, extra = {}) => ({
    account: 'g1', provider: 'xai', at: new Date(Date.UTC(2026,10,10,0,minute)).toISOString(),
    epoch: 'automatic', every_s: 300,
    windows: [{id:'weekly', kind:'week', left, reset_at:'2026-11-17T00:00:00Z'}],
    ...extra,
  });
  const grokSeries = buildSeries([grokRow(0, 1), grokRow(5, .85), grokRow(10, .7)], 'week');
  assert.equal(grokSeries.segments.length, 1);
  assert.ok(Math.abs(grokSeries.drop - 30) < .001);

  // known -> missing -> same known stays unbroken; known -> missing -> different known breaks
  const transientMissing = buildSeries([
    grokRow(0, 1, {plan:'SuperGrok'}),
    grokRow(5, .9),
    grokRow(10, .8, {plan:'SuperGrok'}),
  ], 'week');
  assert.equal(transientMissing.segments.length, 1);
  assert.ok(Math.abs(transientMissing.drop - 20) < .001);

  const realChange = buildSeries([
    grokRow(0, 1, {plan:'SuperGrok'}),
    grokRow(5, .9),
    grokRow(10, .8, {plan:'SuperGrok Heavy'}),
  ], 'week');
  assert.equal(realChange.segments.length, 2);
  assert.ok(Math.abs(realChange.drop - 10) < .001);

  const agRow = (minute, left, extra = {}) => ({
    account: 'ag1', provider: 'antigravity', at: new Date(Date.UTC(2026,10,10,0,minute)).toISOString(),
    epoch: 'automatic', every_s: 300,
    windows: [{id:'gemini-5h', group_id:'g1', kind:'5h', left, reset_at:'2026-11-10T05:00:00Z'}],
    ...extra,
  });
  const agSeries = buildSeries([agRow(0, .9, {plan:'Pro'}), agRow(5, .75), agRow(10, .6, {plan:'Pro'})], '5h');
  assert.equal(agSeries.segments.length, 1);
  assert.ok(Math.abs(agSeries.drop - 30) < .001);

  // Duplicate gemini-5h bucket ID across multiple groups selects tightest and avoids false drain on group switch
  const multiGroup = buildSeries([
    {
      account: 'ag1', provider: 'antigravity', at: new Date(Date.UTC(2026,10,10,0,0)).toISOString(),
      epoch: 'automatic', every_s: 300, plan: 'Pro',
      windows: [
        {id:'gemini-5h', group_id:'group-a', kind:'5h', left:.8, reset_at:'2026-11-10T05:00:00Z'},
        {id:'gemini-5h', group_id:'group-b', kind:'5h', left:.25, reset_at:'2026-11-10T05:00:00Z'},
      ],
    },
    {
      account: 'ag1', provider: 'antigravity', at: new Date(Date.UTC(2026,10,10,0,5)).toISOString(),
      epoch: 'automatic', every_s: 300, plan: 'Pro',
      windows: [
        {id:'gemini-5h', group_id:'group-a', kind:'5h', left:.25, reset_at:'2026-11-10T05:00:00Z'},
      ],
    },
  ], '5h');
  assert.equal(multiGroup.observations[0].window.left, .25);
  assert.equal(multiGroup.segments.length, 2);
  assert.equal(multiGroup.drop, 0);

  // An expired bucket must not hide a valid unexpired reading in the same poll
  const expiredIgnored = buildSeries([{
    account: 'ag1', provider: 'antigravity', at: '2026-11-10T01:00:00Z',
    epoch: 'automatic', every_s: 300, plan: 'Pro',
    windows: [
      {id:'gemini-5h', group_id:'group-expired', kind:'5h', left:.1, reset_at:'2026-11-10T00:30:00Z'},
      {id:'gemini-5h', group_id:'group-active', kind:'5h', left:.7, reset_at:'2026-11-10T05:00:00Z'},
    ],
  }], '5h');
  assert.equal(expiredIgnored.observations[0].window.left, .7);
  assert.equal(expiredIgnored.observations[0].window.group_id, 'group-active');

  // Grok freshness on 5h view respects weekly reset expiry
  const now = Date.UTC(2026, 10, 10, 0, 10);
  const freshGrok = buildAccounts([grokRow(8, .9, {windows:[{id:'weekly', kind:'week', left:.9, reset_at: new Date(now + 3600000).toISOString()}]})], [{key:'g1', provider:'xai', label:'xai'}], '5h')[0];
  const expiredGrok = buildAccounts([grokRow(8, .9, {windows:[{id:'weekly', kind:'week', left:.9, reset_at: new Date(now - 60000).toISOString()}]})], [{key:'g1', provider:'xai', label:'xai'}], '5h')[0];
  assert.equal(isAccountStale(freshGrok, '5h', now, 300), false);
  assert.equal(isAccountStale(expiredGrok, '5h', now, 300), true);

  assert.equal(supportsWindow('xai', '5h'), false);
  assert.equal(supportsWindow('xai', 'week'), true);
  assert.equal(supportsWindow('antigravity', '5h'), true);
  assert.equal(supportsWindow('antigravity', 'week'), true);
});
