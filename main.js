'use strict';
const { app, BrowserWindow, globalShortcut, ipcMain, dialog, Tray, Menu, safeStorage } = require('electron');
const { autoUpdater } = require('electron-updater');
const path  = require('path');
const fs    = require('fs');
const https = require('https');

// Tell Windows this is "onAIr", not generic Electron — helps with taskbar grouping & tray identity
app.setAppUserModelId('com.onair.tcc');

// The fork keeps its own data folder (%APPDATA%\onAIr-TCC) so it never touches
// the original onAIr installed on the same machine. Must run before any getPath('userData').
// ONAIR_USERDATA / ONAIR_LEGACY_USERDATA exist for tests: on Windows getPath('appData') ignores %APPDATA%.
const LEGACY_USERDATA = process.env.ONAIR_LEGACY_USERDATA || path.join(app.getPath('appData'), 'onAIr');
app.setPath('userData', process.env.ONAIR_USERDATA || path.join(app.getPath('appData'), 'onAIr-TCC'));

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); }

// ── State ─────────────────────────────────────────────────────────────────────

let win            = null;
let settingsWin    = null;
let tray           = null;
let moveModeActive = false;
let protected_     = true;   // overlay content-protection on by default
let protectedCtrl  = false;  // Controller window not protected by default (visible when sharing)

// ── Config ────────────────────────────────────────────────────────────────────

const { DEFAULT_CONFIG, SECRET_PATHS, ENC_PREFIX, normalizeConfig, mergeIncoming, encryptSecrets, decryptSecrets, stripSecrets } = require('./lib/config');
const claude = require('./lib/claude');

let config     = normalizeConfig(null);
let configPath = null;

let secretsStorage = 'none'; // 'encrypted' | 'memory-only' | 'none'

function loadConfig() {
  configPath = path.join(app.getPath('userData'), 'config.json');
  let raw = null;
  let imported = false;
  try { raw = fs.readFileSync(configPath, 'utf-8'); } catch {}
  if (raw == null) {
    // First run of the fork: import the original app's settings (read-only copy)
    try { raw = fs.readFileSync(path.join(LEGACY_USERDATA, 'config.json'), 'utf-8'); imported = true; } catch {}
  }
  try {
    config = raw ? decryptSecrets(normalizeConfig(JSON.parse(raw)), safeStorage) : normalizeConfig(null);
  } catch {
    config = normalizeConfig(null);
  }
  // First run of the fork: use the local Whisper when the C:\Whisper install exists
  if (imported && fs.existsSync(config.whisperLocal?.pythonPath || '')) config.transcriptionProvider = 'local';
  // Re-save at once so imported or older plaintext keys are stored encrypted
  if (imported || (raw && hasPlaintextSecrets(JSON.parse(raw)))) saveConfig();
}

function hasPlaintextSecrets(disk) {
  return SECRET_PATHS.some(([s, f]) => typeof disk?.[s]?.[f] === 'string' && disk[s][f] && !disk[s][f].startsWith(ENC_PREFIX));
}

function saveConfig() {
  if (!configPath) return;
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    // API keys are encrypted with Windows DPAPI (Electron safeStorage). There is
    // no plaintext fallback: without encryption, keys stay in memory only.
    const canEncrypt = safeStorage.isEncryptionAvailable();
    secretsStorage = canEncrypt ? 'encrypted' : 'memory-only';
    const onDisk = canEncrypt ? encryptSecrets(config, safeStorage) : stripSecrets(config);
    fs.writeFileSync(configPath, JSON.stringify(onDisk, null, 2), 'utf-8');
  } catch (e) {
    console.error('Could not save config:', e.message);
  }
}

// ── Provider helpers ──────────────────────────────────────────────────────────

// Returns { hostname, authHeader } for the active or a given provider config.
function providerHttp(p) {
  if (p === 'groq')   return { host: 'api.groq.com',   auth: `Bearer ${config.groq.key}` };
  if (p === 'openai') return { host: 'api.openai.com', auth: `Bearer ${config.openai.key}` };
  return null; // azure uses custom endpoint
}

// ── Connection test ───────────────────────────────────────────────────────────

function testProviderConnection(provider, cfg) {
  return new Promise((resolve) => {
    try {
      let hostname, path_, headers;
      if (provider === 'azure') {
        if (!cfg.endpoint || !cfg.key) return resolve({ ok: false, error: 'Endpoint and API key are required.' });
        const url = new URL(`${cfg.endpoint.replace(/\/$/, '')}/openai/deployments?api-version=2024-02-01`);
        hostname = url.hostname; path_ = url.pathname + url.search;
        headers  = { 'api-key': cfg.key };
      } else if (provider === 'anthropic') {
        if (!cfg.key) return resolve({ ok: false, error: 'API key is required.' });
        hostname = 'api.anthropic.com';
        path_    = '/v1/models';
        headers  = { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' };
      } else if (provider === 'gemini') {
        if (!cfg.key) return resolve({ ok: false, error: 'API key is required.' });
        hostname = 'generativelanguage.googleapis.com';
        path_    = '/v1beta/openai/models';
        headers  = { 'Authorization': `Bearer ${cfg.key}` };
      } else {
        if (!cfg.key) return resolve({ ok: false, error: 'API key is required.' });
        hostname = provider === 'groq' ? 'api.groq.com'
                 : provider === 'mistral' ? 'api.mistral.ai'
                 : 'api.openai.com';
        path_    = '/openai/v1/models';
        headers  = { 'Authorization': `Bearer ${cfg.key}` };
      }
      const req = https.request({ hostname, path: path_, method: 'GET', headers }, (res) => {
        resolve({ ok: res.statusCode === 200, error: res.statusCode !== 200 ? `HTTP ${res.statusCode} — check key` : null });
      });
      req.on('error', e => resolve({ ok: false, error: e.message }));
      req.setTimeout(8000, () => { req.destroy(); resolve({ ok: false, error: 'Timeout (8s)' }); });
      req.end();
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function findTxtArg(argv) {
  const start = app.isPackaged ? 1 : 2;
  return argv.slice(start).find(a => /\.txt$/i.test(a) && fs.existsSync(a)) || null;
}

function sendScript(filePath) {
  if (!win) return;
  try {
    const text = fs.readFileSync(filePath, 'utf-8');
    win.webContents.send('load-script', { text, filePath });
    // Notify Controller of the loaded filename
    const name = filePath.replace(/\\/g, '/').split('/').pop();
    settingsWin?.webContents.send('ctrl-script-loaded', name);
  } catch (e) {
    console.error('Could not read file:', e.message);
  }
}

async function openFilePicker() {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Load Script',
    filters: [{ name: 'Text Files', extensions: ['txt'] }],
    properties: ['openFile'],
  });
  if (!canceled && filePaths[0]) sendScript(filePaths[0]);
}

function toggleMoveMode() {
  moveModeActive = !moveModeActive;
  win?.setIgnoreMouseEvents(!moveModeActive, { forward: true });
  win?.webContents.send('move-mode', moveModeActive);
}

// ── Main overlay window ───────────────────────────────────────────────────────

function createWindow() {
  win = new BrowserWindow({
    width: 720,
    height: 300,
    x: 80,
    y: 40,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    resizable: true,
    minWidth: 320,
    minHeight: 120,
    icon: path.join(__dirname, 'assets', 'app-icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      webviewTag: true,
    },
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.setContentProtection(true);

  // Allow microphone access from renderer
  win.webContents.session.setPermissionRequestHandler((_, permission, callback) => {
    callback(permission === 'media');
  });
  protected_ = true;
  moveModeActive = true;           // start in move mode — user can drag/resize immediately
  win.setIgnoreMouseEvents(true, { forward: true }); // click-through during load
  win.setAlwaysOnTop(true, 'screen-saver');

  win.webContents.on('did-finish-load', () => {
    win.webContents.send('apply-config', {
      ...config.appearance,
      audioDeviceId:        config.audioDeviceId,
      audioOutputDeviceId:  config.audioOutputDeviceId,
      audioRecordingSource: config.audioRecordingSource,
    });
    win.setIgnoreMouseEvents(false); // make interactive now that page is ready
    win.webContents.send('move-mode', true); // confirm move mode to renderer
    const file = findTxtArg(process.argv);
    if (file) sendScript(file);
  });

  // Closing the overlay = quit the app
  win.on('close', () => app.quit());
}

// ── Settings window ───────────────────────────────────────────────────────────

function createSettingsWindow() {
  if (settingsWin) { settingsWin.focus(); return; }

  settingsWin = new BrowserWindow({
    width: 520,
    height: 640,
    minWidth: 400,
    minHeight: 500,
    title: 'onAIr — Controller',
    resizable: true,
    maximizable: true,
    alwaysOnTop: false,
    skipTaskbar: false,
    icon: path.join(__dirname, 'assets', 'app-icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload-settings.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  settingsWin.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  settingsWin.setMenuBarVisibility(false);
  settingsWin.on('closed', () => { settingsWin = null; });

  // Send current controller protect state once loaded
  settingsWin.webContents.on('did-finish-load', () => {
    settingsWin.webContents.send('controller-protect-state', protectedCtrl);
  });
}

// ── Tray ──────────────────────────────────────────────────────────────────────

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'tray-icon.png');
  tray = new Tray(iconPath);
  tray.setToolTip('onAIr');

  const menu = Menu.buildFromTemplate([
    { label: 'onAIr', enabled: false },
    { type: 'separator' },
    { label: 'Load Script…',      click: () => openFilePicker() },
    { label: 'Controller…',       click: () => createSettingsWindow() },
    { type: 'separator' },
    { label: 'Toggle Move Mode',  click: () => toggleMoveMode() },
    { type: 'separator' },
    { label: 'Check for Updates…', click: () => checkForUpdates(false) },
    { type: 'separator' },
    { label: 'Quit',              click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', () => win?.show());
}

// ── Hotkeys ───────────────────────────────────────────────────────────────────

function registerHotkeys() {
  const logLines = [];

  const toRegister = [
    { keys: ['CommandOrControl+Alt+PageUp'],
      label: 'scroll-up',
      handler: () => win?.webContents.send('scroll', -config.appearance.scrollStep) },

    { keys: ['CommandOrControl+Alt+PageDown'],
      label: 'scroll-down',
      handler: () => win?.webContents.send('scroll', config.appearance.scrollStep) },

    { keys: ['CommandOrControl+Alt+O'],
      label: 'open-file',
      handler: () => openFilePicker() },

    { keys: ['CommandOrControl+Alt+Home', 'CommandOrControl+Alt+Insert'],
      label: 'move-mode',
      handler: () => toggleMoveMode() },

    { keys: ['CommandOrControl+Alt+,'],
      label: 'settings',
      handler: () => createSettingsWindow() },

    { keys: ['CommandOrControl+Alt+R'],
      label: 'record',
      handler: () => win?.webContents.send('toggle-recording') },

    { keys: ['CommandOrControl+Alt+M'],
      label: 'mode-switch',
      handler: () => win?.webContents.send('switch-mode') },

    { keys: ['CommandOrControl+Alt+X'],
      label: 'cancel-answer',
      handler: () => cancelAnswer() },

    { keys: ['CommandOrControl+Alt+Y'],
      label: 'repeat-question',
      handler: () => win?.webContents.send('repeat-question') },
  ];

  const registered = [];
  const failed     = [];

  for (const entry of toRegister) {
    let ok = false;
    for (const key of entry.keys) {
      try {
        const success = globalShortcut.register(key, entry.handler);
        logLines.push(`${success ? '✅' : '❌'} ${key} (${entry.label})`);
        if (success) { registered.push(`${entry.label}: ${key}`); ok = true; break; }
      } catch (e) {
        logLines.push(`💥 ${key} (${entry.label}): ${e.message}`);
      }
    }
    if (!ok) failed.push(entry.label);
  }

  // userData, not __dirname: inside the installed app __dirname is the read-only app.asar
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'hotkey-log.txt'), logLines.join('\n') + '\n');
  } catch (e) {
    console.warn('Could not write hotkey log:', e.message);
  }

  win?.webContents.on('did-finish-load', () => {
    win?.webContents.send('hotkey-status', { registered, failed });
  });
}

// ── Whisper transcription (provider-aware) ────────────────────────────────────

// Providers that natively support Whisper via OpenAI-compatible transcription endpoint
const WHISPER_CAPABLE = ['azure', 'openai', 'groq'];

function getTranscriptionProvider() {
  if (config.transcriptionProvider === 'local') return 'local';
  const main = config.provider || 'azure';
  return WHISPER_CAPABLE.includes(main) ? main : (config.transcriptionProvider || 'openai');
}

function transcribeWithWhisper(audioBuffer) {
  const p = getTranscriptionProvider();

  // Build multipart body — Azure doesn't need a model field; others do.
  const boundary = '----OnAIrWhisper' + Date.now().toString(36);
  const crlf     = '\r\n';
  const parts    = [];

  if (p !== 'azure') {
    const modelName = p === 'groq' ? config.groq.whisperModel : config.openai.whisperModel;
    parts.push(Buffer.from(
      `--${boundary}${crlf}Content-Disposition: form-data; name="model"${crlf}${crlf}${modelName}${crlf}`
    ));
  }
  parts.push(Buffer.from(
    `--${boundary}${crlf}` +
    `Content-Disposition: form-data; name="file"; filename="audio.webm"${crlf}` +
    `Content-Type: audio/webm${crlf}${crlf}`
  ));
  parts.push(audioBuffer);
  parts.push(Buffer.from(`${crlf}--${boundary}--${crlf}`));
  const body = Buffer.concat(parts);

  let hostname, reqPath, authHeader;
  try {
    if (p === 'azure') {
      const { endpoint, key, whisperDeployment } = config.azure;
      if (!endpoint || !key || !whisperDeployment)
        return Promise.resolve({ ok: false, error: 'Azure: endpoint, key and Whisper Deployment are required.' });
      authHeader = key; // used as 'api-key'
      const url  = new URL(`${endpoint.replace(/\/$/, '')}/openai/deployments/${encodeURIComponent(whisperDeployment)}/audio/transcriptions?api-version=2024-06-01`);
      hostname = url.hostname; reqPath = url.pathname + url.search;
    } else {
      const cfg = p === 'groq' ? config.groq : config.openai;
      if (!cfg.key) return Promise.resolve({ ok: false, error: `${p}: API key is required.` });
      hostname   = p === 'groq' ? 'api.groq.com' : 'api.openai.com';
      reqPath    = '/openai/v1/audio/transcriptions';
      authHeader = `Bearer ${cfg.key}`;
    }
  } catch (e) {
    return Promise.resolve({ ok: false, error: 'Config error: ' + e.message });
  }

  return new Promise((resolve) => {
    const headers = {
      'Content-Type':   `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length,
    };
    if (p === 'azure') headers['api-key']       = authHeader;
    else               headers['Authorization'] = authHeader;

    const req = https.request({ hostname, path: reqPath, method: 'POST', headers }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (res.statusCode === 200 && json.text)
            resolve({ ok: true, text: json.text.trim() });
          else
            resolve({ ok: false, error: json.error?.message || `HTTP ${res.statusCode}: ${data.slice(0, 200)}` });
        } catch (e) { resolve({ ok: false, error: 'Parse error: ' + e.message }); }
      });
    });
    req.on('error', e => resolve({ ok: false, error: 'Network: ' + e.message }));
    req.setTimeout(60000, () => { req.destroy(); resolve({ ok: false, error: 'Whisper timeout (60s)' }); });
    req.write(body);
    req.end();
  });
}

// ── Chat completion (provider-aware) ─────────────────────────────────────────

function getAIResponse(question) {
  const p = config.provider || 'azure';
  const systemPrompt = config.systemPrompt || DEFAULT_CONFIG.systemPrompt;

  // OpenAI-compatible messages array (used by azure / openai / groq / gemini / mistral)
  const messages = [{ role: 'system', content: systemPrompt }];
  if (config.presentationContext?.trim()) {
    messages.push({ role: 'system', content: `Presentation context:\n${config.presentationContext.trim()}` });
  }
  messages.push({ role: 'user', content: question });

  // Anthropic is handled by askAnthropic() (streaming + prompt caching).

  // ── All other providers: OpenAI-compatible /chat/completions ─────────────────
  let hostname, reqPath, authHeader, bodyObj;
  try {
    if (p === 'azure') {
      const { endpoint, key, chatDeployment } = config.azure;
      if (!endpoint || !key || !chatDeployment)
        return Promise.resolve({ ok: false, error: 'Azure: endpoint, key and Chat Deployment are required.' });
      const url = new URL(`${endpoint.replace(/\/$/, '')}/openai/deployments/${encodeURIComponent(chatDeployment)}/chat/completions?api-version=2024-05-01-preview`);
      hostname = url.hostname; reqPath = url.pathname + url.search;
      authHeader = null;
      bodyObj = { messages, max_tokens: 1024, temperature: 0.7 };
    } else if (p === 'gemini') {
      const { key, chatModel } = config.gemini || {};
      if (!key) return Promise.resolve({ ok: false, error: 'Gemini: API key is required.' });
      hostname   = 'generativelanguage.googleapis.com';
      reqPath    = '/v1beta/openai/chat/completions';
      authHeader = `Bearer ${key}`;
      bodyObj    = { model: chatModel || 'gemini-2.0-flash', messages, max_tokens: 1024, temperature: 0.7 };
    } else if (p === 'mistral') {
      const { key, chatModel } = config.mistral || {};
      if (!key) return Promise.resolve({ ok: false, error: 'Mistral: API key is required.' });
      hostname   = 'api.mistral.ai';
      reqPath    = '/v1/chat/completions';
      authHeader = `Bearer ${key}`;
      bodyObj    = { model: chatModel || 'mistral-small-latest', messages, max_tokens: 1024, temperature: 0.7 };
    } else {
      // openai or groq
      const cfg = p === 'groq' ? config.groq : config.openai;
      if (!cfg.key) return Promise.resolve({ ok: false, error: `${p}: API key is required.` });
      hostname   = p === 'groq' ? 'api.groq.com' : 'api.openai.com';
      reqPath    = '/openai/v1/chat/completions';
      authHeader = `Bearer ${cfg.key}`;
      bodyObj = { model: cfg.chatModel, messages, max_tokens: 1024, temperature: 0.7 };
    }
  } catch (e) {
    return Promise.resolve({ ok: false, error: 'Config error: ' + e.message });
  }

  const body = JSON.stringify(bodyObj);
  return new Promise((resolve) => {
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    if (p === 'azure') headers['api-key']       = config.azure.key;
    else               headers['Authorization'] = authHeader;

    const req = https.request({ hostname, path: reqPath, method: 'POST', headers }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const text = json.choices?.[0]?.message?.content?.trim();
          if (text) resolve({ ok: true, text });
          else resolve({ ok: false, error: json.error?.message || 'No response' });
        } catch (e) { resolve({ ok: false, error: 'Parse error: ' + e.message }); }
      });
    });
    req.on('error', e => resolve({ ok: false, error: 'Network: ' + e.message }));
    req.setTimeout(30000, () => { req.destroy(); resolve({ ok: false, error: 'Timeout (30s)' }); });
    req.write(body);
    req.end();
  });
}

// ── Local Faster-Whisper (child process managed by onAIr) ────────────────────

const { WhisperService } = require('./lib/whisperService');
// The Python script must live outside app.asar so python.exe can read it
const WHISPER_SCRIPT = path.join(__dirname, 'whisper', 'onair_whisper_server.py').replace('app.asar', 'app.asar.unpacked');
const whisper = new WhisperService({
  scriptPath: WHISPER_SCRIPT,
  logDir: path.join(app.getPath('userData'), 'whisper'),
  getConfig: () => config.whisperLocal,
});
whisper.on('state', (st) => {
  win?.webContents.send('whisper-state', st);
  settingsWin?.webContents.send('whisper-state', st);
});

// trigger: 'app' (startup) or 'qa' (entering Perguntas / recording)
function ensureWhisper(trigger) {
  if (config.transcriptionProvider !== 'local') return whisper.state;
  const auto = config.whisperLocal?.autoStart || 'app';
  if (auto === 'off' && trigger !== 'manual') return whisper.state;
  if (auto === 'qa' && trigger === 'app') return whisper.state;
  if (['stopped', 'error'].includes(whisper.state.status)) whisper.start();
  return whisper.state;
}

function whisperSettingsKey() {
  return JSON.stringify([config.transcriptionProvider === 'local', config.whisperLocal]);
}

// ── Anthropic Claude: streaming, prompt caching, pre-warm, metrics ───────────

const qaSession = {
  history: [],          // [{ question, answer }] for follow-up questions
  abort: null,          // AbortController of the answer in progress
  lastWarm: null,       // { key, at } of the last cache write/read
};

function anthropicConfigOk() {
  return config.provider === 'anthropic' && !!config.anthropic?.key && !!claude.resolveModel(config.anthropic);
}

function historyForRequest() {
  const n = Math.max(0, Math.min(10, parseInt(config.anthropic?.historyTurns, 10) || 0));
  return n ? qaSession.history.slice(-n) : [];
}

// Key that changes whenever the cached prefix would change.
function cachePrefixKey() {
  const ac = config.anthropic || {};
  return JSON.stringify([claude.resolveModel(ac), ac.effort, ac.thinking, ac.cacheTtl,
    config.systemPrompt, config.presentationContext]);
}

function markCacheWarm() { qaSession.lastWarm = { key: cachePrefixKey(), at: Date.now() }; }

function cacheProbablyWarm() {
  const w = qaSession.lastWarm;
  if (!w || w.key !== cachePrefixKey()) return false;
  const ttlMs = config.anthropic?.cacheTtl === '5m' ? 5 * 60_000 : 60 * 60_000;
  return Date.now() - w.at < ttlMs - 60_000; // 1 min safety margin
}

function sendOverlay(channel, payload) { win?.webContents.send(channel, payload); }

let prewarmInFlight = null;
async function prewarmAnthropic({ force = false } = {}) {
  if (!anthropicConfigOk() || config.anthropic.prewarm === 'off') return { ok: false, skipped: true };
  if (!force && cacheProbablyWarm()) return { ok: true, skipped: true };
  if (prewarmInFlight) return prewarmInFlight;
  prewarmInFlight = doPrewarm().finally(() => { prewarmInFlight = null; });
  return prewarmInFlight;
}

async function doPrewarm() {
  const ac = config.anthropic;
  const params = claude.buildParams({ anthropic: ac, systemPrompt: config.systemPrompt,
    context: config.presentationContext, question: '', warmup: true });
  sendOverlay('ai-cache-state', { state: 'warming' });
  const r = await claude.prewarm({ client: claude.makeClient(ac), params });
  if (r.ok) markCacheWarm();
  sendOverlay('ai-cache-state', { state: r.ok ? 'warm' : 'cold', error: r.error, cost: r.cost, usage: r.usage });
  if (r.ok) appendMetrics({ kind: 'prewarm', model: params.model, usage: r.usage, cost: r.cost });
  return r;
}

async function askAnthropic({ id, question }) {
  const ac = config.anthropic;
  cancelAnswer(); // never two answers at once
  if (prewarmInFlight) await prewarmInFlight.catch(() => {}); // read the cache instead of writing it twice
  const ctrl = new AbortController();
  qaSession.abort = ctrl;
  const params = claude.buildParams({ anthropic: ac, systemPrompt: config.systemPrompt,
    context: config.presentationContext, question, history: historyForRequest() });
  const r = await claude.streamAnswer({
    client: claude.makeClient(ac), ac, params, signal: ctrl.signal,
    onText:       (text) => sendOverlay('ai-delta', { id, text }),
    onFirstToken: ()     => sendOverlay('ai-first-token', { id }),
    onSlow:       ()     => sendOverlay('ai-slow', { id }),
  });
  if (qaSession.abort === ctrl) qaSession.abort = null;
  if (r.ok) {
    markCacheWarm();
    qaSession.history.push({ question, answer: r.text });
    if (qaSession.history.length > 20) qaSession.history.shift();
  }
  const out = {
    ok: r.ok, id, text: r.ok ? r.text : r.partialText, error: r.error, cancelled: r.cancelled,
    stopReason: r.stopReason, model: params.model, usage: r.usage, cost: r.cost, cacheRatio: r.cacheRatio,
    timing: r.timing ? {
      ttftMs:  r.timing.firstToken != null ? r.timing.firstToken - r.timing.requestStart : null,
      totalMs: r.timing.done - r.timing.requestStart,
    } : null,
  };
  return out;
}

function cancelAnswer() {
  if (qaSession.abort) { qaSession.abort.abort(); qaSession.abort = null; return true; }
  return false;
}

// One CSV line per question / pre-warm, for comparing settings across rehearsals.
const METRICS_HEADER = 'timestamp,kind,provider,model,stt_ms,ttft_ms,llm_total_ms,end_to_first_token_ms,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,cost_usd,stop_reason,ok\n';
function appendMetrics(m) {
  try {
    const file = path.join(app.getPath('userData'), 'metrics.csv');
    if (!fs.existsSync(file)) fs.writeFileSync(file, METRICS_HEADER);
    const u = m.usage || {};
    const row = [new Date().toISOString(), m.kind, m.provider || config.provider, m.model || '',
      m.sttMs ?? '', m.ttftMs ?? '', m.totalMs ?? '', m.endToFirstTokenMs ?? '',
      u.input_tokens ?? '', u.cache_read_input_tokens ?? '', u.cache_creation_input_tokens ?? '', u.output_tokens ?? '',
      m.cost ?? '', m.stopReason || '', m.ok === false ? 0 : 1];
    fs.appendFileSync(file, row.map(v => String(v).replace(/[,\n]/g, ' ')).join(',') + '\n');
  } catch (e) {
    console.warn('Could not write metrics:', e.message);
  }
}

// ── Auto-updater ──────────────────────────────────────────────────────────────

function setupAutoUpdater() {
  // Silent in dev mode (running from source, not installed)
  if (!app.isPackaged) return;
  // The fork must never pull the upstream build over itself
  if (!config.updates?.enabled) return;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  // Private repo needs a GitHub token. Accept from env var (set by installer
  // or by the user in their system environment variables).
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
  if (token) autoUpdater.setFeedURL({ provider: 'github', owner: 'rafasouza_microsoft', repo: 'onair', private: true, token });

  autoUpdater.on('update-available', (info) => {
    dialog.showMessageBox({
      type: 'info',
      title: 'Update Available',
      message: `onAIr ${info.version} is available`,
      detail: `You are running ${app.getVersion()}.\n\nDo you want to download and install the update now?`,
      buttons: ['Download & Install', 'Later'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) autoUpdater.downloadUpdate();
    });
  });

  autoUpdater.on('update-downloaded', () => {
    dialog.showMessageBox({
      type: 'info',
      title: 'Update Ready',
      message: 'Update downloaded',
      detail: 'The update will be installed when you quit onAIr. Restart now?',
      buttons: ['Restart Now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) autoUpdater.quitAndInstall();
    });
  });

  autoUpdater.on('error', (err) => {
    // Log silently — don't bother user with update errors
    console.error('[updater]', err.message);
  });
}

function checkForUpdates(silent = false) {
  if (!config.updates?.enabled) {
    if (!silent) dialog.showMessageBox({ type: 'info', title: 'Atualizações', message: 'A atualização automática está desativada nesta versão do onAIr (fork).' });
    return;
  }
  if (!app.isPackaged) {
    if (!silent) dialog.showMessageBox({ type: 'info', title: 'Dev Mode', message: 'Auto-update not available in development mode.\n\nRun the installed app to check for updates.' });
    return;
  }
  if (!silent) {
    autoUpdater.once('update-not-available', () => {
      dialog.showMessageBox({ type: 'info', title: 'Up to date', message: `onAIr ${app.getVersion()} is the latest version.` });
    });
  }
  autoUpdater.checkForUpdates().catch(err => {
    if (!silent) dialog.showMessageBox({ type: 'warning', title: 'Update Check Failed', message: err.message + '\n\nMake sure GH_TOKEN is set in your environment variables, or check for updates manually at github.com/rafasouza_microsoft/onair/releases' });
  });
}



app.on('second-instance', (_, argv) => {
  const file = findTxtArg(argv);
  if (file) sendScript(file);
});

app.whenReady().then(() => {
  loadConfig();
  createWindow();
  registerHotkeys();
  createTray();
  setupAutoUpdater();
  ensureWhisper('app');
  // Open Controller window automatically on launch
  createSettingsWindow();
  // Check for updates 10s after launch — quiet, only prompts if update found
  setTimeout(() => checkForUpdates(true), 10_000);
});

app.on('will-quit', () => { cancelAnswer(); globalShortcut.unregisterAll(); });

// Stop the Whisper server (and its whole process tree) before onAIr exits.
let whisperStopped = false;
app.on('before-quit', (e) => {
  if (whisperStopped || !whisper.proc) return;
  e.preventDefault();
  whisper.stop().finally(() => { whisperStopped = true; app.quit(); });
});
// No-op: let win.on('close') handle quit so closing settings alone doesn't exit
app.on('window-all-closed', () => {});

// ── IPC: overlay ─────────────────────────────────────────────────────────────

// Whisper transcription: renderer sends audio buffer, main calls Azure OpenAI Whisper
ipcMain.handle('transcribe-audio', async (_, audioData) => {
  const buf = Buffer.isBuffer(audioData)
    ? audioData
    : Buffer.from(audioData instanceof ArrayBuffer ? audioData : new Uint8Array(audioData));
  if (getTranscriptionProvider() === 'local') {
    return whisper.transcribe(buf, { mime: 'audio/webm', vocabulary: config.vocabulary,
      useHotwords: config.useHotwords !== 'off', language: 'pt' });
  }
  return transcribeWithWhisper(buf);
});

ipcMain.handle('whisper-ensure', () => ensureWhisper('qa'));
ipcMain.handle('whisper-state',  () => whisper.state);
ipcMain.on('whisper-recording', (_, active) => { if (getTranscriptionProvider() === 'local') whisper.setRecording(!!active); });
ipcMain.handle('whisper-restart', async () => { await whisper.stop(); return whisper.start(); });

// AI response: renderer sends recognised text, main calls OpenAI GPT
ipcMain.handle('get-ai-response', async (_, question) => getAIResponse(question));

// Streaming answer: Anthropic streams deltas over 'ai-delta'; other providers
// answer in one piece through the original non-streaming path.
ipcMain.handle('ai-ask', async (_, { id, question, sttMs, endToRequestMs }) => {
  let r;
  if (config.provider === 'anthropic') {
    if (!anthropicConfigOk()) return { ok: false, id, error: 'Configure a chave e o modelo do Claude no Controller (aba AI).' };
    r = await askAnthropic({ id, question });
  } else {
    const t0 = performance.now();
    const plain = await getAIResponse(question);
    const totalMs = performance.now() - t0;
    if (plain.ok) sendOverlay('ai-delta', { id, text: plain.text });
    r = { ok: plain.ok, id, text: plain.text, error: plain.error, model: config.provider,
          timing: { ttftMs: totalMs, totalMs } };
  }
  const endToFirstTokenMs = (endToRequestMs != null && r.timing?.ttftMs != null) ? endToRequestMs + r.timing.ttftMs : null;
  r.endToFirstTokenMs = endToFirstTokenMs;
  appendMetrics({ kind: 'question', model: r.model, usage: r.usage, cost: r.cost, stopReason: r.stopReason,
    ok: r.ok, sttMs, ttftMs: r.timing?.ttftMs, totalMs: r.timing?.totalMs, endToFirstTokenMs });
  return r;
});

ipcMain.handle('ai-cancel',  () => cancelAnswer());
ipcMain.handle('ai-prewarm', () => { ensureWhisper('qa'); return prewarmAnthropic(); });
ipcMain.handle('ai-clear-history', () => { qaSession.history = []; return true; });

ipcMain.handle('toggle-protect', () => {
  protected_ = !protected_;
  win?.setContentProtection(protected_);
  win?.webContents.send('protect-state', protected_);
  settingsWin?.webContents.send('protect-state', protected_);
  return protected_;
});

ipcMain.handle('toggle-controller-protect', () => {
  protectedCtrl = !protectedCtrl;
  settingsWin?.setContentProtection(protectedCtrl);
  settingsWin?.webContents.send('controller-protect-state', protectedCtrl);
  return protectedCtrl;
});

ipcMain.handle('open-file',        () => openFilePicker());
ipcMain.handle('quit',             () => app.quit());
ipcMain.handle('minimize',         () => win?.minimize());
ipcMain.handle('toggle-move-mode', () => toggleMoveMode());
ipcMain.handle('open-settings',    () => createSettingsWindow());

ipcMain.on('set-ignore-mouse', (_, ignore) => {
  if (moveModeActive) return;
  win?.setIgnoreMouseEvents(ignore, { forward: true });
});

// Control-bar slider changes — keep in-memory in sync (not persisted until Settings saves)
ipcMain.on('update-appearance', (_, partial) => {
  config.appearance = { ...config.appearance, ...partial };
});

// Live preview from Controller window — applies to overlay without saving
ipcMain.on('preview-appearance', (_, partial) => {
  win?.webContents.send('apply-config', partial);
});

// Controller → overlay: virtual scroll, mode change, and browser URL
ipcMain.on('scroll-by',        (_, delta) => { win?.webContents.send('scroll-by',       delta); });
ipcMain.on('set-scroll-mode',  (_, mode)  => { win?.webContents.send('set-scroll-mode',  mode);  });
ipcMain.on('load-browser-url', (_, url)   => { win?.webContents.send('load-browser-url', url);   });

// ── IPC: settings window ──────────────────────────────────────────────────────

ipcMain.handle('check-for-updates', () => checkForUpdates(false));

ipcMain.handle('get-app-version', () => app.getVersion());

ipcMain.handle('get-config',  () => ({ ...config, __protected: protected_, __controllerProtected: protectedCtrl,
  __defaultSystemPrompt: DEFAULT_CONFIG.systemPrompt, __secretsStorage: secretsStorage }));

ipcMain.handle('save-config', (_, newConfig) => {
  // Merge instead of replace: fields the Controller does not send are kept
  const whisperBefore = whisperSettingsKey();
  config = mergeIncoming(config, newConfig);
  if (whisperSettingsKey() !== whisperBefore) {
    whisper.stop().then(() => ensureWhisper('app'));
  }
  saveConfig();
  win?.webContents.send('apply-config', {
    ...config.appearance,
    audioDeviceId:        config.audioDeviceId,
    audioOutputDeviceId:  config.audioOutputDeviceId,
    audioRecordingSource: config.audioRecordingSource,
  });
  return { ok: true };
});

ipcMain.handle('test-connection', async (_, { provider, cfg }) => {
  if (provider === 'local') {
    config.whisperLocal = { ...config.whisperLocal, ...cfg };
    if (whisper.state.status === 'ready') await whisper.stop();
    const st = await whisper.start();
    if (st.status !== 'ready') return { ok: false, error: st.error || st.status };
    return { ok: true, note: `Pronto em ${(st.readyMs / 1000).toFixed(1)} s · ${st.device} ${st.computeType} · aquecimento ${(st.warmupMs || []).join(' / ')} ms` };
  }
  if (provider === 'anthropic') {
    if (!cfg.key) return { ok: false, error: 'Informe a chave da API.' };
    try {
      const ids = await claude.listModels(claude.makeClient(cfg, { maxRetries: 0, timeout: 10_000 }));
      const model = claude.resolveModel(cfg);
      const found = ids.includes(model);
      return { ok: true, models: ids, modelFound: found,
               note: found ? `Modelo ${model} disponível` : `Conectado, mas ${model} não aparece na lista da sua conta` };
    } catch (e) {
      return { ok: false, error: claude.describeError(e) };
    }
  }
  return await testProviderConnection(provider, cfg);
});

ipcMain.handle('get-claude-models', () => claude.MODEL_OPTIONS);
