import { state } from './state.js';
import { db } from './indexeddb-storage.js';
import { subscribe } from './store.js';
import { estimateTokens } from './models.js';
import { getMessageText } from './utils.js';
import { effectiveSystemPrompt } from './chat-system-prompt.js';

// Context-budget awareness. Model context limits come from the live
// models/details payload (`maxInputTokens`/`context`, parsed in models.js);
// when a model has no known limit we show an estimate only and never trim.

let trimEnabled = false;

export function isContextTrimEnabled() {
    return trimEnabled;
}

export function estimatePayloadTokens(payload) {
    if (!Array.isArray(payload)) return 0;
    return estimateTokens(payload.map(m => getMessageText(m)).join(' '));
}

// Drop oldest non-system messages until the estimate fits the limit.
// The system entry (index 0) and the final message are always kept.
// Returns a new array; the stored conversation is never mutated.
export function trimPayloadToLimit(payload, limit) {
    if (!Array.isArray(payload) || !Number.isFinite(limit) || limit <= 0) {
        return { payload: Array.isArray(payload) ? payload.slice() : [], omitted: 0 };
    }
    const out = payload.slice();
    let omitted = 0;
    while (out.length > 2 && estimatePayloadTokens(out) > limit) {
        out.splice(1, 1);
        omitted++;
    }
    return { payload: out, omitted };
}

function contextBudgetText() {
    const model = state.models.find(m => m.id === state.config.modelId);
    const payload = [
        { role: 'system', content: effectiveSystemPrompt() },
        ...state.messages
    ];
    const estimate = estimatePayloadTokens(payload);
    const limit = model && Number.isFinite(model.contextLimit) && model.contextLimit > 0
        ? model.contextLimit : null;
    const maxOut = model && Number.isFinite(model.maxOutputTokens) && model.maxOutputTokens > 0
        ? model.maxOutputTokens : null;
    const wanted = state.generationParams?.maxTokens;
    let level = 'ok';
    if (limit && estimate > limit) level = 'over';
    else if (limit && estimate > limit * 0.8) level = 'warn';
    let text = `≈${estimate.toLocaleString()} tokens in context`;
    if (limit) text += ` of ≈${limit.toLocaleString()}`;
    else text += ' · this model’s limit is unknown';
    if (level === 'over') text += ' — over the known limit; older messages may be ignored by the model';
    if (maxOut && typeof wanted === 'number' && wanted > maxOut) {
        text += ` · max output for this model is ${maxOut.toLocaleString()}`;
    }
    return { text, level, limit };
}

export function updateContextBudgetDisplay() {
    const el = document.getElementById('context-budget-display');
    const trimRow = document.getElementById('trim-context-row');
    if (!el) return;
    const { text, level, limit } = contextBudgetText();
    el.textContent = text;
    el.classList.toggle('context-budget-warn', level === 'warn');
    el.classList.toggle('context-budget-over', level === 'over');
    // Trimming only makes sense when a limit is actually known.
    if (trimRow) trimRow.style.display = limit ? '' : 'none';
    const toggle = document.getElementById('trim-context');
    if (toggle && toggle.checked !== trimEnabled) toggle.checked = trimEnabled;
}

export function initializeContextBudget() {
    const toggle = document.getElementById('trim-context');
    db.settings.get('trim_context').then(row => {
        trimEnabled = row?.value === true;
        updateContextBudgetDisplay();
    }).catch(() => updateContextBudgetDisplay());
    if (toggle) {
        toggle.addEventListener('change', async () => {
            trimEnabled = toggle.checked;
            try {
                await db.settings.put({ key: 'trim_context', value: trimEnabled });
            } catch { /* display state still reflects the toggle */ }
            updateContextBudgetDisplay();
        });
    }
    subscribe((next, prev) => {
        if (next.messages !== prev.messages || next.models !== prev.models
            || next.config?.modelId !== prev.config?.modelId
            || next.config?.systemPrompt !== prev.config?.systemPrompt
            || next.systemPromptOverride !== prev.systemPromptOverride
            || next.generationParams !== prev.generationParams) {
            updateContextBudgetDisplay();
        }
    });
    updateContextBudgetDisplay();
}
