import { els } from './state.js';
import { db, reportStorageError } from './indexeddb-storage.js';
import { createModal } from './modal-helper.js';
import { emit } from './event-bus.js';
import { generateUniqueId } from './utils.js';

// Reusable prompt snippets. Plain text only: inserted at the composer
// cursor, never executed or rendered as HTML.

const KEY = 'prompt_snippets';
const MAX_SNIPPETS = 50;
const MAX_TEXT = 10000;
let snippets = [];

function normalizeSnippet(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 60) : '';
    const text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_TEXT) : '';
    if (!label || !text.trim()) return null;
    return { id: typeof raw.id === 'string' && raw.id ? raw.id : generateUniqueId(), label, text };
}

export function getSnippets() {
    return snippets.slice();
}

async function saveSnippets() {
    try {
        await db.settings.put({ key: KEY, value: snippets });
    } catch (error) {
        if (!reportStorageError(error)) emit('toast:show', 'Failed to save snippets', 'error');
    }
}

export function insertSnippetAtCursor(text) {
    const input = els.input;
    if (!input) return;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    input.setRangeText(text, start, end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function renderManagerList() {
    const list = document.getElementById('snippet-manager-list');
    if (!list) return;
    list.textContent = '';
    if (!snippets.length) {
        list.appendChild(el('p', 'snippet-empty', 'No snippets yet. Add one and insert it from the composer’s Snippets button.'));
        return;
    }
    for (const snippet of snippets) {
        const row = el('div', 'snippet-row');
        const label = el('span', 'snippet-label', snippet.label);
        const del = el('button', 'btn snippet-delete', 'Delete');
        del.type = 'button';
        del.onclick = async () => {
            snippets = snippets.filter(s => s.id !== snippet.id);
            await saveSnippets();
            renderManagerList();
        };
        row.append(label, del);
        list.appendChild(row);
    }
}

function openSnippetEditor(existing) {
    const modal = createModal(`
        <div class="modal" role="dialog" aria-modal="true" aria-labelledby="snippet-editor-title">
            <h3 id="snippet-editor-title">${existing ? 'Edit snippet' : 'Add snippet'}</h3>
            <div class="select-group" style="margin-top:12px">
                <label for="snippet-label-input">Label</label>
                <input type="text" id="snippet-label-input" maxlength="60" autocomplete="off">
            </div>
            <div class="select-group" style="margin-top:10px">
                <label for="snippet-text-input">Text</label>
                <textarea id="snippet-text-input" rows="5" maxlength="10000"></textarea>
            </div>
            <div style="display:flex; gap:10px; justify-content:flex-end; margin-top:14px">
                <button class="btn" type="button" id="snippet-cancel-btn">Cancel</button>
                <button class="btn primary" type="button" id="snippet-save-btn">Save snippet</button>
            </div>
        </div>`);
    const labelInput = modal.querySelector('#snippet-label-input');
    const textInput = modal.querySelector('#snippet-text-input');
    if (existing) { labelInput.value = existing.label; textInput.value = existing.text; }
    modal.querySelector('#snippet-cancel-btn').onclick = () => modal.remove();
    modal.querySelector('#snippet-save-btn').onclick = async () => {
        const normalized = normalizeSnippet({
            id: existing?.id, label: labelInput.value, text: textInput.value
        });
        if (!normalized) {
            emit('toast:show', 'A snippet needs both a label and text.', 'warning');
            return;
        }
        if (existing) {
            snippets = snippets.map(s => (s.id === existing.id ? normalized : s));
        } else {
            if (snippets.length >= MAX_SNIPPETS) {
                emit('toast:show', `Snippet list is full (${MAX_SNIPPETS}). Delete one first.`, 'warning');
                return;
            }
            snippets = [...snippets, normalized];
        }
        await saveSnippets();
        renderManagerList();
        modal.remove();
        emit('toast:show', 'Snippet saved', 'success');
    };
    // Delayed initial focus must never steal focus back from inside the
    // modal: under load this timer can fire seconds later, after the user
    // has already tabbed/clicked into the textarea, and yanking focus to
    // the label mid-typing sends their text to the wrong field. Mirror
    // createModal's animate-in guard (only focus when focus is outside).
    setTimeout(() => {
        if (modal.isConnected && !modal.contains(document.activeElement)) labelInput.focus();
    }, 60);
}

function openSnippetPicker() {
    const modal = createModal(`
        <div class="modal" role="dialog" aria-modal="true" aria-labelledby="snippet-picker-title">
            <div class="snippet-picker-head">
                <h3 id="snippet-picker-title">Insert snippet</h3>
                <button class="settings-close" type="button" aria-label="Close snippets"><span class="material-icons-outlined">close</span></button>
            </div>
            <div class="snippet-picker-list"></div>
        </div>`);
    const list = modal.querySelector('.snippet-picker-list');
    modal.querySelector('.settings-close').onclick = () => modal.remove();
    if (!snippets.length) {
        list.appendChild(el('p', 'snippet-empty', 'No snippets yet — add some in Settings → General.'));
    }
    for (const snippet of snippets) {
        const item = el('button', 'snippet-item', snippet.label);
        item.type = 'button';
        item.onclick = () => {
            insertSnippetAtCursor(snippet.text);
            modal.remove();
        };
        list.appendChild(item);
    }
    // Same guarded delayed focus as the editor: don't steal focus from
    // inside the picker if the user already interacted with it.
    setTimeout(() => {
        if (modal.isConnected && !modal.contains(document.activeElement)) {
            modal.querySelector('.settings-close')?.focus();
        }
    }, 60);
}

export async function initializeSnippets() {
    try {
        const row = await db.settings.get(KEY);
        snippets = (Array.isArray(row?.value) ? row.value : [])
            .map(normalizeSnippet).filter(Boolean).slice(0, MAX_SNIPPETS);
    } catch { snippets = []; }
    renderManagerList();
    document.getElementById('add-snippet-btn')?.addEventListener('click', () => openSnippetEditor(null));
    document.getElementById('snippets-btn')?.addEventListener('click', openSnippetPicker);
}
