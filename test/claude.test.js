'use strict';
const test = require('node:test');
const assert = require('node:assert');
const claude = require('../lib/claude');
const { startMock } = require('./mock-anthropic');

const AC = { key: 'sk-test', chatModel: 'claude-sonnet-5-5', effort: 'low', thinking: 'off', maxTokens: '1024', cacheTtl: '1h', fallback: 'on' };
const CONTEXT = 'Kombucha. '.repeat(500);

test('buildParams: stable cached prefix, no sampling params, Sonnet 5.5 thinking off', () => {
  const p = claude.buildParams({ anthropic: AC, systemPrompt: 'Regras', context: CONTEXT, question: 'O que é SCOBY?' });
  assert.equal(p.model, 'claude-sonnet-5-5');
  assert.equal(p.max_tokens, 1024);
  assert.equal(p.system.length, 2);
  assert.equal(p.system[0].cache_control, undefined);
  assert.deepEqual(p.system[1].cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(p.thinking, { type: 'between_tools' });
  assert.deepEqual(p.output_config, { effort: 'low' });
  assert.deepEqual(p.messages, [{ role: 'user', content: 'O que é SCOBY?' }]);
  for (const k of ['temperature', 'top_p', 'top_k']) assert.ok(!(k in p));
});

test('buildParams: same prefix for different questions (cache-friendly)', () => {
  const a = claude.buildParams({ anthropic: AC, systemPrompt: 'Regras', context: CONTEXT, question: 'A?' });
  const b = claude.buildParams({ anthropic: AC, systemPrompt: 'Regras', context: CONTEXT, question: 'B?' });
  assert.deepEqual(a.system, b.system);
  assert.deepEqual(a.thinking, b.thinking);
  assert.deepEqual(a.output_config, b.output_config);
});

test('buildParams: per-model thinking rules', () => {
  const opus = claude.buildParams({ anthropic: { ...AC, chatModel: 'claude-opus-5-5' }, systemPrompt: 'x', context: '', question: 'q' });
  assert.equal(opus.thinking, undefined, 'Opus 5.5 cannot disable thinking: omit the field');
  const haiku = claude.buildParams({ anthropic: { ...AC, chatModel: 'claude-haiku-5-5' }, systemPrompt: 'x', context: '', question: 'q' });
  assert.deepEqual(haiku.thinking, { type: 'disabled' });
  const xhigh = claude.buildParams({ anthropic: { ...AC, effort: 'xhigh' }, systemPrompt: 'x', context: '', question: 'q' });
  assert.equal(xhigh.thinking, undefined, 'between_tools is a 400 above high effort');
  const adaptive = claude.buildParams({ anthropic: { ...AC, thinking: 'adaptive' }, systemPrompt: 'x', context: '', question: 'q' });
  assert.deepEqual(adaptive.thinking, { type: 'adaptive' });
  const custom = claude.buildParams({ anthropic: { ...AC, chatModel: 'custom', customModel: ' claude-x-1 ' }, systemPrompt: 'x', context: '', question: 'q' });
  assert.equal(custom.model, 'claude-x-1');
  assert.equal(custom.thinking, undefined);
  const dflt = claude.buildParams({ anthropic: { ...AC, effort: 'default' }, systemPrompt: 'x', context: '', question: 'q' });
  assert.equal(dflt.output_config, undefined);
});

test('buildParams: 5m TTL, no context puts breakpoint on instructions, history and warmup', () => {
  const p = claude.buildParams({ anthropic: { ...AC, cacheTtl: '5m' }, systemPrompt: 'Regras', context: '', question: 'q',
    history: [{ question: 'q1', answer: 'a1' }, { question: 'bad' }] });
  assert.deepEqual(p.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(p.messages.map(m => m.role), ['user', 'assistant', 'user']);
  const w = claude.buildParams({ anthropic: AC, systemPrompt: 'Regras', context: CONTEXT, question: 'ignored', warmup: true });
  const r = claude.buildParams({ anthropic: AC, systemPrompt: 'Regras', context: CONTEXT, question: 'real' });
  assert.equal(w.max_tokens, 0);
  assert.deepEqual(w.system, r.system);
  assert.deepEqual(w.thinking, r.thinking);
  assert.deepEqual(w.output_config, r.output_config);
});

test('estimateCost uses official prices (as of 2026-12-05)', () => {
  // Sonnet 5.5: 22k cache read ($0.10/M) + 40 input ($2/M) + 300 output ($10/M)
  const c = claude.estimateCost('claude-sonnet-5-5', { input_tokens: 40, cache_read_input_tokens: 22000, cache_creation_input_tokens: 0, output_tokens: 300 });
  assert.equal(c, (40 * 2 + 22000 * 0.10 + 300 * 10) / 1e6);
  // 1h write on Opus 5.5 at $8/M
  const w = claude.estimateCost('claude-opus-5-5', { input_tokens: 0, cache_creation_input_tokens: 22000, cache_creation: { ephemeral_1h_input_tokens: 22000, ephemeral_5m_input_tokens: 0 }, output_tokens: 0 });
  assert.equal(w, 22000 * 8 / 1e6);
  // Haiku 5.5 long-prompt tier above 100k tokens
  const h = claude.estimateCost('claude-haiku-5-5', { input_tokens: 120000, output_tokens: 0 });
  assert.equal(h, 120000 * 0.5 / 1e6);
  assert.equal(claude.estimateCost('unknown-model', { input_tokens: 1 }), null);
});

test('streamAnswer: streams text, reports usage, cost, cache ratio and timing via the real SDK', async () => {
  const mock = await startMock({ chunks: ['A celulose ', 'bacteriana ', 'é produzida por Komagataeibacter.'] });
  process.env.ONAIR_ANTHROPIC_BASE_URL = mock.url;
  try {
    const client = claude.makeClient(AC);
    const params = claude.buildParams({ anthropic: AC, systemPrompt: 'Regras', context: CONTEXT, question: 'Quem produz a celulose?' });
    const deltas = [];
    let first = 0;
    const r = await claude.streamAnswer({ client, ac: AC, params, onText: d => deltas.push(d), onFirstToken: () => first++ });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.text, 'A celulose bacteriana é produzida por Komagataeibacter.');
    assert.equal(deltas.length, 3);
    assert.equal(first, 1);
    assert.equal(r.stopReason, 'end_turn');
    assert.ok(r.cacheRatio > 0.99);
    assert.ok(r.cost > 0);
    assert.ok(r.timing.firstToken >= r.timing.requestStart && r.timing.done >= r.timing.firstToken);
    const req = mock.requests[0];
    assert.equal(req.url.split('?')[0], '/v1/messages');
    assert.equal(req.body.stream, true);
    assert.equal(req.body.fallbacks, 'default');
    assert.match(req.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
    assert.ok(req.headers['x-api-key'] === 'sk-test' || req.headers.authorization === 'Bearer sk-test');
    assert.equal(req.headers['anthropic-version'], '2026-10-21');
    assert.ok(!('temperature' in req.body));
  } finally { delete process.env.ONAIR_ANTHROPIC_BASE_URL; await mock.close(); }
});

test('streamAnswer: fallback off uses the plain endpoint', async () => {
  const mock = await startMock();
  process.env.ONAIR_ANTHROPIC_BASE_URL = mock.url;
  try {
    const ac = { ...AC, fallback: 'off' };
    const client = claude.makeClient(ac);
    const params = claude.buildParams({ anthropic: ac, systemPrompt: 'x', context: '', question: 'q' });
    const r = await claude.streamAnswer({ client, ac, params });
    assert.equal(r.ok, true);
    assert.equal(mock.requests[0].body.fallbacks, undefined);
    assert.equal(mock.requests[0].headers['anthropic-beta'], undefined);
  } finally { delete process.env.ONAIR_ANTHROPIC_BASE_URL; await mock.close(); }
});

test('streamAnswer: cancel mid-stream returns cancelled with partial text', async () => {
  const mock = await startMock({ chunks: ['um ', 'dois ', 'três ', 'quatro'], delayMs: 80 });
  process.env.ONAIR_ANTHROPIC_BASE_URL = mock.url;
  try {
    const client = claude.makeClient(AC);
    const params = claude.buildParams({ anthropic: AC, systemPrompt: 'x', context: '', question: 'q' });
    const ctrl = new AbortController();
    const r = await claude.streamAnswer({ client, ac: AC, params, signal: ctrl.signal, onText: () => ctrl.abort() });
    assert.equal(r.ok, false);
    assert.equal(r.cancelled, true);
    assert.equal(r.error, 'Resposta cancelada');
  } finally { delete process.env.ONAIR_ANTHROPIC_BASE_URL; await mock.close(); }
});

test('streamAnswer: errors are mapped to Portuguese messages', async () => {
  for (const [status, re] of [[401, /inválida/], [429, /429.*7 s/], [529, /sobrecarregada/], [404, /não encontrado/]]) {
    const mock = await startMock({ status });
    process.env.ONAIR_ANTHROPIC_BASE_URL = mock.url;
    try {
      const client = claude.makeClient(AC, { maxRetries: 0 });
      const params = claude.buildParams({ anthropic: AC, systemPrompt: 'x', context: '', question: 'q' });
      const r = await claude.streamAnswer({ client, ac: AC, params });
      assert.equal(r.ok, false);
      assert.match(r.error, re, `status ${status}: ${r.error}`);
    } finally { delete process.env.ONAIR_ANTHROPIC_BASE_URL; await mock.close(); }
  }
});

test('prewarm sends max_tokens 0 without streaming and same prefix', async () => {
  const mock = await startMock({ usage: { input_tokens: 5, cache_creation_input_tokens: 22000, cache_creation: { ephemeral_1h_input_tokens: 22000, ephemeral_5m_input_tokens: 0 }, cache_read_input_tokens: 0, output_tokens: 0 } });
  process.env.ONAIR_ANTHROPIC_BASE_URL = mock.url;
  try {
    const client = claude.makeClient(AC);
    const params = claude.buildParams({ anthropic: AC, systemPrompt: 'Regras', context: CONTEXT, question: '', warmup: true });
    const r = await claude.prewarm({ client, params });
    assert.equal(r.ok, true, r.error);
    const body = mock.requests[0].body;
    assert.equal(body.max_tokens, 0);
    assert.ok(!body.stream);
    assert.equal(body.fallbacks, undefined);
    assert.equal(r.cost, (5 * 2 + 22000 * 4) / 1e6); // Sonnet 5.5: $2 input, $4 1h write
  } finally { delete process.env.ONAIR_ANTHROPIC_BASE_URL; await mock.close(); }
});

test('listModels reads /v1/models', async () => {
  const mock = await startMock();
  process.env.ONAIR_ANTHROPIC_BASE_URL = mock.url;
  try {
    const ids = await claude.listModels(claude.makeClient(AC));
    assert.deepEqual(ids, ['claude-sonnet-5-5']);
  } finally { delete process.env.ONAIR_ANTHROPIC_BASE_URL; await mock.close(); }
});
