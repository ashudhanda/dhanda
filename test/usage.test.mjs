import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parseUsage, estimateUsage, loadPrices, costOf, buildEvent,
  aggregateUsage, renderUsageHtml,
} from '../lib/usage.js';
import { createStorage } from '../lib/storage.js';

test('parseUsage dono provider shape padhta hai', () => {
  assert.deepEqual(
    parseUsage({ usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } }),
    { inputTokens: 100, outputTokens: 40, totalTokens: 140, estimated: false },
  );
  assert.deepEqual(
    parseUsage({ usage: { input_tokens: 10, output_tokens: 5 } }),
    { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimated: false },
  );
  assert.equal(parseUsage({}), null);
  assert.equal(parseUsage(null), null);
  assert.equal(parseUsage({ usage: {} }), null);
});

test('estimateUsage flag ke saath rough count deta hai', () => {
  const u = estimateUsage(
    [{ role: 'user', content: 'a'.repeat(400) }],
    { role: 'assistant', content: 'b'.repeat(200) },
  );
  assert.equal(u.inputTokens, 100);
  assert.equal(u.outputTokens, 50);
  assert.equal(u.estimated, true);
});

test('cost sirf price pata ho tab judta hai, :free hamesha $0', () => {
  const prices = loadPrices({ DHANDA_MODEL_PRICES: '{"meta/muse-spark-1.3":[2,8],"bad":"x"}' });
  assert.deepEqual(prices['meta/muse-spark-1.3'], [2, 8]); // env default ko override karta hai
  assert.equal(costOf(prices, 'meta', 'muse-spark-1.3', 1_000_000, 500_000), 6);
  assert.equal(costOf(prices, 'openrouter', 'kuch-model:free', 999, 999), 0);
  assert.equal(costOf(prices, 'groq', 'qwen', 999, 999), null);
  // Bina env ke Meta ki default pricing lagti hai, galat JSON par bhi wahi rehti hai.
  assert.deepEqual(loadPrices({})['meta/muse-spark-1.3'], [1.25, 4.25]);
  assert.deepEqual(loadPrices({ DHANDA_MODEL_PRICES: 'galat json' })['meta/muse-ember-1.1'], [0.07, 0.35]);
});

test('aggregate user aur model wise todta hai', () => {
  const prices = { 'meta/m1': [1, 1] };
  const events = [
    buildEvent({ userId: 'admin', provider: 'meta', model: 'm1', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, estimated: false }, prices, latencyMs: 1000, imageCount: 1, ok: true }),
    buildEvent({ userId: 'admin', provider: 'groq', model: 'q', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimated: true }, prices, latencyMs: 500, imageCount: 0, ok: true }),
    buildEvent({ userId: 'user1', provider: 'meta', model: 'm1', usage: null, prices, latencyMs: 200, imageCount: 0, ok: false }),
  ];
  const report = aggregateUsage(events);
  assert.equal(report.totals.requests, 3);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.totals.totalTokens, 170);
  assert.equal(report.users[0].userId, 'admin');
  assert.equal(report.users[0].models.length, 2);
  assert.equal(report.users[0].unpricedRequests, 1);
  const html = renderUsageHtml(report, 'Last 30 days', '30d');
  assert.match(html, /admin/);
  assert.match(html, /usage/);
  assert.match(html, /Leaderboard/);
  assert.match(html, /Model share/);
});

test('file storage usage likhta aur padhta hai', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dhanda-usage-'));
  const storage = createStorage({ DHANDA_USAGE_FILE: path.join(dir, 'usage.jsonl') });
  await storage.init();
  await storage.recordUsage(buildEvent({
    userId: 'admin', provider: 'meta', model: 'm1',
    usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, estimated: false },
    prices: {}, latencyMs: 100, imageCount: 0, ok: true,
  }));
  const rows = await storage.loadUsage(0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].userId, 'admin');
  assert.equal(rows[0].totalTokens, 10);
  assert.deepEqual(await storage.loadUsage(Date.now() + 60000), []);
});

test('turso storage usage likhta aur padhta hai', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dhanda-usage-db-'));
  const storage = createStorage({ TURSO_DATABASE_URL: 'file:' + path.join(dir, 'test.db') });
  await storage.init();
  await storage.recordUsage(buildEvent({
    userId: 'user1', provider: 'openrouter', model: 'x:free',
    usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, estimated: true },
    prices: {}, latencyMs: 250, imageCount: 2, ok: true,
  }));
  const rows = await storage.loadUsage(0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].costUsd, 0);
  assert.equal(rows[0].estimated, true);
  assert.equal(rows[0].imageCount, 2);
});

test('ek hi key par 429 aaye to ruk kar dobara try hota hai, request fail nahi hoti', async () => {
  const { buildProviders, chat } = await import('../lib/providers.js');
  const originalFetch = globalThis.fetch;
  const originalWait = process.env.DHANDA_429_WAIT_MS;
  process.env.DHANDA_429_WAIT_MS = '1';
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls < 3) {
      return {
        ok: false, status: 429,
        headers: { get: () => null },
        json: async () => ({ error: { message: 'rate limited' } }),
      };
    }
    return {
      ok: true, status: 200,
      headers: { get: () => null },
      json: async () => ({
        choices: [{ message: { role: 'assistant', content: 'theek ho gaya' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    };
  };
  try {
    const providers = buildProviders({ META_KEYS: 'ek-hi-key', META_MODELS: 'muse-spark-1.3' });
    const out = await chat(providers, 'muse-spark-1.3',
      [{ role: 'user', content: 'hello' }], [], null,
      { allowedIds: null, isAdmin: true, userId: 'admin' }, 'meta');
    assert.equal(calls, 3);
    assert.equal(out.message.content, 'theek ho gaya');
    assert.equal(out.usage.totalTokens, 15);
    assert.equal(out.retries, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWait === undefined) delete process.env.DHANDA_429_WAIT_MS;
    else process.env.DHANDA_429_WAIT_MS = originalWait;
  }
});

test('extractPrompt aakhri user message uthata hai, screenshot ginata hai', async () => {
  const { extractPrompt, aggregateUsage, buildEvent } = await import('../lib/usage.js');
  assert.equal(extractPrompt([
    { role: 'user', content: 'pehla sawaal' },
    { role: 'assistant', content: 'jawab' },
    { role: 'user', content: 'doosra sawaal' },
  ]), 'doosra sawaal');
  assert.equal(extractPrompt([
    { role: 'user', content: [
      { type: 'text', text: 'ye error dekho' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,xxx' } },
    ] },
  ]), 'ye error dekho [1 screenshot]');
  assert.equal(extractPrompt([]), '');
  const report = aggregateUsage([
    buildEvent({ userId: 'admin', provider: 'meta', model: 'm1', usage: null, prices: {}, latencyMs: 1, imageCount: 0, ok: true, prompt: 'hello dhanda' }),
  ]);
  assert.equal(report.recentPrompts.length, 1);
  assert.equal(report.recentPrompts[0].prompt, 'hello dhanda');
});
