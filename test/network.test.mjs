import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderNetwork } from '../web/network.mjs';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const ago = (ms) => new Date(NOW - ms).toISOString();

const task = (id, over = {}) => ({
  agent: 'a1', from: null, column: 'working', updatedAt: ago(0), ...over,
});

const paths = (svg) => [...svg.matchAll(/<path class="edge"([^>]*)\/>/g)].map((m) => {
  const attr = (name) => (m[1].match(new RegExp(`${name}="([^"]*)"`)) || [])[1];
  return {
    dir: attr('data-dir'),
    from: attr('data-from'),
    to: attr('data-to'),
    active: /(^|\s)data-active="true"(\s|$)/.test(m[1]),
    raw: m[1],
  };
});
const find = (svg, dir, from, to) => paths(svg).find((p) => p.dir === dir && p.from === from && p.to === to);
const nodes = (svg) => [...svg.matchAll(/<g class="node" data-node="([^"]*)" data-kind="([^"]*)" data-state="([^"]*)"/g)]
  .map((m) => ({ name: m[1], kind: m[2], state: m[3] }));
const nodeSub = (svg, name) => {
  const m = svg.match(new RegExp(`data-node="${name}"[\\s\\S]*?<text class="node-sub"[^>]*>([^<]*)</text>`));
  return m && m[1];
};
const counts = (svg) => [...svg.matchAll(/<text class="edge-count"[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);

// Every value is escaped, so each "<...>" token is a real tag and its attribute names are the only "name="" pairs.
const eventAttrs = (html) => (html.match(/<[^>]*>/g) || [])
  .flatMap((tag) => [...tag.matchAll(/\s([a-zA-Z-:]+)="/g)].map((m) => m[1]))
  .filter((name) => /^on/i.test(name));

test('bad state never throws and still draws the lead', () => {
  const bad = [
    undefined, null, 'x', 42, [],
    { tasks: null, agents: [] },
    { tasks: { x: null, y: 5, z: { agent: 5 }, w: { agent: '' }, v: { agent: 'lead' } }, agents: { '': {}, lead: {} } },
    { tasks: { t: { agent: 'a1', from: 7, column: null, updatedAt: { toString() { return 'x'; } } } }, agents: { a1: null } },
  ];
  for (const s of bad) {
    const svg = renderNetwork(s, NOW);
    assert.match(svg, /^<svg class="net" viewBox="0 0 720 300"/);
    assert.match(svg, /data-node="lead" data-kind="lead"/);
  }
  assert.doesNotThrow(() => renderNetwork({ tasks: { t: task('t', { from: 'a2' }) } }, NaN));
  const svg = renderNetwork({ tasks: { t: task('t', { from: 'a2', column: 'done' }) } }, NaN);
  assert.equal(find(svg, 'up', 'a1', 'a2').active, false, 'no recent edge when nowMs is invalid');
});

test('agents are sorted by name and include task agents and non-lead from', () => {
  const svg = renderNetwork({
    tasks: {
      t1: task('t1', { agent: 'mid' }),
      t2: task('t2', { agent: 'beta', from: 'gamma', column: 'done', updatedAt: ago(0) }),
    },
    agents: { zed: { taskId: null }, alpha: { taskId: null } },
  }, NOW);
  const order = nodes(svg).map((n) => n.name);
  assert.deepEqual(order, ['lead', 'alpha', 'beta', 'gamma', 'mid', 'zed']);
  assert.equal(nodes(svg).find((n) => n.name === 'lead').kind, 'lead');
  assert.equal(nodes(svg).find((n) => n.name === 'beta').kind, 'agent');
});

test('a working task makes the lead->agent edge active and the reverse edge inactive', () => {
  const svg = renderNetwork({ tasks: { t1: task('t1', { column: 'working' }) }, agents: { a1: { taskId: 't1' } } }, NOW);
  assert.equal(find(svg, 'down', 'lead', 'a1').active, true);
  assert.equal(find(svg, 'up', 'a1', 'lead').active, false);
  assert.match(find(svg, 'up', 'a1', 'lead').raw, /data-active="false"/);
  assert.match(find(svg, 'down', 'lead', 'a1').raw, /data-active="true"/);
  assert.match(find(svg, 'down', 'lead', 'a1').raw, /stroke="url\(#net-grad-down\)"/);
  assert.match(find(svg, 'up', 'a1', 'lead').raw, /stroke="url\(#net-grad-up\)"/);
  const n = nodes(svg).find((x) => x.name === 'a1');
  assert.equal(n.state, 'working');
  assert.equal(nodeSub(svg, 'a1'), 'working');
  assert.equal(nodes(svg).find((x) => x.name === 'lead').state, 'working');
  assert.equal(nodeSub(svg, 'lead'), '1 active');
  assert.deepEqual(counts(svg), ['1']);
});

test('done task: up edge active within 60s, inactive at 2min', () => {
  const recent = renderNetwork({ tasks: { t1: task('t1', { column: 'done', updatedAt: ago(10_000) }) } }, NOW);
  assert.equal(find(recent, 'up', 'a1', 'lead').active, true);
  assert.equal(find(recent, 'down', 'lead', 'a1').active, false);
  assert.equal(nodes(recent).find((x) => x.name === 'a1').state, 'idle');
  assert.equal(nodeSub(recent, 'lead'), '0 active');

  const old = renderNetwork({ tasks: { t1: task('t1', { column: 'done', updatedAt: ago(120_000) }) } }, NOW);
  assert.equal(find(old, 'up', 'a1', 'lead').active, false);
  assert.equal(find(old, 'down', 'lead', 'a1').active, false);
});

test('blocked and cancelled also light the up edge when recent', () => {
  for (const column of ['blocked', 'cancelled']) {
    const svg = renderNetwork({ tasks: { t1: task('t1', { column, updatedAt: ago(5_000) }) } }, NOW);
    assert.equal(find(svg, 'up', 'a1', 'lead').active, true, column);
  }
  const blocked = renderNetwork({ tasks: { t1: task('t1', { column: 'blocked', updatedAt: ago(0) }) } }, NOW);
  assert.equal(nodes(blocked).find((x) => x.name === 'a1').state, 'blocked');
});

test('agent-to-agent pair draws both directions and counts its tasks', () => {
  const svg = renderNetwork({
    tasks: {
      t1: task('t1', { agent: 'a2', from: 'a1', column: 'assigned' }),
      t2: task('t2', { agent: 'a2', from: 'a1', column: 'done', updatedAt: ago(1_000) }),
    },
  }, NOW);
  const down = find(svg, 'down', 'a1', 'a2');
  const up = find(svg, 'up', 'a2', 'a1');
  assert.ok(down && up, 'both directions drawn');
  assert.equal(down.active, true);
  assert.equal(up.active, true);
  assert.equal(find(svg, 'down', 'lead', 'a2').active, false);
  assert.ok(svg.includes('<text class="edge-count"'));
  assert.ok(counts(svg).includes('2'));
  assert.equal(nodes(svg).find((x) => x.name === 'a1').kind, 'agent');
});

test('lead-agent edges exist for every agent, with no count when no tasks', () => {
  const svg = renderNetwork({ agents: { solo: { taskId: null } } }, NOW);
  assert.ok(find(svg, 'down', 'lead', 'solo'));
  assert.ok(find(svg, 'up', 'solo', 'lead'));
  assert.equal(find(svg, 'down', 'lead', 'solo').active, false);
  assert.deepEqual(counts(svg), []);
  assert.equal(nodeSub(svg, 'solo'), 'idle');
});

test('self-pairs are not drawn and edges come before nodes', () => {
  const svg = renderNetwork({ tasks: { t1: task('t1', { agent: 'a1', from: 'a1' }) } }, NOW);
  assert.equal(find(svg, 'down', 'a1', 'a1'), undefined);
  assert.ok(svg.indexOf('class="edge"') < svg.indexOf('class="node"'));
  assert.ok(svg.includes('<defs>'));
  assert.match(svg, /<linearGradient id="net-grad-down"[\s\S]*<linearGradient id="net-grad-up"/);
});

test('every value is escaped; no raw markup or hex colours leak', () => {
  const evil = 'x"<img src=y onerror=alert(1)>&';
  const svg = renderNetwork({
    tasks: { t1: task('t1', { agent: evil, from: '<b>lead</b>', column: 'working' }) },
    agents: { [evil]: { taskId: 't1' } },
  }, NOW);
  assert.ok(!svg.includes('<img'), 'no raw img tag');
  assert.ok(!svg.includes('<b>'), 'no raw b tag');
  assert.ok(svg.includes('&lt;img src=y onerror=alert(1)&gt;&amp;'));
  assert.ok(svg.includes('x&quot;&lt;img'));
  assert.ok(!/#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?\b/.test(svg), 'no hex colour');
});

const coords = (svg) => [...svg.matchAll(/transform="translate\(([^,]*),([^)]*)\)"/g)].map((m) => [Number(m[1]), Number(m[2])]);

test('empty state draws only the lead, with no edges', () => {
  for (const s of [{}, { tasks: {}, agents: {} }]) {
    const svg = renderNetwork(s, NOW);
    assert.deepEqual(nodes(svg).map((n) => n.name), ['lead']);
    assert.deepEqual(paths(svg), []);
    assert.deepEqual(counts(svg), []);
    assert.equal(nodeSub(svg, 'lead'), '0 active');
    assert.match(svg, /aria-label="Network: lead, 0 agents, 0 active tasks"/);
  }
});

test('one agent sits centred under the lead, with finite coordinates', () => {
  const svg = renderNetwork({ agents: { solo: { taskId: null } } }, NOW);
  assert.deepEqual(coords(svg), [[360, 60], [360, 220]]);
  assert.ok(!/NaN|Infinity|undefined/.test(svg));
});

test('20 agents: every node is drawn, finite, and inside the viewBox', () => {
  const agents = {};
  for (let i = 0; i < 20; i++) agents[`agent${String(i).padStart(2, '0')}`] = { taskId: null };
  const svg = renderNetwork({ agents }, NOW);
  assert.equal(nodes(svg).filter((n) => n.kind === 'agent').length, 20);
  assert.ok(!/NaN|Infinity|undefined/.test(svg), 'no NaN in SVG');
  for (const [x, y] of coords(svg)) {
    assert.ok(Number.isFinite(x) && Number.isFinite(y), `finite ${x},${y}`);
    assert.ok(x >= 0 && x <= 720 && y >= 0 && y <= 300, `inside viewBox ${x},${y}`);
  }
  assert.match(svg, /aria-label="Network: lead, 20 agents, 0 active tasks"/);
});

test('task from another agent (fromTask) draws the agent-to-agent edge only', () => {
  const svg = renderNetwork({
    tasks: { t2: task('t2', { agent: 'a2', from: 'a1', fromTask: 't1', column: 'assigned' }) },
  }, NOW);
  assert.equal(find(svg, 'down', 'a1', 'a2').active, true);
  assert.equal(find(svg, 'down', 'lead', 'a2').active, false);
  assert.ok(svg.includes('class="card sub"') === false, 'network has no card markup');
  assert.deepEqual(nodes(svg).map((n) => n.name), ['lead', 'a1', 'a2']);
});

test('unknown agent in a task still gets a node and a lead edge', () => {
  const svg = renderNetwork({ tasks: { t1: task('t1', { agent: 'ghost', column: 'working' }) } }, NOW);
  const n = nodes(svg).find((x) => x.name === 'ghost');
  assert.equal(n.kind, 'agent');
  assert.equal(n.state, 'working');
  assert.equal(find(svg, 'down', 'lead', 'ghost').active, true);
});

test('markup in agent names, from and task ids is escaped everywhere', () => {
  const payloads = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '" onfocus="x', "' onfocus='x", 'javascript:alert(1)', '&amp;'];
  for (const p of payloads) {
    const svg = renderNetwork({
      tasks: { [p]: task(p, { agent: p, from: p, column: 'working' }) },
      agents: { [p]: { taskId: p } },
    }, NOW);
    assert.ok(!svg.includes('<script'), p);
    assert.ok(!svg.includes('<img'), p);
    assert.deepEqual(eventAttrs(svg), [], `no event handler for ${p}`);
    assert.ok(!svg.includes('" onfocus'), `no breakout for ${p}`);
    assert.ok(!svg.includes("' onfocus"), `no single-quote breakout for ${p}`);
  }
});

test('non-string and malformed fields fall back safely', () => {
  const svg = renderNetwork({
    tasks: {
      t1: task('t1', { from: ['a2'], column: 7, updatedAt: { x: 1 } }),
      t2: task('t2', { from: 42, column: 'done', updatedAt: null }),
    },
    agents: { a1: 'oops', a3: { taskId: 5 } },
  }, NOW);
  assert.ok(find(svg, 'down', 'lead', 'a1'), 'array from falls back to lead');
  assert.ok(find(svg, 'down', 'lead', 'a1'));
  assert.equal(nodes(svg).find((n) => n.name === 'a1').state, 'idle');
  assert.equal(nodes(svg).find((n) => n.name === 'a3').state, 'idle');
  assert.ok(!/NaN|Infinity|undefined/.test(svg));
});

test('BUG: an agent whose taskId points at another agent\'s task must not show that state', { todo: 'BUG: web/network.mjs:135 agentCurrent takes a task owned by another agent' }, () => {
  const svg = renderNetwork({
    tasks: { t1: task('t1', { agent: 'a2', column: 'working' }) },
    agents: { a1: { taskId: 't1' }, a2: { taskId: null } },
  }, NOW);
  assert.equal(nodes(svg).find((n) => n.name === 'a1').state, 'idle');
});
