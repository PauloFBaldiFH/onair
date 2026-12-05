'use strict';
// End-to-end smoke test of the managed local Whisper inside the real Electron app.
// Run (Linux): ONAIR_TEST_PYTHON=/path/to/venv/bin/python xvfb-run -a node test/smoke-whisper.js
// Uses ONAIR_WHISPER_FAKE=1 unless ONAIR_WHISPER_REAL=1 (then the real model/GPU is used).
const { _electron: electron } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

function wav(seconds = 1.5, rate = 16000) {
  const n = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 220 * i / rate)), 44 + i * 2);
  return b;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

(async () => {
  const python = process.env.ONAIR_TEST_PYTHON;
  if (!python) { console.log('skip: set ONAIR_TEST_PYTHON'); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'onair-whisper-'));
  const dataDir = path.join(home, 'onAIr-TCC');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    configVersion: 2, transcriptionProvider: 'local', provider: 'anthropic',
    whisperLocal: { pythonPath: python, modelsDir: process.env.ONAIR_TEST_MODELS_DIR || (process.env.ONAIR_WHISPER_REAL ? 'C:\\Whisper\\models' : path.join(home, 'models')), model: 'turbo',
      computeType: process.env.ONAIR_WHISPER_REAL ? 'float16' : 'int8', device: process.env.ONAIR_WHISPER_REAL ? 'cuda' : 'cpu',
      beamSize: '1', autoStart: 'app' },
  }));
  // ONAIR_USERDATA: on Windows getPath('appData') ignores %APPDATA%, so point the app at the temp folder explicitly
  const env = { ...process.env, XDG_CONFIG_HOME: home, APPDATA: home, ONAIR_USERDATA: dataDir, ONAIR_LEGACY_USERDATA: path.join(home, 'onAIr') };
  delete env.ELECTRON_RUN_AS_NODE; // an empty value still counts as set on Windows
  if (!process.env.ONAIR_WHISPER_REAL) env.ONAIR_WHISPER_FAKE = '1';
  const app = await electron.launch({ executablePath: require('electron'), args: [path.join(__dirname, '..'), '--no-sandbox'], env });
  const results = [];
  const check = (name, fn) => { try { fn(); results.push(`ok   ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e.message}`); } };
  let pid = null;
  try {
    let overlay = null;
    for (let i = 0; i < 40 && !overlay; i++) {
      overlay = app.windows().find(w => w.url().endsWith('index.html')) || null;
      if (!overlay) await new Promise(r => setTimeout(r, 250));
    }
    assert(overlay, 'overlay window not found');
    await overlay.waitForLoadState('domcontentloaded');
    await overlay.waitForFunction(() => document.getElementById('whisper-state')?.className === 'ready', null, { timeout: 180000 });
    const st = await overlay.evaluate(() => window.tp.getWhisperState());
    pid = st.pid;
    console.log('whisper state:', JSON.stringify({ readyMs: st.readyMs, warmupMs: st.warmupMs, device: st.device, computeType: st.computeType, versions: st.versions }));
    check('Whisper started automatically and reached "pronto"', () => assert.equal(st.status, 'ready'));
    check('warm-up ran twice', () => assert.equal((st.warmupMs || []).length, 2));
    const label = await overlay.textContent('#whisper-state');
    check('indicator text', () => assert.match(label, /Whisper ● pronto/));

    const audio = process.env.ONAIR_TEST_WAV ? fs.readFileSync(process.env.ONAIR_TEST_WAV) : wav();
    const t0 = Date.now();
    const r = await overlay.evaluate((bytes) => window.tp.transcribeAudio(new Uint8Array(bytes).buffer), [...audio]);
    console.log('transcription:', JSON.stringify(r), `(${Date.now() - t0} ms round trip)`);
    check('transcription goes through the local server', () => { assert(r.ok, r.error); assert(r.local); assert.equal(typeof r.text, 'string'); });
    if (!process.env.ONAIR_WHISPER_REAL) check('vocabulary sent as prompt + hotwords', () => assert.match(r.text, /prompt=True hotwords=True/));
  } catch (e) {
    results.push(`FAIL ${e.message}`);
  } finally {
    await app.close();
    await new Promise(r => setTimeout(r, 1500));
    check('python process gone after closing the app', () => assert(pid && !alive(pid), `pid ${pid} still alive`));
    check('pid file removed', () => assert(!fs.existsSync(path.join(dataDir, 'whisper', 'whisper.pid'))));
    console.log(results.join('\n'));
    process.exitCode = results.some(r => r.startsWith('FAIL')) ? 1 : 0;
  }
})();
