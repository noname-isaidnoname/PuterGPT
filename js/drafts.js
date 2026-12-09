import { state, els } from './state.js';
import { db } from './indexeddb-storage.js';
import { subscribe } from './store.js';
import { emit } from './event-bus.js';

function resizeComposer() {
    if (!els.input) return;
    els.input.style.height = 'auto';
    els.input.style.height = `${Math.min(els.input.scrollHeight, 200)}px`;
}

// Per-chat composer drafts, stored in the settings store under
// `draft:<chatId>` (and `draft:new` for a not-yet-saved conversation).
// Drafts are local working state only: never included in backups, exports
// or share links, and cleared when the message is sent.

const NEW_CHAT_KEY = 'draft:new';
let saveTimer = null;
let loadSeq = 0;
let dirtySinceLoad = false;

function keyFor(chatId) {
    return chatId ? `draft:${chatId}` : NEW_CHAT_KEY;
}

async function persistDraft(chatId, text) {
    const key = keyFor(chatId);
    try {
        if (text) await db.settings.put({ key, value: text });
        else await db.settings.delete(key);
    } catch { /* a failed draft save must never block the composer */ }
}

export function flushDraft() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    persistDraft(state.currentChatId, els.input?.value || '');
}

export function clearCurrentDraft() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    // Covers both the open chat and the unsaved-new-chat slot: sendMessage
    // clears the textarea before a fresh chat id is assigned.
    persistDraft(state.currentChatId, '');
    persistDraft(null, '');
}

async function loadDraftFor(chatId) {
    const seq = ++loadSeq;
    dirtySinceLoad = false;
    let text = '';
    try {
        text = (await db.settings.get(keyFor(chatId)))?.value || '';
    } catch { text = ''; }
    if (seq !== loadSeq || dirtySinceLoad || !els.input) return;
    if (state.currentChatId !== chatId) return;
    if (els.input.value !== text) {
        els.input.value = text;
        resizeComposer();
    }
}

export function initializeDrafts() {
    if (!els.input) return;
    els.input.addEventListener('input', () => {
        dirtySinceLoad = true;
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(flushDraft, 300);
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushDraft();
    });
    window.addEventListener('pagehide', flushDraft);
    subscribe((next, prev) => {
        if (next.currentChatId === prev.currentChatId) return;
        // Save the outgoing chat's draft before loading the incoming one.
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
        persistDraft(prev.currentChatId, els.input.value || '');
        loadDraftFor(next.currentChatId);
    });
    loadDraftFor(state.currentChatId);
    emit('drafts:ready');
}
