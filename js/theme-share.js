import { state } from './state.js';
import { themeDefinitions } from './store.js';
import { reportStorageError } from './indexeddb-storage.js';
import { escapeHtml } from './utils.js';
import { validateBackup } from './backup.js';
import { persistCustomTheme } from './theme-generator.js';
import { createConfirmModal, downloadJsonFile } from './modal-helper.js';
import { emit } from './event-bus.js';
import { renderThemeCards } from './theme-ui.js';

// Single-theme export/import. Imported themes are validated like backup
// themes, written to both stores under a fresh id via persistCustomTheme(),
// shown as a card, but NEVER auto-activated — their JavaScript effects only
// run if the user later selects the theme.

function sanitizeThemeValue(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!raw.cssVars || typeof raw.cssVars !== 'object' || Array.isArray(raw.cssVars)) return null;
    const cssVars = {};
    for (const [key, value] of Object.entries(raw.cssVars)) {
        if (typeof key !== 'string' || !key.startsWith('--') || typeof value !== 'string') return null;
        cssVars[key] = value.slice(0, 500);
    }
    const value = {
        name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : 'Imported theme',
        cssVars
    };
    if (typeof raw.icon === 'string' && raw.icon) value.icon = raw.icon.slice(0, 16);
    if (typeof raw.description === 'string' && raw.description) value.description = raw.description.slice(0, 300);
    if (raw.javascript && typeof raw.javascript === 'object') {
        value.javascript = {
            onApply: typeof raw.javascript.onApply === 'string' ? raw.javascript.onApply : '',
            onRemove: typeof raw.javascript.onRemove === 'string' ? raw.javascript.onRemove : ''
        };
    }
    return value;
}

export function parseThemeShare(data) {
    const rawValue = data?.value ?? data;
    const value = sanitizeThemeValue(rawValue);
    if (!value) throw new Error('Invalid theme file');
    const proposedId = typeof data?.id === 'string' && data.id.startsWith('custom-')
        ? data.id : `custom-imported-${Date.now().toString(36)}`;
    // Reuse the backup validator (id shape, cssVars object) as the gate.
    validateBackup({ version: 1, chats: [], themes: [{ id: proposedId, value }], settings: {} });
    return { value, hasJs: !!value.javascript };
}

window.exportCurrentTheme = () => {
    const themeId = state.config?.theme;
    if (!themeId || !themeId.startsWith('custom-') || !themeDefinitions[themeId]) {
        emit('toast:show', 'Select a custom theme first, then export it.', 'warning');
        return;
    }
    const payload = {
        app: 'PuterGPT', kind: 'custom-theme', version: 1,
        id: themeId, value: structuredClone(themeDefinitions[themeId])
    };
    const safeName = (payload.value.name || 'theme').replace(/[^a-z0-9]/gi, '_').toLowerCase();
    downloadJsonFile(JSON.stringify(payload, null, 2), `${safeName}.theme.json`);
    emit('toast:show', 'Theme exported', 'success');
};

export async function importThemeFromJson(data) {
    const { value, hasJs } = parseThemeShare(data);
    return new Promise(resolve => {
        createConfirmModal({
            title: 'Import theme?',
            body: `<p style="color: var(--text-secondary); font-size: 0.9rem; line-height: 1.5; margin: 0;">Import custom theme “${escapeHtml(value.name)}”? It will be added to your themes but not applied.${hasJs ? ' <strong>This theme contains JavaScript effects</strong> that run while it is active — only import it if you trust the source.' : ''}</p>`,
            confirmLabel: 'Import theme',
            cancelLabel: 'Cancel',
            confirmStyle: 'primary',
            onConfirm: async () => {
                try {
                    const themeId = await persistCustomTheme(value);
                    themeDefinitions[themeId] = value;
                    renderThemeCards();
                    emit('toast:show', `Theme "${value.name}" imported (not applied)`, 'success');
                    resolve(themeId);
                } catch (error) {
                    if (!reportStorageError(error)) emit('toast:show', 'Theme import failed', 'error');
                    resolve(null);
                }
            },
            onCancel: () => resolve(null)
        });
    });
}

export function initializeThemeShare() {
    const input = document.getElementById('theme-import-input');
    if (!input) return;
    input.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        try {
            const data = JSON.parse(await file.text());
            await importThemeFromJson(data);
        } catch (error) {
            emit('toast:show', `Theme import failed: ${error.message || error}`, 'error');
        }
    });
}
