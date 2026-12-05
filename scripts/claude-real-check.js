'use strict';
// Low-cost real check of the Claude path used by the app (pre-warm + 2 streamed questions).
// Confirms prompt caching via usage.cache_creation_input_tokens / cache_read_input_tokens.
// Usage:  set ANTHROPIC_API_KEY, then  node scripts/claude-real-check.js [model] [contextFile]
// The key is read from the environment and never printed. Typical cost: < US$ 0.02.
const fs = require('fs');
const { makeClient, buildParams, prewarm, streamAnswer, estimateCost, cacheHitRatio } = require('../lib/claude');
const { DEFAULT_SYSTEM_PROMPT } = require('../lib/config');

const key = process.env.ANTHROPIC_API_KEY;
if (!key) { console.error('Defina ANTHROPIC_API_KEY (a chave não é exibida).'); process.exit(2); }
const model = process.argv[2] || 'claude-sonnet-5-5';
const contextFile = process.argv[3];

// ~1.5k tokens of synthetic context (well above the 512-token minimum cacheable prefix)
const context = contextFile ? fs.readFileSync(contextFile, 'utf8') : [
  'Título: Microbiota do SCOBY da kombucha.',
  'O SCOBY é um biofilme de celulose bacteriana produzido principalmente por bactérias acéticas do gênero Komagataeibacter.',
  'Leveduras frequentes: Brettanomyces, Zygosaccharomyces e Starmerella. A fermentação converte sacarose em etanol e ácidos orgânicos.',
].join('\n') + '\n' + 'Seção de métodos: amostras de SCOBY foram coletadas em três tempos de fermentação e analisadas por sequenciamento. '.repeat(60);

const ac = { key, chatModel: model, customModel: '', effort: 'low', thinking: 'off', maxTokens: '200', cacheTtl: '1h', fallback: 'on' };
const client = makeClient(ac);
const fmt = (u) => `in=${u.input_tokens} cache_write=${u.cache_creation_input_tokens || 0} cache_read=${u.cache_read_input_tokens || 0} out=${u.output_tokens}`;

(async () => {
  let total = 0;
  const base = { anthropic: ac, systemPrompt: DEFAULT_SYSTEM_PROMPT, context };
  console.log(`modelo: ${model} · contexto: ${context.length} caracteres`);

  const t0 = Date.now();
  const w = await prewarm({ client, params: buildParams({ ...base, warmup: true }) });
  if (!w.ok) { console.error('pré-aquecimento falhou:', w.error); process.exit(1); }
  total += w.cost || 0;
  console.log(`1) pré-aquecimento (max_tokens 0): ${fmt(w.usage)} · ${Date.now() - t0} ms`);

  const history = [];
  const reads = [];
  for (const [i, question] of ['O que é o SCOBY?', 'Quais leveduras aparecem?'].entries()) {
    const params = buildParams({ ...base, question, history });
    const r = await streamAnswer({ client, ac, params, onText: () => {} });
    if (!r.ok) { console.error(`pergunta ${i + 1} falhou:`, r.error); process.exit(1); }
    total += r.cost || 0;
    console.log(`${i + 2}) "${question}" → ${fmt(r.usage)} · cache ${Math.round(100 * cacheHitRatio(r.usage))}% · 1º token ${Math.round(r.timing.firstToken - r.timing.requestStart)} ms · total ${Math.round(r.timing.done - r.timing.requestStart)} ms · modelo ${r.model}`);
    console.log('   resposta:', r.text.split('\n')[0].slice(0, 160));
    reads.push(r.usage.cache_read_input_tokens || 0);
    history.push({ question, answer: r.text });
  }
  console.log(`custo estimado total: US$ ${total.toFixed(4)}`);
  const warmed = (w.usage.cache_creation_input_tokens || 0) + (w.usage.cache_read_input_tokens || 0) > 0;
  const hits = reads.every(n => n > 0);
  console.log(warmed && hits ? 'CACHE OK: pré-aquecimento gravou o prefixo e as perguntas leram do cache.'
    : `ATENÇÃO: cache não confirmado (pré-aquecimento ${warmed ? 'ok' : 'sem cache'}, leituras ${reads.join('/')}).`);
  process.exitCode = warmed && hits ? 0 : 1;
})();
