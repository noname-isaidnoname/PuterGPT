#!/usr/bin/env node
// Manual visual-check screenshots for the round-2 UI surfaces (chat view,
// Continue button on truncated replies, tool-use blocks, attachments,
// sidebar tags, composer chips, every settings panel, snippets, mobile).
// Seeds deterministic chats/settings, mocks the Puter API + model list so
// boots are offline, and writes PNGs for a human/agent to actually look at.
// This is NOT part of verify-all — run it when a UI change needs eyes on it.
//
// Usage:
//   node tools/screenshot-ui.js [--out DIR] [--only substrings,csv]
// Defaults: --out $TMPDIR/putergpt-ui-shots (never writes into the repo;
// point it at screenshots/ yourself if a shot is meant for the docs).
// Playwright-only: Lightpanda has no graphical engine.

const path = require('path');
const fs = require('fs');
const os = require('os');
const { startStaticServer, loadPlaywright, launchBrowser, installCdnCache, argValue } = require('./lib.js');

const OUT = argValue('out') || path.join(os.tmpdir(), 'putergpt-ui-shots');
const ONLY = (argValue('only') || '').split(',').map(s => s.trim()).filter(Boolean);
const should = name => !ONLY.length || ONLY.some(term => name.includes(term));

const CANNED_MODELS = { models: [
  { id: 'puter:openrouter/google/gemini-2.5-flash', name: 'Gemini 2.5 Flash', costs: { input_tokens: 30, output_tokens: 250, web_search: 0 }, modalities: { input: ['text', 'image'] }, context: 128000, max_tokens: 8192, features: ['web-search'], capabilities: ['Reasoning', 'TG'] },
  { id: 'puter:anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', costs: { input_tokens: 300, output_tokens: 1500 }, modalities: { input: ['text', 'image'] }, context: 200000, max_tokens: 8192 },
  { id: 'openrouter:google/gemini-2.0-flash-lite-preview-02-05:free', name: 'Gemini 2.0 Flash Lite', costs: { input_tokens: 0, output_tokens: 0 }, modalities: { input: ['text', 'image'] } }
]};

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const server = await startStaticServer();
  const pw = loadPlaywright();
  if (!pw) { console.error('playwright package not found (see tools/README.md prerequisites)'); process.exit(1); }
  const browser = await launchBrowser(pw);
  const taken = [];
  const shot = async (page, name) => {
    const file = path.join(OUT, name);
    await page.screenshot({ path: file });
    taken.push(file);
    console.log('shot', file);
  };
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    await installCdnCache(ctx);
    const page = await ctx.newPage();
    page.on('pageerror', e => console.log('[pageerror]', String(e).slice(0, 300)));
    await page.route('**/puterai/chat/models/details', r =>
      r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(CANNED_MODELS) }));
    await page.route('**/drivers/call', r =>
      r.fulfill({ status: 200, contentType: 'application/x-ndjson', body: '{"type":"text","text":"ok"}\n' }));
    await page.goto(server.baseUrl + '/', { waitUntil: 'load' });
    await page.waitForFunction(() => document.getElementById('main')?.classList.contains('welcome-mode'), null, { timeout: 15000 });

    await page.evaluate(async () => {
      const { db } = await import('./js/indexeddb-storage.js');
      const { setState } = await import('./js/store.js');
      await db.settings.put({ key: 'auto_name_chats', value: false });
      await db.settings.put({ key: 'favorite_models', value: ['puter:anthropic/claude-sonnet-4.5'] });
      await db.settings.put({ key: 'last_backup_at', value: Date.now() - 3 * 86400000 });
      await db.chats.bulkPut([
        {
          id: 'shot-a', title: 'Design discussion', lastModified: Date.now(), pinned: true,
          tags: ['rust', 'ideas'], generationParams: { temperature: 0.7, maxTokens: null },
          systemPromptOverride: 'You are a terse, expert Rust reviewer.',
          messages: [
            { role: 'user', content: 'Summarize these notes and check the snippet:\n\n```rust\nfn main() { println!("hi"); }\n```\nWhat could go wrong?', systemPrompt: 'You are a terse, expert Rust reviewer.' },
            { role: 'assistant',
              content: 'The notes are sound overall. One risk: the snippet unwraps without checking, so a bad value panics instead of degrading. Prefer returning a `Result` and handling the error at the boundary.',
              reasoning: 'Check the snippet first, then the trade-off between panic and Result at the API boundary.',
              toolUses: [{ name: 'web_search', label: 'rust unwrap panic vs Result best practice 2026' }, { name: 'web_search', label: 'puter ai streaming finish_reason length' }],
              cost: { cost: 0.00042, formatted: '$0.000420', inputCost: 0.0001, outputCost: 0.00032, inputTokens: 3200, outputTokens: 1280 },
              finishReason: 'stop', modelId: 'puter:openrouter/google/gemini-2.5-flash' },
            { role: 'user', content: [{ type: 'text', text: 'And what about this file?' }, { type: 'text', text: '<attached_file name="notes.md">\n# Notes\n- item one\n- item two with a fairly long line of text that keeps going and going\n</attached_file>' }],
              files: [{ name: 'notes.md', text: '# Notes\n- item one\n- item two with a fairly long line of text that keeps going and going', size: 88 }],
              systemPrompt: 'You are a terse, expert Rust reviewer.' },
            { role: 'assistant', content: 'The file reads fine — short, well-structured notes. Nothing to object to.', cost: { cost: 0, formatted: 'Free' }, finishReason: 'stop', modelId: 'puter:openrouter/google/gemini-2.5-flash' }
          ]
        },
        {
          id: 'shot-t', title: 'Long answer', lastModified: Date.now() - 1000,
          messages: [
            { role: 'user', content: 'Write a detailed explanation of how the scheduler works, cover edge cases too.' },
            { role: 'assistant',
              content: 'The scheduler keeps a priority queue of runnable tasks. Each tick it pops the highest-priority task, runs it for one quantum, and requeues it if it still has work left. Edge cases matter here: starvation when a high-priority task never blocks, priority inversion when a low-priority task holds a lock, and thundering herds when many tasks wake at once. A truncated summary follows because the full write-up hit the output limit',
              cost: { cost: 0.00042, formatted: '$0.000420', inputCost: 0.0001, outputCost: 0.00032, inputTokens: 3200, outputTokens: 1280 },
              finishReason: 'length', modelId: 'puter:openrouter/google/gemini-2.5-flash' }
          ]
        },
        { id: 'shot-b', title: 'Archived old chat', lastModified: Date.now() - 9999999, archived: true, messages: [{ role: 'user', content: 'old' }] },
        { id: 'shot-c', title: 'Another conversation about compilers', lastModified: Date.now() - 5000000, tags: ['rust'], messages: [{ role: 'user', content: 'llvm?' }] }
      ]);
      setState(s => ({ config: { ...s.config, modelId: 'puter:openrouter/google/gemini-2.5-flash', systemPrompt: 'You are a helpful assistant.' } }));
      await window.loadChat('shot-a');
      const { emit } = await import('./js/event-bus.js');
      emit('data:stats-refresh');
    });
    await page.waitForTimeout(800);

    if (should('chat')) {
      await page.evaluate(() => document.querySelectorAll('.message.assistant')[0]?.scrollIntoView({ block: 'center' }));
      await page.hover('.message.assistant >> nth=0');
      await page.waitForTimeout(400);
      await shot(page, 'chat.png');
      const el = await page.locator('.message.assistant').first().elementHandle();
      if (el) { await el.screenshot({ path: path.join(OUT, 'chat-assistant-closeup.png') }); taken.push(path.join(OUT, 'chat-assistant-closeup.png')); }
    }

    if (should('composer')) {
      await page.evaluate(async () => {
        const { imageUtils } = await import('./js/image-utils.js');
        await imageUtils.handleFileInput([new File(['# Release notes\n- shipped the thing\n'.repeat(40)], 'release-notes.md', { type: 'text/markdown' })]);
        const input = document.getElementById('user-input');
        input.value = 'Draft reply that should survive a chat switch…';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.waitForTimeout(600);
      await shot(page, 'composer-attach.png');
    }

    if (should('continue')) {
      await page.evaluate(async () => { await window.loadChat('shot-t'); });
      await page.waitForTimeout(700);
      await page.hover('.message.assistant');
      await page.waitForTimeout(450);
      await shot(page, 'continue-last.png');
      const el = await page.locator('.message.assistant').elementHandle();
      if (el) { await el.screenshot({ path: path.join(OUT, 'continue-closeup.png') }); taken.push(path.join(OUT, 'continue-closeup.png')); }
    }

    if (should('snippet')) {
      await page.evaluate(() => { window.openSettings(); window.switchSettingsTab('general'); });
      await page.click('#add-snippet-btn');
      await page.fill('#snippet-label-input', 'Explain simply');
      await page.fill('#snippet-text-input', 'Explain simply, with an everyday analogy.');
      await page.click('#snippet-save-btn');
      await page.waitForTimeout(500);
      await shot(page, 'snippet-manager.png');
      await page.evaluate(() => window.closeSettings());
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        const discard = [...document.querySelectorAll('button')].find(b => /discard/i.test(b.textContent || ''));
        if (discard) discard.click();
      });
      await page.waitForTimeout(400);
      await page.click('#snippets-btn');
      await page.waitForTimeout(500);
      await shot(page, 'snippet-picker.png');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
    }

    for (const [tab, name] of [['general', 'settings-general.png'], ['model', 'settings-model.png'], ['data', 'settings-data.png'], ['appearance', 'settings-appearance.png']]) {
      if (!should(name.replace('.png', ''))) continue;
      await page.evaluate(t => { window.openSettings(); window.switchSettingsTab(t); }, tab);
      await page.waitForTimeout(700);
      await shot(page, name);
      await page.evaluate(() => window.closeSettings());
      await page.waitForTimeout(250);
      await page.evaluate(() => {
        const discard = [...document.querySelectorAll('button')].find(b => /discard/i.test(b.textContent || ''));
        if (discard) discard.click();
      });
      await page.waitForTimeout(250);
    }

    if (should('mobile')) {
      await page.setViewportSize({ width: 420, height: 850 });
      await page.waitForTimeout(600);
      await shot(page, 'mobile-chat.png');
      await page.evaluate(() => document.getElementById('sidebar').classList.add('open'));
      await page.waitForTimeout(500);
      await shot(page, 'mobile-sidebar.png');
      await page.evaluate(() => { window.openSettings(); window.switchSettingsTab('model'); });
      await page.waitForTimeout(700);
      await shot(page, 'mobile-model.png');
    }

    console.log(`\n${taken.length} screenshot(s) in ${OUT}:`);
    for (const f of taken) console.log(' ', f);
  } finally {
    await browser.close().catch(() => {});
    server.server?.close();
  }
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
