'use strict';
// Manages the local Faster-Whisper server as a child process of onAIr:
// start (hidden window), DLL setup (done by the Python script), health polling,
// GPU warm-up, automatic restart, transcription requests and clean shutdown.

const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs     = require('fs');
const http   = require('http');
const net    = require('net');
const path   = require('path');
const { EventEmitter } = require('events');

const DEFAULTS = {
  pythonPath:  'C:\\Whisper\\.venv\\Scripts\\python.exe',
  modelsDir:   'C:\\Whisper\\models',
  model:       'turbo',
  computeType: 'float16',
  device:      'cuda',
  beamSize:    '1',
  autoStart:   'app',   // 'app' (with onAIr) | 'qa' (when entering Perguntas) | 'off'
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

function request({ port, token, method = 'GET', urlPath, body, headers = {}, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath,
      headers: { 'X-OnAIr-Token': token, ...headers, ...(body ? { 'Content-Length': body.length } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout ${timeoutMs} ms`)));
    if (body) req.write(body);
    req.end();
  });
}

function multipart(fields, file) {
  const boundary = '----onAIrLocal' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v == null || v === '') continue;
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
  parts.push(file.data);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

// "Termos: a, b, c." — Whisper uses it as preceding text and tends to copy the spelling.
function buildPrompt(vocabulary) {
  const terms = (vocabulary || []).map(t => t.trim()).filter(Boolean);
  if (!terms.length) return '';
  let out = 'Defesa de TCC. Termos: ';
  for (const t of terms) {
    if ((out + t).length > 600) break; // ~200 tokens max for the prompt
    out += (out.endsWith(': ') ? '' : ', ') + t;
  }
  return out + '.';
}

class WhisperService extends EventEmitter {
  constructor({ scriptPath, logDir, getConfig }) {
    super();
    this.scriptPath = scriptPath;
    this.logDir = logDir;
    this.getConfig = getConfig; // () => whisperLocal section of the config
    this.proc = null;
    this.port = null;
    this.token = null;
    this.state = { status: 'stopped' }; // stopped | starting | loading | warming | ready | error
    this.restarts = 0;
    this.stopping = false;
    this.startPromise = null;
  }

  cfg() { return { ...DEFAULTS, ...(this.getConfig() || {}) }; }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.state);
  }

  pidFile() { return path.join(this.logDir, 'whisper.pid'); }

  // Kill a server left behind by a crashed onAIr (only if it is really ours).
  async cleanupOrphan() {
    let pid;
    try { pid = parseInt(fs.readFileSync(this.pidFile(), 'utf8'), 10); } catch { return; }
    if (!pid) return;
    if (process.platform === 'win32') {
      const cmdline = await new Promise(res => execFile('powershell.exe',
        ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { windowsHide: true }, (err, out) => res(err ? '' : String(out))));
      if (cmdline.includes('onair_whisper_server.py')) await killTree(pid);
    } else {
      try { process.kill(pid, 0); process.kill(pid, 'SIGTERM'); } catch {}
    }
    try { fs.unlinkSync(this.pidFile()); } catch {}
  }

  validate() {
    const c = this.cfg();
    if (!fs.existsSync(c.pythonPath)) return `Python não encontrado em ${c.pythonPath}`;
    if (!fs.existsSync(this.scriptPath)) return `Script do servidor não encontrado: ${this.scriptPath}`;
    return null;
  }

  start() {
    if (this.startPromise) return this.startPromise;
    if (this.proc && this.state.status === 'ready') return Promise.resolve(this.state);
    this.startPromise = this._start().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  async _start() {
    const problem = this.validate();
    if (problem) { this.setState({ status: 'error', error: problem }); return this.state; }
    await this.cleanupOrphan();
    const c = this.cfg();
    this.stopping = false;
    this.port = await freePort();
    this.token = crypto.randomBytes(16).toString('hex');
    const t0 = Date.now();
    this.setState({ status: 'starting', error: null, startedAt: t0, port: this.port });

    fs.mkdirSync(this.logDir, { recursive: true });
    const log = fs.createWriteStream(path.join(this.logDir, 'whisper.log'), { flags: 'a' });
    log.write(`\n=== ${new Date().toISOString()} start (model ${c.model}, ${c.device}, ${c.computeType}) ===\n`);

    const argv = [this.scriptPath, '--port', String(this.port), '--token', this.token,
      '--model', c.model, '--models-dir', c.modelsDir, '--device', c.device,
      '--compute-type', c.computeType, '--parent-pid', String(process.pid)];
    const proc = spawn(c.pythonPath, ['-u', ...argv], {
      cwd: path.dirname(c.pythonPath),
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = proc;
    try { fs.writeFileSync(this.pidFile(), String(proc.pid)); } catch {}
    const tail = [];
    const onOut = (d) => { log.write(d); const s = String(d); tail.push(s); if (tail.length > 30) tail.shift(); };
    proc.stdout.on('data', onOut);
    proc.stderr.on('data', onOut);
    proc.on('exit', (code, signal) => {
      log.write(`=== exit code ${code} signal ${signal} ===\n`); log.end();
      if (this.proc === proc) this.proc = null;
      try { fs.unlinkSync(this.pidFile()); } catch {}
      if (this.stopping) return; // stop() sets the final state
      const lastLines = tail.join('').split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
      this.setState({ status: 'error', error: `Whisper encerrou (código ${code}). ${lastLines}` });
      if (this.restarts < 3) {
        const delay = 2000 * 2 ** this.restarts++;
        setTimeout(() => { if (!this.stopping) this.start(); }, delay);
      }
    });
    proc.on('error', (e) => this.setState({ status: 'error', error: e.message }));

    // Poll /health until the model is loaded AND warmed up on the GPU.
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline && this.proc === proc) {
      await new Promise(r => setTimeout(r, 300));
      let h;
      try { h = await request({ port: this.port, token: this.token, urlPath: '/health', timeoutMs: 2000 }); }
      catch { continue; } // server not listening yet
      if (h.status !== 200 || !h.json) continue;
      const s = h.json;
      if (s.status === 'ready') {
        this.restarts = 0;
        this.setState({ status: 'ready', error: null, readyMs: Date.now() - t0, loadMs: s.load_ms,
          warmupMs: s.warmup_ms, versions: s.versions, computeType: s.compute_type, device: s.device, pid: proc.pid });
        return this.state;
      }
      if (s.status === 'error') { await this.stop({ finalStatus: 'error', error: s.error }); return this.state; }
      if (s.status !== this.state.status) this.setState({ status: s.status });
    }
    if (this.proc === proc) {
      await this.stop({ finalStatus: 'error', error: 'Whisper não ficou pronto em 180 s' });
    }
    return this.state;
  }

  async stop({ finalStatus = 'stopped', error = null } = {}) {
    this.stopping = true;
    const proc = this.proc;
    const finish = () => this.setState(finalStatus === 'error' ? { status: 'error', error } : { status: 'stopped', error: null });
    if (!proc) { finish(); return; }
    this.setRecording(false);
    try { await request({ port: this.port, token: this.token, method: 'POST', urlPath: '/shutdown', timeoutMs: 1500 }); } catch {}
    const exited = await new Promise(res => {
      if (proc.exitCode != null) return res(true);
      const t = setTimeout(() => res(false), 2500);
      proc.once('exit', () => { clearTimeout(t); res(true); });
    });
    if (!exited) await killTree(proc.pid);
    this.proc = null;
    finish();
  }

  // While recording, poke the GPU every ~1.5 s so it does not drop to a low clock state
  // before the question ends. Stops as soon as recording stops (before the real request).
  setRecording(active) {
    clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
    if (!active || this.cfg().keepAlive === 'off') return;
    const poke = () => {
      if (this.state.status !== 'ready' || this.keepAliveBusy) return;
      this.keepAliveBusy = true;
      this.keepAliveOnce().finally(() => { this.keepAliveBusy = false; });
    };
    poke();
    this.keepAliveTimer = setInterval(poke, 1500);
  }

  async keepAliveOnce() {
    try {
      const r = await request({ port: this.port, token: this.token, method: 'POST', urlPath: '/v1/keepalive', timeoutMs: 3000 });
      return r.json || { ran: false };
    } catch { return { ran: false }; }
  }

  // audio: Buffer (WAV 16 kHz mono PCM16 preferred; WebM/Opus also accepted).
  async transcribe(audio, { mime = 'audio/wav', vocabulary = [], useHotwords = true, language = 'pt' } = {}) {
    if (this.state.status !== 'ready') {
      if (this.state.status === 'stopped' || this.state.status === 'error') this.start();
      return { ok: false, error: `Whisper local ainda não está pronto (${this.state.status})` };
    }
    const c = this.cfg();
    const terms = (vocabulary || []).map(t => t.trim()).filter(Boolean);
    const { body, contentType } = multipart({
      model: c.model, language,
      prompt: buildPrompt(terms),
      hotwords: useHotwords ? terms.join(' ') : '',
      beam_size: c.beamSize,
    }, { name: mime.includes('wav') ? 'audio.wav' : 'audio.webm', type: mime, data: audio });
    try {
      const r = await request({ port: this.port, token: this.token, method: 'POST', urlPath: '/v1/audio/transcriptions',
        body, headers: { 'Content-Type': contentType }, timeoutMs: 60_000 });
      if (r.status !== 200 || !r.json) return { ok: false, error: r.json?.error?.message || `Whisper local HTTP ${r.status}` };
      return { ok: true, text: (r.json.text || '').trim(), local: r.json };
    } catch (e) {
      return { ok: false, error: `Whisper local: ${e.message}` };
    }
  }
}

function killTree(pid) {
  return new Promise(res => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => res());
    } else {
      try { process.kill(pid, 'SIGKILL'); } catch {}
      res();
    }
  });
}

module.exports = { WhisperService, DEFAULTS, buildPrompt, multipart };
