import { state } from './state.js';
import { getMessageText } from './utils.js';
import { on } from './event-bus.js';

// Read-aloud for assistant messages via speechSynthesis (feature-detected).
// Playback is transient UI state only — never stored on the message.

let speakingIndex = null;

export function readAloudSupported() {
    return typeof window !== 'undefined'
        && 'speechSynthesis' in window
        && 'SpeechSynthesisUtterance' in window;
}

export function isSpeakingIndex(index) {
    return speakingIndex === index;
}

function speechText(message) {
    let text = getMessageText(message) || '';
    text = text
        .replace(/```[\s\S]*?```/g, 'Code block omitted. ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/<[^>]+>/g, ' ')
        .replace(/^#+\s*/gm, '')
        .replace(/[*_~]{1,3}/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 4000);
    return text;
}

function refreshButtons() {
    document.querySelectorAll('.action-btn.read-aloud').forEach(btn => {
        const idx = Number(btn.closest('.message')?.dataset.index);
        const active = speakingIndex === idx;
        btn.classList.toggle('speaking', active);
        btn.title = active ? 'Stop reading aloud' : 'Read aloud';
        btn.setAttribute('aria-label', btn.title);
        const icon = btn.querySelector('.material-icons-outlined');
        if (icon) icon.textContent = active ? 'volume_off' : 'volume_up';
    });
}

export function stopReadAloud() {
    if (!readAloudSupported()) return;
    try { window.speechSynthesis.cancel(); } catch { /* already stopped */ }
    speakingIndex = null;
    refreshButtons();
}

window.toggleReadAloud = (index) => {
    if (!readAloudSupported()) return;
    if (speakingIndex === index) { stopReadAloud(); return; }
    const message = state.messages[index];
    if (!message || message.role !== 'assistant') return;
    const text = speechText(message);
    if (!text) return;
    stopReadAloud();
    const utterance = new window.SpeechSynthesisUtterance(text);
    utterance.onend = () => {
        if (speakingIndex === index) { speakingIndex = null; refreshButtons(); }
    };
    utterance.onerror = () => {
        if (speakingIndex === index) { speakingIndex = null; refreshButtons(); }
    };
    speakingIndex = index;
    try {
        window.speechSynthesis.speak(utterance);
    } catch {
        speakingIndex = null;
        return;
    }
    refreshButtons();
};

// Any transcript swap/rerender stops playback so speech never describes a
// conversation that is no longer on screen.
on('messages:rerender', () => stopReadAloud());
on('message:append', () => stopReadAloud());
