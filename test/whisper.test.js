'use strict';
// Protocol/lifecycle tests for the local Whisper server with a fake model.
// Needs a Python with fastapi, uvicorn, python-multipart, numpy, faster-whisper:
//   ONAIR_TEST_PYTHON=/path/to/python npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WhisperService, buildPrompt } = require('../lib/whisperService');

const PY = process.env.ONAIR_TEST_PYTHON;
const SCRIPT = path.join(__dirname, '..', 'whisper', 'onair_whisper_server.py');

function wav(seconds) {
  const n = Math.round(16000 * seconds), b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  return b;
}

test('buildPrompt lists the terms and stays short', () => {
  assert.equal(buildPrompt(['SCOBY', ' Komagataeibacter ', '']), 'Defesa de TCC. Termos: SCOBY, Komagataeibacter.');
  assert.equal(buildPrompt([]), '');
  assert.ok(buildPrompt(Array(500).fill('Zygosaccharomyces')).length < 640);
});

test('missing python is reported, not thrown', async () => {
  const s = new WhisperService({ scriptPath: SCRIPT, logDir: fs.mkdtempSync(path.join(os.tmpdir(), 'w-')),
    getConfig: () => ({ pythonPath: '/nonexistent/python.exe' }) });
  const st = await s.start();
  assert.equal(st.status, 'error');
  assert.match(st.error, /Python não encontrado/);
});

test('lifecycle: start → warm-up → ready → transcribe WAV/WebM → stop', { skip: !PY && 'set ONAIR_TEST_PYTHON' }, async () => {
  process.env.ONAIR_WHISPER_FAKE = '1';
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w-'));
  const s = new WhisperService({ scriptPath: SCRIPT, logDir, getConfig: () => ({ pythonPath: PY, device: 'cpu', computeType: 'int8' }) });
  const states = [];
  s.on('state', st => states.push(st.status));
  try {
    const st = await s.start();
    assert.equal(st.status, 'ready', st.error);
    assert.equal(st.warmupMs.length, 2, 'two real warm-up runs');
    assert.ok(fs.existsSync(path.join(logDir, 'whisper.pid')));
    const r = await s.transcribe(wav(1.5), { vocabulary: ['SCOBY'], useHotwords: true });
    assert.equal(r.ok, true, r.error);
    assert.match(r.text, /1\.5s prompt=True hotwords=True vad=True/);
    const r2 = await s.transcribe(wav(1), { vocabulary: ['SCOBY'], useHotwords: false });
    assert.match(r2.text, /hotwords=False/);
    // WebM/Opus is what MediaRecorder sends: decoded by PyAV directly (PyAV 19 regression in decode_audio)
    const r3 = await s.transcribe(fs.readFileSync(path.join(__dirname, 'fixtures', 'tone.webm')), { mime: 'audio/webm' });
    assert.equal(r3.ok, true, r3.error);
    assert.match(r3.text, /1\.[12]s/);
    const ka = await s.keepAliveOnce();
    assert.equal(ka.ran, true, JSON.stringify(ka));
    s.setRecording(true); assert.ok(s.keepAliveTimer); s.setRecording(false); assert.equal(s.keepAliveTimer, null);
    const pid = s.proc.pid;
    await s.stop();
    assert.equal(s.state.status, 'stopped');
    await new Promise(r => setTimeout(r, 300));
    assert.throws(() => process.kill(pid, 0), 'python process is gone');
    assert.ok(!fs.existsSync(path.join(logDir, 'whisper.pid')));
    assert.deepEqual(states.slice(0, 1), ['starting']);
    assert.ok(states.includes('ready'));
  } finally {
    delete process.env.ONAIR_WHISPER_FAKE;
    await s.stop();
  }
});
