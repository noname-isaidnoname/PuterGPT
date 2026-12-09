import { state, els } from './state.js';
import { resizeInput, handleInputKey, sendMessage } from './chat.js';
import { loadModels, filterModels, updateCostDisplay, recordRecentModel, toggleFavoriteModel } from './models.js';
import { loadSavedChats } from './storage.js';
import { initializeTokenManagement } from './token-ui.js';
import { migrateFromLocalStorage, db } from './indexeddb-storage.js';
import { setState, subscribe, themeDefinitions } from './store.js';
import { deepDiff } from './utils.js';
import { renderThemeCards, syncThemeCards } from './theme-ui.js';
import './search-ui.js'; // Initializes search UI globally
import './theme-generator.js'; // Initialize theme generator
import './theme-editor.js'; // Initialize theme editor (custom theme editing + presets)
import './code-runner.js'; // Initializes code runner modal (HTML/JS preview) globally
import './backup.js';
import { initializeGenerationParams } from './generation-params.js';
import { initializeVoiceInput } from './voice-input.js';
import './variants.js';
import './compare.js';
import { registerPWA } from './pwa.js';
import { initializeShortcuts } from './shortcuts.js';
import { initializeDataStats } from './data-stats.js';
import { initializeContextBudget } from './context-budget.js';
import { initializeChatSystemPrompt } from './chat-system-prompt.js';
import { initializeDrafts } from './drafts.js';
import { initializeSnippets } from './snippets.js';
import { initializeThemeShare } from './theme-share.js';
import { installDialogGuard } from './modal-helper.js';
import { loadCustomThemes } from './theme-generator.js';
import { emit } from './event-bus.js';

// Main Application Initialization
installDialogGuard();

// A failed non-critical boot step (snippets, token UI, chat list, models…)
// must never leave the app dead: log it, continue with the rest, and always
// reach initializeWelcomeMode() — that class is the "app booted" marker the
// whole UI depends on.
async function safeStep(name, fn) {
    try {
        return await fn();
    } catch (error) {
        console.error(`Startup step "${name}" failed:`, error);
        return undefined;
    }
}

let welcomeModeInitialized = false;
function ensureWelcomeMode() {
    if (welcomeModeInitialized) return;
    welcomeModeInitialized = true;
    initializeWelcomeMode();
}

window.addEventListener('load', async () => {
    try {
        await bootstrap();
    } catch (error) {
        console.error('PuterGPT failed to start:', error);
        emit('toast:show', 'PuterGPT hit a problem while starting. Some features may not work — try reloading.', 'error');
        ensureWelcomeMode();
    }
});

async function bootstrap() {
    try {
        initializeGenerationParams();
        initializeVoiceInput();
        initializeShortcuts();
        initializeDataStats();
        initializeContextBudget();
        initializeChatSystemPrompt();
        initializeDrafts();
        await safeStep('snippets', () => initializeSnippets());
        initializeThemeShare();
        // Perform migration if needed
        await safeStep('legacy storage migration', () => migrateFromLocalStorage());
        await safeStep('theme bootstrap', () => bootstrapThemes());
        await safeStep('settings load', () => import('./state.js').then(m => m.loadSettingsFromDB()));

        const variantToggle = document.getElementById('enable-variants');
        if (variantToggle) {
            const savedVariants = await safeStep('variants setting load', () => db.settings.get('enable_variants'));
            variantToggle.checked = savedVariants?.value === true;
            setState({ variantsEnabled: variantToggle.checked });
            variantToggle.addEventListener('change', async () => {
                try {
                    await db.settings.put({ key: 'enable_variants', value: variantToggle.checked });
                    setState({ variantsEnabled: variantToggle.checked });
                    emit('messages:rerender');
                } catch (error) {
                    variantToggle.checked = !variantToggle.checked;
                    emit('toast:show', 'Could not save response variants setting', 'error');
                }
            });
            subscribe((next, previous) => {
                if (next.isGenerating !== previous.isGenerating) variantToggle.disabled = next.isGenerating;
            });
        }

        const autoName = document.getElementById('auto-name-chats');
        if (autoName) {
            const savedAutoName = await safeStep('auto-name setting load', () => db.settings.get('auto_name_chats'));
            autoName.checked = savedAutoName?.value !== false;
            autoName.addEventListener('change', async () => {
                try {
                    await db.settings.put({ key: 'auto_name_chats', value: autoName.checked });
                } catch (error) {
                    autoName.checked = !autoName.checked;
                    emit('toast:show', 'Could not save auto-name setting', 'error');
                }
            });
        }

        await safeStep('token management', () => initializeTokenManagement());
        renderThemeCards();

        wireReactiveSubscriptions();
        restoreConfigUI();

        // Load Chats and Models
        await safeStep('saved chats', () => loadSavedChats());
        await safeStep('models', () => loadModels());

        safeStep('image handling', () => initializeImageHandling());
        initializeImportHandling();
        initializeEventListeners();
    } finally {
        // Even if a step above threw unexpectedly, the app shell must come
        // up (welcome mode) so the user is not left on a dead page.
        ensureWelcomeMode();
        try { registerPWA(); } catch (error) { console.error('PWA registration failed:', error); }
    }

    // Check for shared chat URL
    import('./export.js').then(m => m.loadSharedChat()).catch(error => {
        console.error('Failed to check shared chat URL:', error);
    });
}

async function bootstrapThemes() {
    // Custom themes must load BEFORE settings are applied, so the theme picker
    // and theme CSS variables are correct on first paint.
    console.log('Loading custom themes...');
    await loadCustomThemes();
    console.log('Custom themes loaded, themeDefinitions now:', Object.keys(themeDefinitions));
}

function wireReactiveSubscriptions() {
    subscribe(syncConfigToUI);
}

function syncConfigToUI(newState, prevState) {
    if (newState.messages !== prevState.messages && newState.config.autoScroll) {
        setTimeout(() => {
            els.chatContainer.scrollTop = els.chatContainer.scrollHeight;
        }, 100);
    }

    syncField(newState, prevState, 'modelId',       v => els.modelSelect.value = v);
    syncField(newState, prevState, 'systemPrompt',  v => els.systemPrompt.value = v);
    syncField(newState, prevState, 'autoScroll',    v => { els.autoScroll.checked = v; });

    if (newState.config?.enableWebSearch !== prevState.config?.enableWebSearch) {
        if (els.enableWebSearch) els.enableWebSearch.checked = newState.config.enableWebSearch;
    }

    if (newState.config?.theme !== prevState.config?.theme) {
        syncThemeCards();
        import('./state.js').then(m => m.applyTheme(newState.config.theme));
    }

    updateSendButtonIcon(newState);

    const changes = deepDiff(newState, prevState);
    if (Object.keys(changes).length > 0) {
        console.log('State changes:', changes);
    }
}

function syncField(newState, prevState, key, apply) {
    if (newState.config?.[key] !== prevState.config?.[key]) {
        apply(newState.config[key]);
    }
}

function updateSendButtonIcon(currentState) {
    const sendBtnIcon = els.sendBtn.querySelector('.material-icons-outlined');
    if (sendBtnIcon) {
        sendBtnIcon.textContent = currentState.isGenerating ? 'stop' : 'arrow_upward';
    }
    els.sendBtn.title = currentState.isGenerating ? 'Stop generating' : 'Send message';
}

function restoreConfigUI() {
    els.systemPrompt.value = state.config.systemPrompt;
    els.autoScroll.checked = state.config.autoScroll;
    if (els.enableWebSearch) els.enableWebSearch.checked = state.config.enableWebSearch;
    syncThemeCards();
}

function initializeEventListeners() {
    els.input.addEventListener('keydown', handleInputKey);
    els.input.addEventListener('input', resizeInput);
    els.modelSearch.addEventListener('input', filterModels);
    els.freeOnlyFilter.addEventListener('change', filterModels);
    for (const id of ['vision-only-filter', 'search-only-filter', 'reasoning-only-filter']) {
        document.getElementById(id)?.addEventListener('change', filterModels);
    }
    document.getElementById('favorite-model-btn')?.addEventListener('click', async () => {
        const picked = els.modelSelect?.value;
        if (!picked) return;
        await toggleFavoriteModel(picked);
        filterModels();
        if (els.modelSelect) els.modelSelect.value = picked;
    });

    els.modelSelect.addEventListener('change', async (e) => {
        const previousModelId = state.config.modelId;
        setState((state) => ({
            config: { ...state.config, modelId: e.target.value }
        }));
        try {
            await db.settings.put({ key: 'model', value: e.target.value });
        } catch (error) {
            console.error('Failed to save model selection:', error);
            setState((state) => ({
                config: { ...state.config, modelId: previousModelId }
            }));
            if (els.modelSelect) els.modelSelect.value = previousModelId;
            emit('toast:show', 'Could not save model selection', 'error');
            return;
        }
        await recordRecentModel(e.target.value);
        filterModels();
    });

    els.systemPrompt.addEventListener('change', async (e) => {
        const previousPrompt = state.config.systemPrompt;
        setState((state) => ({
            config: { ...state.config, systemPrompt: e.target.value }
        }));
        try {
            await db.settings.put({ key: 'system_prompt', value: e.target.value });
        } catch (error) {
            console.error('Failed to save system prompt:', error);
            setState((state) => ({
                config: { ...state.config, systemPrompt: previousPrompt }
            }));
            if (els.systemPrompt) els.systemPrompt.value = previousPrompt;
            emit('toast:show', 'Could not save system prompt', 'error');
        }
    });

    if (els.enableWebSearch) {
        els.enableWebSearch.addEventListener('change', persistEnableWebSearch);
    }

    if (els.themeModelSearch) {
        els.themeModelSearch.addEventListener('input', callFilterThemeModels);
    }
    if (els.themeFreeOnly) {
        els.themeFreeOnly.addEventListener('change', callFilterThemeModels);
    }
}

async function persistEnableWebSearch(e) {
    const previous = state.config.enableWebSearch;
    setState((state) => ({
        config: { ...state.config, enableWebSearch: e.target.checked }
    }));
    try {
        await db.settings.put({ key: 'enable_web_search', value: e.target.checked });
    } catch (error) {
        console.error('Failed to save web search setting:', error);
        setState((state) => ({
            config: { ...state.config, enableWebSearch: previous }
        }));
        if (els.enableWebSearch) els.enableWebSearch.checked = previous;
        emit('toast:show', 'Could not save web search setting', 'error');
    }
}

function callFilterThemeModels() {
    window.filterThemeModels?.();
}

// Make sendMessage available globally for the HTML onclick
window.sendMessage = sendMessage;

// Handle send button click - determines whether to send message or abort generation
window.handleSendButtonClick = () => {
    if (state.isGenerating) {
        abortAssistantResponse();
    } else {
        sendMessage();
    }
};

// Toggles the centered welcome view while the conversation is empty
function initializeWelcomeMode() {
    const main = document.getElementById('main');
    const sync = () => {
        main.classList.toggle('welcome-mode', els.chatContainer.children.length === 0);
    };
    new MutationObserver(sync).observe(els.chatContainer, { childList: true });
    sync();
}

// Import and make abortAssistantResponse available globally
import('./chat-api.js').then(m => {
    window.abortAssistantResponse = m.abortAssistantResponse;
});

// Image Handling Initialization
async function initializeImageHandling() {
    const { imageUtils } = await import('./image-utils.js');
    
    // File input change handler
    const imageInput = document.getElementById('image-input');
    imageInput.addEventListener('change', async (e) => {
        const files = Array.from(e.target.files);
        await imageUtils.handleFileInput(files);
        // Reset input so same file can be selected again
        e.target.value = '';
    });
    
    // Paste handler for textarea
    els.input.addEventListener('paste', imageUtils.handlePaste.bind(imageUtils));
    
    // Drag and drop handlers for the main chat area
    const mainArea = document.getElementById('main');
    mainArea.addEventListener('dragover', imageUtils.handleDragOver);
    mainArea.addEventListener('dragleave', imageUtils.handleDragLeave);
    mainArea.addEventListener('drop', imageUtils.handleDrop.bind(imageUtils));
}

// Import Handling Initialization
function initializeImportHandling() {
    const importInput = document.getElementById('import-input');
    importInput.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;

        try {
            const text = await file.text();
            const jsonData = JSON.parse(text);
            import('./export.js').then(m => m.importChatFromJson(jsonData));
        } catch (error) {
            console.error('Failed to read import file:', error);
            emit('toast:show', 'Failed to import chat: Invalid JSON file', 'error');
        } finally {
            // Reset input so same file can be selected again
            e.target.value = '';
        }
    });
}
