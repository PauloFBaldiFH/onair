'use strict';
const test = require('node:test');
const assert = require('node:assert');
const C = require('../lib/config');

const fakeCrypto = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from([...s].reverse().join(''), 'utf8'),
  decryptString: (b) => [...b.toString('utf8')].reverse().join(''),
};

test('normalizeConfig: empty disk → defaults with Sonnet 5.5 and academic prompt', () => {
  const c = C.normalizeConfig(null);
  assert.equal(c.anthropic.chatModel, 'claude-sonnet-5-5');
  assert.equal(c.systemPrompt, C.DEFAULT_SYSTEM_PROMPT);
  assert.equal(c.updates.enabled, false);
});

test('normalizeConfig: v1 config keeps user values and migrates retired model and stock prompt', () => {
  const disk = {
    provider: 'anthropic',
    anthropic: { key: 'sk-ant-1', chatModel: 'claude-3-5-haiku-20241022' },
    systemPrompt: C.LEGACY_SYSTEM_PROMPT,
    presentationContext: 'TCC sobre SCOBY',
    appearance: { fontSize: 30 },
    quickLinks: [{ label: 'x', url: 'https://x.y' }],
  };
  const c = C.normalizeConfig(disk);
  assert.equal(c.provider, 'anthropic');
  assert.equal(c.anthropic.key, 'sk-ant-1');
  assert.equal(c.anthropic.chatModel, 'claude-sonnet-5-5');
  assert.equal(c.anthropic.effort, 'low');
  assert.equal(c.systemPrompt, C.DEFAULT_SYSTEM_PROMPT);
  assert.equal(c.presentationContext, 'TCC sobre SCOBY');
  assert.equal(c.appearance.fontSize, 30);
  assert.equal(c.appearance.opacity, 75);
  assert.deepEqual(c.quickLinks, [{ label: 'x', url: 'https://x.y' }]);
});

test('normalizeConfig: custom prompt and current model are preserved', () => {
  const c = C.normalizeConfig({ systemPrompt: 'Meu prompt', anthropic: { chatModel: 'claude-opus-5-5' } });
  assert.equal(c.systemPrompt, 'Meu prompt');
  assert.equal(c.anthropic.chatModel, 'claude-opus-5-5');
});

test('normalizeConfig: legacy azure.openai structure', () => {
  const c = C.normalizeConfig({ azure: { openai: { endpoint: 'https://e', key: 'k', deployment: 'gpt', whisperDeployment: 'w' } } });
  assert.deepEqual(c.azure, { endpoint: 'https://e', key: 'k', whisperDeployment: 'w', chatDeployment: 'gpt' });
});

test('mergeIncoming: fields the Controller does not send are not erased', () => {
  const current = C.normalizeConfig({ anthropic: { key: 'k', effort: 'medium', historyTurns: '5' } });
  const incoming = { provider: 'anthropic', anthropic: { key: 'k2', chatModel: 'claude-opus-5-5' } };
  const m = C.mergeIncoming(current, incoming);
  assert.equal(m.anthropic.key, 'k2');
  assert.equal(m.anthropic.effort, 'medium');
  assert.equal(m.anthropic.historyTurns, '5');
  assert.equal(m.provider, 'anthropic');
});

test('secrets round-trip through encryption and plaintext stays readable', () => {
  const cfg = C.normalizeConfig({ anthropic: { key: 'sk-ant-secret' }, openai: { key: 'sk-o' } });
  const enc = C.encryptSecrets(cfg, fakeCrypto);
  assert.ok(enc.anthropic.key.startsWith(C.ENC_PREFIX));
  assert.ok(!JSON.stringify(enc).includes('sk-ant-secret'));
  const dec = C.decryptSecrets(enc, fakeCrypto);
  assert.equal(dec.anthropic.key, 'sk-ant-secret');
  assert.equal(dec.openai.key, 'sk-o');
  assert.equal(C.decryptSecrets(cfg, fakeCrypto).anthropic.key, 'sk-ant-secret');
  const noCrypto = { isEncryptionAvailable: () => false };
  assert.throws(() => C.encryptSecrets(cfg, noCrypto), /unavailable/, 'never falls back to plaintext');
  const stripped = C.stripSecrets(cfg);
  assert.equal(stripped.anthropic.key, '');
  assert.equal(stripped.openai.key, '');
  assert.equal(cfg.anthropic.key, 'sk-ant-secret', 'strip does not mutate the in-memory config');
});
