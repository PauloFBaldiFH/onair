'use strict';
// Configuration schema, migration and secret handling for onAIr.
// Pure functions only (no Electron imports) so they can be unit-tested with node:test.

const CONFIG_VERSION = 2;

const LEGACY_SYSTEM_PROMPT = 'You are a helpful assistant supporting a sales or technical presentation. The presenter received a question from a client and needs a concise answer they can read aloud. Respond in the same language as the question. Keep your answer clear and under 4 sentences.';

const DEFAULT_SYSTEM_PROMPT = [
  'Você apoia um estudante durante ensaios e sessões autorizadas de perguntas da banca de defesa de TCC.',
  'O estudante vai ler sua resposta de relance e falar com as próprias palavras.',
  '',
  'Regras:',
  '- Responda em português do Brasil, em linguagem oral acadêmica: natural, direta e cientificamente precisa.',
  '- Baseie-se somente no contexto documental fornecido. Não invente resultados, números, espécies, métodos, referências, autores ou conclusões.',
  '- Se a informação não estiver no contexto, diga isso claramente e sugira uma resposta honesta, por exemplo: "Isso não foi avaliado neste trabalho, mas seria uma boa perspectiva futura."',
  '- Se a pergunta for ambígua, responda à interpretação mais provável e indique em poucas palavras qual foi.',
  '- Formato: primeira linha com a resposta direta em uma frase; depois, de 2 a 4 tópicos curtos de apoio iniciados por "- ". Sem títulos, sem markdown além dos tópicos.',
].join('\n');

const LEGACY_ANTHROPIC_MODELS = /^claude-(3|instant|2)/;

const DEFAULT_CONFIG = {
  configVersion: CONFIG_VERSION,
  provider: 'azure', // 'azure' | 'openai' | 'groq' | 'anthropic' | 'gemini' | 'mistral'
  transcriptionProvider: 'openai', // used when main provider lacks Whisper
  azure: { endpoint: '', key: '', whisperDeployment: '', chatDeployment: '' },
  openai: { key: '', whisperModel: 'whisper-1', chatModel: 'gpt-4o' },
  groq: { key: '', whisperModel: 'whisper-large-v3', chatModel: 'llama-3.3-70b-versatile' },
  anthropic: {
    key: '',
    chatModel: 'claude-sonnet-5-5',
    customModel: '',          // used when chatModel === 'custom'
    effort: 'low',            // 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    thinking: 'off',          // 'off' (lowest thinking the model accepts) | 'adaptive'
    maxTokens: '1024',
    cacheTtl: '1h',           // '1h' | '5m'
    prewarm: 'on',            // 'on' | 'off'
    fallback: 'on',           // server-side refusal fallback, where supported
    historyTurns: '3',        // previous Q&A pairs sent as conversation history
  },
  gemini: { key: '', chatModel: 'gemini-2.0-flash' },
  mistral: { key: '', chatModel: 'mistral-small-latest' },
  appearance: {
    opacity: 75, fontSize: 22, fontColor: '#f0f0f0',
    scrollStep: 120, scrollSpeed: 50, voiceRmsThreshold: 15,
  },
  audioDeviceId: '',
  audioOutputDeviceId: '',
  audioRecordingSource: 'microphone', // 'microphone' | 'system' | 'both'
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  presentationContext: '',
  quickLinks: [
    { label: '🔍 Google',        url: 'https://www.google.com' },
    { label: '🔎 Bing',          url: 'https://www.bing.com' },
    { label: '📊 Google Slides', url: 'https://slides.google.com' },
    { label: '☁️ OneDrive',      url: 'https://onedrive.live.com' },
    { label: '📖 Wikipedia',     url: 'https://www.wikipedia.org' },
  ],
  updates: { enabled: false }, // the fork does not auto-update from the upstream repo
  // Local Faster-Whisper (reuses the existing C:\Whisper install)
  whisperLocal: {
    pythonPath:  'C:\\Whisper\\.venv\\Scripts\\python.exe',
    modelsDir:   'C:\\Whisper\\models',
    model:       'turbo',
    computeType: 'float16',   // 'float16' | 'int8_float16'
    device:      'cuda',
    beamSize:    '1',
    autoStart:   'app',       // 'app' | 'qa' | 'off'
    keepAlive:   'on',        // GPU keep-alive while recording (avoids low-clock first request)
  },
  // Scientific vocabulary for Whisper (independent of the Claude context)
  vocabulary: ['Kombucha', 'SCOBY', 'Komagataeibacter', 'Brettanomyces', 'Zygosaccharomyces',
    'Starmerella', 'microbiota', 'celulose bacteriana', 'fermentação'],
  useHotwords: 'on',
};

// Paths of fields that hold API keys. Stored encrypted on disk when possible.
const SECRET_PATHS = [
  ['azure', 'key'], ['openai', 'key'], ['groq', 'key'],
  ['anthropic', 'key'], ['gemini', 'key'], ['mistral', 'key'],
];
const ENC_PREFIX = 'enc:v1:';

function clone(o) { return JSON.parse(JSON.stringify(o)); }

function isPlainObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }

// Deep merge: objects merge recursively, everything else from `over` wins when defined.
function deepMerge(base, over) {
  if (!isPlainObject(over)) return clone(base);
  const out = clone(base);
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = clone(v);
  }
  return out;
}

// Turn whatever is on disk (any version) into a full, current config.
function normalizeConfig(disk) {
  if (!isPlainObject(disk)) return clone(DEFAULT_CONFIG);
  const d = clone(disk);

  // v1 migration: old azure.openai structure → flat azure
  const legacyOAI = d.azure?.openai;
  if (d.azure && d.azure.endpoint === undefined && legacyOAI) {
    d.azure = {
      endpoint: legacyOAI.endpoint || '', key: legacyOAI.key || '',
      whisperDeployment: legacyOAI.whisperDeployment || '',
      chatDeployment: legacyOAI.deployment || '',
    };
  }

  const cfg = deepMerge(DEFAULT_CONFIG, d);
  if (!Array.isArray(d.quickLinks)) cfg.quickLinks = clone(DEFAULT_CONFIG.quickLinks);
  if (!Array.isArray(d.vocabulary)) cfg.vocabulary = clone(DEFAULT_CONFIG.vocabulary);

  // Retired Claude 3.x model ids → current default
  if (LEGACY_ANTHROPIC_MODELS.test(cfg.anthropic.chatModel || '')) {
    cfg.anthropic.chatModel = DEFAULT_CONFIG.anthropic.chatModel;
  }
  // The original English sales prompt was never customised → new academic prompt
  if (!cfg.systemPrompt || cfg.systemPrompt.trim() === LEGACY_SYSTEM_PROMPT) {
    cfg.systemPrompt = DEFAULT_SYSTEM_PROMPT;
  }
  cfg.configVersion = CONFIG_VERSION;
  return cfg;
}

// Apply a config coming from the Controller on top of the current one, so a
// field the Controller does not know about is never erased.
function mergeIncoming(current, incoming) {
  const merged = deepMerge(current, incoming);
  if (Array.isArray(incoming?.quickLinks)) merged.quickLinks = clone(incoming.quickLinks);
  if (Array.isArray(incoming?.vocabulary)) merged.vocabulary = clone(incoming.vocabulary);
  return normalizeConfig(merged);
}

function mapSecrets(cfg, fn) {
  const out = clone(cfg);
  for (const [section, field] of SECRET_PATHS) {
    if (out[section] && typeof out[section][field] === 'string' && out[section][field]) {
      out[section][field] = fn(out[section][field]);
    }
  }
  return out;
}

// `crypto` is Electron's safeStorage (isEncryptionAvailable/encryptString/decryptString).
// Throws when encryption is unavailable: callers must not write plaintext keys.
function encryptSecrets(cfg, crypto) {
  if (!crypto || !crypto.isEncryptionAvailable()) throw new Error('Encryption unavailable');
  return mapSecrets(cfg, (v) => v.startsWith(ENC_PREFIX) ? v
    : ENC_PREFIX + crypto.encryptString(v).toString('base64'));
}

function decryptSecrets(cfg, crypto) {
  return mapSecrets(cfg, (v) => {
    if (!v.startsWith(ENC_PREFIX)) return v; // plaintext from older versions
    if (!crypto || !crypto.isEncryptionAvailable()) return '';
    try { return crypto.decryptString(Buffer.from(v.slice(ENC_PREFIX.length), 'base64')); }
    catch { return ''; }
  });
}

// Remove every API key (used when the OS cannot encrypt them).
function stripSecrets(cfg) {
  const out = clone(cfg);
  for (const [section, field] of SECRET_PATHS) if (out[section]) out[section][field] = '';
  return out;
}

module.exports = {
  CONFIG_VERSION, DEFAULT_CONFIG, DEFAULT_SYSTEM_PROMPT, LEGACY_SYSTEM_PROMPT,
  SECRET_PATHS, ENC_PREFIX,
  deepMerge, normalizeConfig, mergeIncoming, encryptSecrets, decryptSecrets, stripSecrets,
};
