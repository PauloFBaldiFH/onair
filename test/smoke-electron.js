'use strict';
// End-to-end smoke test of the real Electron app against the fake Anthropic API.
// Run: xvfb-run -a node test/smoke-electron.js   (Linux CI)  — no real API calls.
const { _electron: electron } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { startMock } = require('./mock-anthropic');

(async () => {
  const mock = await startMock({ chunks: ['O SCOBY é um biofilme ', 'de celulose bacteriana.\n- Produzido por Komagataeibacter'], delayMs: 30 });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'onair-smoke-'));
  // Seed only the ORIGINAL app's folder: the fork must import it read-only into onAIr-TCC
  const legacyDir = path.join(home, 'onAIr');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'config.json'), JSON.stringify({
    provider: 'anthropic',
    anthropic: { key: 'sk-ant-test', chatModel: 'claude-3-5-haiku-20241022' },
    presentationContext: 'Kombucha e SCOBY. '.repeat(200),
  }));
  const legacyBefore = fs.readFileSync(path.join(legacyDir, 'config.json'), 'utf8');
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..'), '--no-sandbox'],
    env: (() => { const e = { ...process.env, XDG_CONFIG_HOME: home, APPDATA: home, ONAIR_ANTHROPIC_BASE_URL: mock.url,
      ONAIR_USERDATA: path.join(home, 'onAIr-TCC'), ONAIR_LEGACY_USERDATA: legacyDir };
      delete e.ELECTRON_RUN_AS_NODE; return e; })(),
  });
  const results = [];
  const check = (name, fn) => { try { fn(); results.push(`ok   ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e.message}`); } };
  try {
    app.process().stdout.on('data', d => process.stderr.write('[main] ' + d)); app.process().stderr.on('data', d => process.stderr.write('[main-err] ' + d));
    const actualUserData = await app.evaluate(({ app }) => app.getPath('userData'));
    let overlay = null;
    for (let i = 0; i < 40 && !overlay; i++) {
      overlay = app.windows().find(w => w.url().endsWith('index.html')) || null;
      if (!overlay) await new Promise(r => setTimeout(r, 250));
    }
    assert(overlay, 'overlay window not found');
    await overlay.waitForLoadState('domcontentloaded');
    await new Promise(r => setTimeout(r, 1000));

    // Entering Perguntas pre-warms the cache (max_tokens 0, no stream)
    await overlay.evaluate(() => setMode('qa'));
    await overlay.waitForFunction(() => document.getElementById('ai-cache-state').className === 'warm', null, { timeout: 10000 }).catch(async e => { console.error('cache el:', await overlay.evaluate(() => document.getElementById('ai-cache-state').outerHTML), 'requests:', mock.requests.length, 'cfg:', await app.evaluate(({app}) => app.getPath('userData'))); throw e; });
    const warm = mock.requests.find(r => r.body.max_tokens === 0);
    check('prewarm request sent with max_tokens 0 and no stream', () => { assert(warm); assert(!warm.body.stream); });
    check('retired claude-3-5-haiku migrated to claude-sonnet-5-5', () => assert.equal(warm.body.model, 'claude-sonnet-5-5'));
    check('context block cached with 1h TTL', () => assert.deepEqual(warm.body.system[1].cache_control, { type: 'ephemeral', ttl: '1h' }));

    // Switching again within the TTL must not pre-warm twice
    await overlay.evaluate(() => { setMode('script'); setMode('qa'); });
    await new Promise(r => setTimeout(r, 500));
    check('no duplicate pre-warm within TTL', () => assert.equal(mock.requests.filter(r => r.body.max_tokens === 0).length, 1));

    // Ask a question: answer streams into the panel, metrics appear
    const before = mock.requests.length;
    await overlay.evaluate(() => askQuestion('O que é o SCOBY?', { sttMs: 420, tStop: performance.now() - 420 }));
    const answer = await overlay.textContent('#qa-answer');
    const metrics = await overlay.textContent('#qa-metrics');
    if (process.env.SMOKE_SHOTS) await overlay.screenshot({ path: path.join(process.env.SMOKE_SHOTS, 'overlay-perguntas.png') });
    const q = mock.requests[before];
    check('answer streamed into overlay', () => assert.match(answer, /biofilme de celulose bacteriana/));
    check('metrics line shown', () => { assert.match(metrics, /STT 0,42 s/); assert.match(metrics, /1º token/); assert.match(metrics, /cache \d+%/); assert.match(metrics, /US\$ /); });
    check('question request: stream, Sonnet 5.5 between_tools, effort low, fallback beta, no temperature', () => {
      assert.equal(q.body.stream, true);
      assert.deepEqual(q.body.thinking, { type: 'between_tools' });
      assert.deepEqual(q.body.output_config, { effort: 'low' });
      assert.equal(q.body.fallbacks, 'default');
      assert(!('temperature' in q.body));
    });
    check('same cached prefix as pre-warm', () => assert.deepEqual(q.body.system, warm.body.system));

    // Follow-up carries history
    await overlay.evaluate(() => askQuestion('E quais leveduras?'));
    const q2 = mock.requests[mock.requests.length - 1];
    check('follow-up sends previous Q&A as history', () => assert.deepEqual(q2.body.messages.map(m => m.role), ['user', 'assistant', 'user']));

    // Cancel mid-stream via the main-process handler
    const slow = askQuestionSlow(overlay);
    await new Promise(r => setTimeout(r, 40));
    await app.evaluate(({ globalShortcut }) => true); // keep app responsive
    await overlay.evaluate(() => window.tp.cancelAI());
    await slow;
    const state = await overlay.textContent('#qa-state');
    check('cancel shows "Resposta cancelada"', () => assert.match(state, /cancelada/));

    if (process.env.SMOKE_SHOTS) {
      const ctrl = app.windows().find(w => w.url().endsWith('settings.html'));
      if (ctrl) {
        await ctrl.click('[data-tab="ai"]');
        await ctrl.click('#btn-configure-chat');
        await new Promise(r => setTimeout(r, 300));
        await ctrl.screenshot({ path: path.join(process.env.SMOKE_SHOTS, 'controller-claude.png') });
      }
    }

    check('fork uses its own onAIr-TCC data folder', () => assert.equal(path.basename(actualUserData), 'onAIr-TCC'));
    check('original app config left untouched', () => assert.equal(fs.readFileSync(path.join(legacyDir, 'config.json'), 'utf8'), legacyBefore));
    const forkCfg = fs.readFileSync(path.join(actualUserData, 'config.json'), 'utf8');
    const canEncrypt = await app.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable());
    check(`no plaintext API key on disk (encryption available: ${canEncrypt})`, () => assert(!forkCfg.includes('sk-ant-test')));

    // Files written to userData, not app dir
    check('hotkey log written to userData', () => assert(fs.existsSync(path.join(actualUserData, 'hotkey-log.txt'))));
    check('no hotkey log in app dir', () => assert(!fs.existsSync(path.join(__dirname, '..', 'hotkey-log.txt'))));
    const csv = fs.readFileSync(path.join(actualUserData, 'metrics.csv'), 'utf8').trim().split('\n');
    check('metrics.csv has header + prewarm + questions', () => assert(csv.length >= 4, csv.join('\n')));
  } finally {
    await app.close().catch(() => {});
    await mock.close();
  }
  console.log(results.join('\n'));
  process.exit(results.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

async function askQuestionSlow(overlay) {
  return overlay.evaluate(() => askQuestion('Pergunta longa para cancelar'));
}
