import { getState, setState, subscribe } from './store.js';
import { emit } from './event-bus.js';

// Per-chat system prompt override. Null means "use the global prompt from
// Settings → General". Mirrors generation-params.js: normalised on load,
// reset on new/shared chats, persisted on the chat record, saved immediately.
export function normalizeSystemPromptOverride(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, 10000) : null;
}

export function effectiveSystemPrompt(state = getState()) {
    return normalizeSystemPromptOverride(state.systemPromptOverride) ?? state.config?.systemPrompt ?? '';
}

export function initializeChatSystemPrompt() {
    const textarea = document.getElementById('chat-system-prompt');
    const hint = document.getElementById('chat-system-prompt-hint');
    if (!textarea) return;
    const sync = (state) => {
        const override = normalizeSystemPromptOverride(state.systemPromptOverride);
        if (document.activeElement !== textarea) textarea.value = override ?? '';
        const hasChat = !!state.currentChatId;
        textarea.disabled = !hasChat || state.isGenerating;
        if (hint) {
            hint.textContent = !hasChat
                ? 'Open a saved chat to set a prompt just for it. New chats use the global prompt above.'
                : override
                    ? 'This chat uses only this prompt (saved immediately). Clearing it falls back to the global prompt.'
                    : 'Blank = this chat uses the global prompt above. Saved immediately.';
        }
    };
    textarea.addEventListener('change', () => {
        if (textarea.value.length > 10000) {
            emit('toast:show', 'Per-chat system prompt is limited to 10,000 characters.', 'error');
        }
        setState({ systemPromptOverride: normalizeSystemPromptOverride(textarea.value) });
        emit('chat:save');
    });
    subscribe((next, prev) => {
        if (next.systemPromptOverride !== prev.systemPromptOverride
            || next.currentChatId !== prev.currentChatId
            || next.isGenerating !== prev.isGenerating) sync(next);
    });
    sync(getState());
}
