// State Management Module - Updated to use Zustand-like store
import { db } from './indexeddb-storage.js';
import { getState, setState, themeDefinitions } from './store.js';
import { emit } from './event-bus.js';

// Backward compatibility - export state proxy that mirrors store state
export const state = new Proxy({}, {
  get(target, prop) {
    const currentState = getState();
    if (prop in currentState) {
      return currentState[prop];
    }
    return target[prop];
  },
  set(target, prop, value) {
    setState({ [prop]: value });
    return true;
  },
  has(target, prop) {
    const currentState = getState();
    return prop in currentState || prop in target;
  },
  ownKeys(target) {
    const currentState = getState();
    return [...Object.keys(currentState), ...Object.keys(target)];
  },
  getOwnPropertyDescriptor(target, prop) {
    const currentState = getState();
    if (prop in currentState) {
      return {
        enumerable: true,
        configurable: true,
        value: currentState[prop]
      };
    }
    return Object.getOwnPropertyDescriptor(target, prop);
  }
});

// Decide whether a theme is dark enough to warrant dark chrome (data-theme,
// syntax highlighting stylesheet, browser theme-color). Custom themes are
// judged by their --bg-primary, since only the built-in themes have a known
// mode. Unknown/unparseable backgrounds are treated as dark (the app's default).
const SENTINEL_COLOR = '#000001';
let canvasContextCache; // undefined = untried, null = unavailable

function getColorCanvasContext() {
    if (canvasContextCache !== undefined) return canvasContextCache;
    try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        canvasContextCache = canvas.getContext('2d') || null;
    } catch {
        canvasContextCache = null;
    }
    return canvasContextCache;
}

export function cssColorToRgb(value) {
    const v = (value || '').trim();
    if (!v) return null;
    const ctx = getColorCanvasContext();
    if (!ctx) return null;
    try {
        ctx.fillStyle = SENTINEL_COLOR;
        ctx.fillStyle = v; // invalid colors are ignored, leaving the sentinel
        const out = String(ctx.fillStyle || '').toLowerCase();
        if (!out) return null;
        if (out === SENTINEL_COLOR && v.toLowerCase() !== SENTINEL_COLOR) return null;
        let m = out.match(/^#([0-9a-f]{6})$/);
        if (m) {
            const hex = m[1];
            return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16) };
        }
        m = out.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*[\d.]+\s*)?\)$/);
        if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
        return null;
    } catch {
        return null;
    }
}

function relativeLuminance({ r, g, b }) {
    const channel = (c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function themeIsDark(themeConfig) {
    const rgb = cssColorToRgb(themeConfig?.cssVars?.['--bg-primary']);
    if (!rgb) return true;
    return relativeLuminance(rgb) < 0.5;
}

// Enhanced Safe JavaScript execution for themes
export function executeThemeJS(code, themeName, hookName) {
    if (typeof code !== 'string') return;
    try {
        // Create a more powerful but safe execution context
        const themeUtils = {
            // Utility functions for theme manipulation
            addClass: (selector, className) => {
                const elements = document.querySelectorAll(selector);
                elements.forEach(el => el.classList.add(className));
            },
            removeClass: (selector, className) => {
                const elements = document.querySelectorAll(selector);
                elements.forEach(el => el.classList.remove(className));
            },
            toggleClass: (selector, className) => {
                const elements = document.querySelectorAll(selector);
                elements.forEach(el => el.classList.toggle(className));
            },
            // Animation utilities
            addAnimation: (selector, animation) => {
                const elements = document.querySelectorAll(selector);
                elements.forEach(el => el.style.animation = animation);
            },
            removeAnimation: (selector) => {
                const elements = document.querySelectorAll(selector);
                elements.forEach(el => el.style.animation = '');
            },
            // Style utilities
            setCSSVar: (varName, value) => {
                document.documentElement.style.setProperty(varName, value);
            },
            getCSSVar: (varName) => {
                return getComputedStyle(document.documentElement).getPropertyValue(varName);
            },
            // Element utilities
            createElement: (tag, attributes, text) => {
                const element = document.createElement(tag);
                if (attributes) {
                    Object.entries(attributes).forEach(([key, value]) => {
                        element.setAttribute(key, value);
                    });
                }
                if (text) element.textContent = text;
                return element;
            },
            appendTo: (selector, element) => {
                const target = document.querySelector(selector);
                if (target) target.appendChild(element);
            },
            removeFrom: (selector) => {
                const elements = document.querySelectorAll(selector);
                elements.forEach(el => el.remove());
            },
            // Event utilities
            addEventListener: (selector, event, handler) => {
                const elements = document.querySelectorAll(selector);
                elements.forEach(el => el.addEventListener(event, handler));
            },
            removeEventListener: (selector, event, handler) => {
                const elements = document.querySelectorAll(selector);
                elements.forEach(el => el.removeEventListener(event, handler));
            },
            // Storage for theme-specific data
            storage: {
                get: (key) => localStorage.getItem(`theme_${themeName}_${key}`),
                set: (key, value) => localStorage.setItem(`theme_${themeName}_${key}`, value),
                remove: (key) => localStorage.removeItem(`theme_${themeName}_${key}`)
            }
        };
        
        // Create a safe execution context with enhanced capabilities
        const safeFunction = new Function(
            'document', 'window', 'console', 'setTimeout', 'setInterval', 'clearInterval', 'clearTimeout',
            'themeUtils', 'Math', 'Date', 'JSON', 'localStorage', 'sessionStorage',
            `
            "use strict";
            ${code}
            `
        );
        
        // Execute with enhanced context
        safeFunction(
            document, window, console, setTimeout, setInterval, clearInterval, clearTimeout,
            themeUtils, Math, Date, JSON, localStorage, sessionStorage
        );
        
        console.log(`✅ Theme "${themeName}" ${hookName} executed successfully`);
    } catch (error) {
        console.error(`❌ Theme "${themeName}" ${hookName} failed:`, error);
        emit('toast:show', `Theme effect failed: ${error.message}`, 'error');
    }
}

// Track which CSS variables the currently applied theme set, so switching
// themes can remove variables the new theme doesn't define (without this,
// a custom theme's extra variables linger on <html> forever).
let appliedThemeVars = [];
let appliedThemeName = null;

function clearAppliedThemeVars(root) {
    for (const name of appliedThemeVars) {
        root.style.removeProperty(name);
    }
    appliedThemeVars = [];
}

// Apply theme to document
export function applyTheme(theme) {
    const root = document.documentElement;

    // Unknown theme (e.g. a saved custom theme that was deleted): fall back
    // to dark rather than leaving half of the old theme's variables applied.
    const themeName = themeDefinitions[theme] ? theme : 'dark';
    if (themeName !== theme) {
        console.warn(`Theme "${theme}" not found; falling back to dark`);
    }
    const themeConfig = themeDefinitions[themeName];

    // Clean up previous theme's JavaScript if it exists
    const previousTheme = appliedThemeName;
    if (previousTheme && themeDefinitions[previousTheme]?.javascript?.onRemove) {
        executeThemeJS(
            themeDefinitions[previousTheme].javascript.onRemove,
            previousTheme,
            'onRemove'
        );
    }

    // Remove variables from the previous theme that the new theme won't overwrite
    clearAppliedThemeVars(root);

    // Remove any existing theme attribute
    const isDark = themeIsDark(themeConfig);
    root.removeAttribute('data-theme');
    root.setAttribute('data-theme', isDark ? 'dark' : 'light');

    // Keep the syntax-highlight stylesheet in sync (custom themes included)
    const hljsLink = document.getElementById('hljs-theme');
    if (hljsLink) {
        const darkHljs = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css';
        const lightHljs = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github.min.css';
        hljsLink.href = isDark ? darkHljs : lightHljs;
    }

    // Keep the browser chrome color in sync (theme's own background when it parses)
    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (themeColorMeta) {
        const bgValue = (themeConfig.cssVars?.['--bg-primary'] || '').trim();
        themeColorMeta.content = bgValue && cssColorToRgb(bgValue)
            ? bgValue
            : (isDark ? '#151518' : '#ffffff');
    }

    // Apply CSS variables. A malformed stored theme (missing/non-object
    // cssVars, non-string values) must not throw here and take down every
    // state subscriber with it — skip anything unusable.
    const cssVars = (themeConfig.cssVars && typeof themeConfig.cssVars === 'object' && !Array.isArray(themeConfig.cssVars))
        ? themeConfig.cssVars : {};
    const appliedVars = [];
    Object.entries(cssVars).forEach(([property, value]) => {
        if (typeof value !== 'string' && typeof value !== 'number') return;
        root.style.setProperty(property, String(value));
        appliedVars.push(property);
    });
    appliedThemeVars = appliedVars;

    // Execute theme's onApply JavaScript if it exists
    if (themeConfig.javascript?.onApply) {
        executeThemeJS(
            themeConfig.javascript.onApply,
            themeName,
            'onApply'
        );
    }

    // Store current theme for cleanup
    appliedThemeName = themeName;
}

applyTheme('dark');

// Async function to load settings from IndexedDB
export async function loadSettingsFromDB() {
    try {
        const [savedPrompt, savedScroll, savedModel, savedRotation, savedWebSearch, savedTheme] = await Promise.all([
            db.settings.get('system_prompt'),
            db.settings.get('auto_scroll'),
            db.settings.get('model'),
            db.settings.get('token_rotation'),
            db.settings.get('enable_web_search'),
            db.settings.get('theme')
        ]);

        const configUpdates = {};
        if (savedPrompt) configUpdates.systemPrompt = savedPrompt.value;
        if (savedScroll !== undefined) configUpdates.autoScroll = savedScroll.value;
        if (savedModel) configUpdates.modelId = savedModel.value;
        if (savedRotation !== undefined) configUpdates.tokenRotation = savedRotation.value;
        if (savedWebSearch !== undefined) configUpdates.enableWebSearch = savedWebSearch.value;
        if (savedTheme) configUpdates.theme = savedTheme.value;

        // Update config through store
        if (Object.keys(configUpdates).length > 0) {
            setState((state) => ({
                config: { ...state.config, ...configUpdates }
            }));
        }
        
        // Always apply theme - use saved theme if exists, otherwise default to 'dark'
        const themeToApply = savedTheme ? savedTheme.value : 'dark';
        applyTheme(themeToApply);

        // Set original settings for comparison using the loaded values
        setState({
            originalSettings: {
                systemPrompt: savedPrompt?.value || '',
                modelId: savedModel?.value || '',
                autoScroll: savedScroll?.value !== undefined ? savedScroll.value : false,
                tokenRotation: savedRotation?.value !== undefined ? savedRotation.value : false,
                enableWebSearch: savedWebSearch?.value !== undefined ? savedWebSearch.value : false,
                theme: savedTheme?.value || 'dark'
            }
        });
    } catch (error) {
        console.error('Failed to load settings from DB:', error);
        
        // Apply default theme even when database loading fails
        applyTheme('dark');
        
        // Show user feedback for critical errors
        if (error.name === 'QuotaExceededError') {
            emit('toast:show', 'Storage quota exceeded. Please clear some data and refresh.', 'error');
        } else if (error.name === 'InvalidStateError') {
            emit('toast:show', 'Database error. Please refresh the page.', 'error');
        } else {
            // For other errors, show a subtle warning
            emit('toast:show', 'Using default settings due to loading error.', 'warning');
        }
        
        // Ensure we have default settings as fallback
        const currentState = getState();
        setState({
            originalSettings: { ...currentState.config }
        });
    }
}

export const els = {
    chatContainer: document.getElementById('chat-container'),
    input: document.getElementById('user-input'),
    sendBtn: document.getElementById('send-btn'),
    modelSelect: document.getElementById('model-select'),
    modelSearch: document.getElementById('model-search'),
    freeOnlyFilter: document.getElementById('free-only-filter'),
    modelCostDisplay: document.getElementById('model-cost-display'),
    systemPrompt: document.getElementById('system-prompt'),
    settingsModal: document.getElementById('settings-modal'),
    settingsConfirmModal: document.getElementById('settings-confirm-modal'),
    toastContainer: document.getElementById('toast-container'),
    sideBar: document.getElementById('sidebar'),
    autoScroll: document.getElementById('auto-scroll'),
    enableWebSearch: document.getElementById('enable-web-search'),
    savedChatsContainer: document.getElementById('saved-chats-container'),
    // Token management elements
    tokenList: document.getElementById('token-list'),
    tokenName: document.getElementById('token-name'),
    tokenValue: document.getElementById('token-value'),
    addTokenBtn: document.getElementById('add-token-btn'),
    tokenRotation: document.getElementById('token-rotation'),
    importTokensBtn: document.getElementById('import-tokens-btn'),
    exportTokensBtn: document.getElementById('export-tokens-btn'),
    tokenGuideBtn: document.getElementById('token-guide-btn'),
    // Theme generator elements
    themeGeneratorModal: document.getElementById('theme-generator-modal'),
    themePrompt: document.getElementById('theme-prompt'),
    generateJavaScript: document.getElementById('generate-javascript'),
    themeModelSelect: document.getElementById('theme-model-select'),
    themeModelSearch: document.getElementById('theme-model-search'),
    themeFreeOnly: document.getElementById('theme-free-only'),
    deleteThemeModal: document.getElementById('delete-theme-modal'),
    // Search elements (will be created dynamically)
    searchModal: null,
    searchInput: null,
    searchResults: null
};

// Function to check if settings have been changed
export function hasSettingsChanged() {
    const currentSystemPrompt = els.systemPrompt.value;
    const currentModelId = els.modelSelect.value;
    const currentAutoScroll = els.autoScroll.checked;
    const currentTokenRotation = els.tokenRotation.checked;
    const currentEnableWebSearch = els.enableWebSearch ? els.enableWebSearch.checked : false;
    const currentTheme = getState().config?.theme || 'dark';
    
    const currentState = getState();
    
    return (
        currentSystemPrompt !== currentState.originalSettings.systemPrompt ||
        currentModelId !== currentState.originalSettings.modelId ||
        currentAutoScroll !== currentState.originalSettings.autoScroll ||
        currentTokenRotation !== currentState.originalSettings.tokenRotation ||
        currentEnableWebSearch !== currentState.originalSettings.enableWebSearch ||
        currentTheme !== currentState.originalSettings.theme
    );
}

// Function to reset settings to original values
export function resetSettingsToOriginal() {
    const currentState = getState();
    els.systemPrompt.value = currentState.originalSettings.systemPrompt;
    els.modelSelect.value = currentState.originalSettings.modelId;
    els.autoScroll.checked = currentState.originalSettings.autoScroll;
    els.tokenRotation.checked = currentState.originalSettings.tokenRotation;
    if (els.enableWebSearch) els.enableWebSearch.checked = currentState.originalSettings.enableWebSearch;
}
