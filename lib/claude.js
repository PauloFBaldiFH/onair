'use strict';
// Claude integration for onAIr: request building, streaming, prompt caching,
// pre-warming, cost and latency metrics. Uses the official @anthropic-ai/sdk.
//
// Parameters and prices checked against the official docs on 2026-12-05:
//   https://platform.claude.com/docs/en/about-claude/pricing
//   https://platform.claude.com/docs/en/build-with-claude/thinking
//   https://platform.claude.com/docs/en/build-with-claude/prompt-caching

const Anthropic = require('@anthropic-ai/sdk');
const AnthropicClient = Anthropic.default || Anthropic;

const PRICES_AS_OF = '2026-12-05';

// USD per million tokens: base input, 5m cache write, 1h cache write, cache read, output.
const PRICES = {
  'claude-sonnet-5-5': { input: 2,    w5m: 2.5,   w1h: 4,    read: 0.10, output: 10 },
  'claude-opus-5-5':   { input: 4,    w5m: 5,     w1h: 8,    read: 0.20, output: 20 },
  'claude-haiku-5-5':  { input: 0.10, w5m: 0.125, w1h: 0.20, read: 0.01, output: 0.50,
    // prompts over 100,000 input tokens (cache reads and writes included)
    long: { threshold: 100000, input: 0.50, w5m: 0.625, w1h: 1, read: 0.05, output: 2.50 } },
  'claude-sonnet-5':   { input: 2,    w5m: 2.5,   w1h: 4,    read: 0.20, output: 10 },
  'claude-opus-5':     { input: 5,    w5m: 6.25,  w1h: 10,   read: 0.50, output: 25 },
  'claude-fable-5-2':  { input: 8,    w5m: 10,    w1h: 16,   read: 0.20, output: 40 },
};

// Models offered in the Controller. Anything else goes through "custom".
const MODEL_OPTIONS = [
  { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 — rápido e preciso (padrão)' },
  { value: 'claude-opus-5-5',   label: 'Claude Opus 5.5 — mais forte, mais lento' },
  { value: 'claude-haiku-5-5',  label: 'Claude Haiku 5.5 — o mais rápido e barato' },
  { value: 'claude-fable-5-2',  label: 'Claude Fable 5.2 — o mais capaz, caro' },
  { value: 'claude-sonnet-5',   label: 'Claude Sonnet 5' },
  { value: 'claude-opus-5',     label: 'Claude Opus 5' },
  { value: 'custom',            label: 'Outro (ID personalizado)…' },
];

// How each known model turns thinking down. Unknown/custom ids get no thinking field.
//  - Sonnet 5.5: "disabled" is a 400; lowest is {type:"between_tools"} at effort ≤ high.
//  - Haiku 5.5, Opus 5, Sonnet 5: {type:"disabled"} accepted at effort ≤ high.
//  - Opus 5.5 and Fable: thinking cannot be turned off; effort is the only control.
const THINKING_OFF = {
  'claude-sonnet-5-5': { type: 'between_tools' },
  'claude-haiku-5-5':  { type: 'disabled' },
  'claude-opus-5':     { type: 'disabled' },
  'claude-sonnet-5':   { type: 'disabled' },
};

// Models that accept the server-side refusal fallback ("default" form).
const FALLBACK_MODELS = new Set(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2']);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function resolveModel(ac) {
  if (ac.chatModel === 'custom') return (ac.customModel || '').trim();
  return (ac.chatModel || '').trim() || 'claude-sonnet-5-5';
}

function contextBlockText(context) {
  return `Contexto documental do TCC (fonte única para as respostas):\n\n${context}`;
}

// Build the Messages API parameters. Pure function: easy to test and to keep
// byte-stable, which is what makes prompt caching work.
function buildParams({ anthropic: ac, systemPrompt, context, question, history = [], warmup = false }) {
  const model = resolveModel(ac);
  const ttl = ac.cacheTtl === '5m' ? undefined : '1h';
  const cacheControl = ttl ? { type: 'ephemeral', ttl } : { type: 'ephemeral' };

  // Stable prefix: instructions, then the large document with the cache breakpoint.
  const system = [{ type: 'text', text: (systemPrompt || '').trim() || ' ' }];
  if (context && context.trim()) {
    system.push({ type: 'text', text: contextBlockText(context.trim()), cache_control: cacheControl });
  } else {
    system[0].cache_control = cacheControl;
  }

  const messages = [];
  if (!warmup) {
    for (const turn of history) {
      if (!turn?.question || !turn?.answer) continue;
      messages.push({ role: 'user', content: turn.question });
      messages.push({ role: 'assistant', content: turn.answer });
    }
    messages.push({ role: 'user', content: question });
  } else {
    messages.push({ role: 'user', content: 'aquecimento' });
  }

  const params = {
    model,
    max_tokens: warmup ? 0 : clampInt(ac.maxTokens, 1024, 64, 64000),
    system,
    messages,
  };

  const effort = EFFORTS.includes(ac.effort) ? ac.effort : null;
  if (effort) params.output_config = { effort };

  if (ac.thinking === 'adaptive') {
    params.thinking = { type: 'adaptive' };
  } else if (THINKING_OFF[model] && (!effort || ['low', 'medium', 'high'].includes(effort))) {
    params.thinking = { ...THINKING_OFF[model] };
  }
  // No temperature/top_p/top_k: current models reject non-default values, and
  // API version 2026-10-21 rejects them on every model.
  return params;
}

function usesFallback(ac, model) {
  return ac.fallback !== 'off' && FALLBACK_MODELS.has(model);
}

function clampInt(v, dflt, min, max) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, n));
}

// Estimated cost in USD from a usage object. Returns null for unknown models.
function estimateCost(model, usage) {
  const p0 = PRICES[model];
  if (!p0 || !usage) return null;
  const input = usage.input_tokens || 0;
  const read = usage.cache_read_input_tokens || 0;
  const created = usage.cache_creation_input_tokens || 0;
  const byTtl = usage.cache_creation || {};
  let w1h = byTtl.ephemeral_1h_input_tokens || 0;
  let w5m = byTtl.ephemeral_5m_input_tokens || 0;
  if (!w1h && !w5m) w5m = created; // older usage shape: assume 5m
  const output = usage.output_tokens || 0;
  const p = (p0.long && input + read + created > p0.long.threshold) ? p0.long : p0;
  const usd = (input * p.input + w5m * p.w5m + w1h * p.w1h + read * p.read + output * p.output) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

function cacheHitRatio(usage) {
  if (!usage) return null;
  const total = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  return total ? (usage.cache_read_input_tokens || 0) / total : null;
}

// Map SDK errors to short Portuguese messages for the overlay.
function describeError(err) {
  if (!err) return 'Erro desconhecido';
  const A = AnthropicClient;
  if (err instanceof A.APIUserAbortError || err.name === 'AbortError') return 'Resposta cancelada';
  if (err instanceof A.AuthenticationError) return 'Chave da API Anthropic inválida (401)';
  if (err instanceof A.PermissionDeniedError) return 'Sem permissão para este modelo (403)';
  if (err instanceof A.NotFoundError) return 'Modelo não encontrado (404): confira o ID do modelo';
  if (err instanceof A.RateLimitError) {
    const ra = err.headers?.get?.('retry-after') || err.headers?.['retry-after'];
    return `Limite de uso atingido (429)${ra ? `: tente de novo em ${ra} s` : ''}`;
  }
  if (err instanceof A.BadRequestError) return `Pedido recusado (400): ${err.error?.error?.message || err.message}`;
  if (err instanceof A.APIConnectionTimeoutError) return 'Tempo esgotado ao falar com a API';
  if (err instanceof A.APIConnectionError) return 'Sem conexão com a API Anthropic';
  if (err instanceof A.APIError) {
    if (err.status === 529) return 'API sobrecarregada (529): tente de novo ou troque de modelo';
    return `Erro da API (${err.status ?? '?'}): ${err.message}`;
  }
  return err.message || String(err);
}

function makeClient(ac, opts = {}) {
  return new AnthropicClient({
    apiKey: ac.key,
    baseURL: process.env.ONAIR_ANTHROPIC_BASE_URL || undefined,
    maxRetries: 1,       // live Q&A: fail fast, the user can press "repetir"
    timeout: 60_000,
    ...opts,
  });
}

// Stream an answer. Callbacks: onText(delta), onFirstToken(), onSlow().
// Returns { ok, text, stopReason, usage, cost, cacheRatio, model, timing } or { ok:false, error, cancelled }.
async function streamAnswer({ client, ac, params, signal, onText, onFirstToken, onSlow, slowMs = 8000, now = () => performance.now() }) {
  const timing = { requestStart: now(), firstToken: null, done: null };
  const useBeta = usesFallback(ac, params.model);
  let slowTimer = null;
  let text = '';
  try {
    const reqOpts = { signal };
    const stream = useBeta
      ? client.beta.messages.stream({ ...params, betas: [FALLBACK_BETA], fallbacks: 'default' }, reqOpts)
      : client.messages.stream(params, reqOpts);
    slowTimer = setTimeout(() => { if (timing.firstToken == null) onSlow?.(); }, slowMs);
    stream.on('text', (delta) => {
      if (timing.firstToken == null) { timing.firstToken = now(); onFirstToken?.(); }
      text += delta;
      onText?.(delta);
    });
    const msg = await stream.finalMessage();
    timing.done = now();
    const finalText = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('') || text;
    return {
      ok: true,
      text: finalText.trim(),
      stopReason: msg.stop_reason,
      usage: msg.usage,
      model: msg.model || params.model,
      cost: estimateCost(params.model, msg.usage),
      cacheRatio: cacheHitRatio(msg.usage),
      timing,
    };
  } catch (err) {
    timing.done = now();
    const cancelled = err instanceof AnthropicClient.APIUserAbortError || err?.name === 'AbortError' || !!signal?.aborted;
    return { ok: false, cancelled, error: describeError(err), partialText: text, timing };
  } finally {
    clearTimeout(slowTimer);
  }
}

// Write the prompt prefix to the cache without generating text (max_tokens: 0).
// Must match the real requests' model, system, thinking and effort.
async function prewarm({ client, params }) {
  try {
    const msg = await client.messages.create(params);
    return { ok: true, usage: msg.usage, cost: estimateCost(params.model, msg.usage) };
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
}

async function listModels(client) {
  const ids = [];
  for await (const m of client.models.list()) ids.push(m.id);
  return ids;
}

module.exports = {
  PRICES, PRICES_AS_OF, MODEL_OPTIONS, THINKING_OFF, FALLBACK_MODELS, FALLBACK_BETA,
  resolveModel, buildParams, usesFallback, estimateCost, cacheHitRatio, describeError,
  makeClient, streamAnswer, prewarm, listModels,
};
