import { state, els, cssColorToRgb } from './state.js';
import { themeDefinitions } from './store.js';
import { emit } from './event-bus.js';
import { isFreeModel, modelMatchesFilters, populateSelectWithModels, populateModelSelect, loadModels } from './models.js';
import { reportStorageError } from './indexeddb-storage.js';
import { CATALOG_VAR_NAMES } from './theme-catalog.js';

// Custom themes storage
let customThemes = {};

// In-flight theme generation: at most one request, and closing the modal
// cancels it instead of letting it apply a theme behind the user's back.
let themeGenerationInFlight = false;
let themeGenerationAbort = null;
// A generated theme whose save failed (e.g. storage quota) is kept here so
// the user can retry the save instead of losing the result entirely.
let unsavedGeneratedTheme = null;

const THEME_REQUEST_TIMEOUT_MS = 120000;
const MAX_THEME_JS_LENGTH = 20000;
const MAX_CSS_VALUE_LENGTH = 500;

// Variables a generated theme must set itself. Everything else in the
// catalog is optional: missing entries are filled from the matching
// light/dark built-in (see completeThemeVars), so the model only spends
// its output budget on the palette instead of all ~111 variables.
const CORE_CSS_VARS = [
    '--bg-primary', '--bg-secondary', '--bg-sidebar', '--input-bg',
    '--text-primary', '--text-secondary', '--text-caption', '--border-color',
    '--accent', '--accent-hover', '--user-msg-bg', '--ai-msg-bg',
    '--danger', '--warning', '--success', '--link-color',
    '--code-bg', '--pre-bg', '--input-focus-border', '--hover-overlay',
    '--modal-overlay', '--sidebar-hover', '--btn-hover-bg', '--selection-bg'
];

// Theme generator functions
window.openThemeGenerator = () => {
    els.themeGeneratorModal.classList.add('active');
    loadThemeModels();
    // Deliberately keep any prompt the user already typed: closing the
    // modal by accident should not lose their description.
};

window.closeThemeGenerator = () => {
    els.themeGeneratorModal.classList.remove('active');
    if (themeGenerationAbort) themeGenerationAbort.abort();
};

// Fill the theme picker without losing the user's choice: keep the
// previous selection when it still exists, otherwise fall back to the
// chat model (if listed) rather than whatever sorts first.
function populateThemeModelSelect(models) {
    const select = els.themeModelSelect;
    if (!select) return;
    const previous = select.value;
    populateSelectWithModels(select, models);
    const wanted = [previous, state.config?.modelId]
        .find(id => id && models.some(m => m.id === id));
    if (wanted) select.value = wanted;
}

window.refreshThemeModels = async () => {
    try {
        const { db } = await import('./indexeddb-storage.js');
        const { setState } = await import('./store.js');

        // Force a real refetch, like the main Refresh button
        setState({ models: [] });
        try { await db.settings.delete('cached_models'); } catch { /* cache delete is best-effort */ }
        await loadModels();

        populateThemeModelSelect(state.models);
        populateModelSelect(state.models);
        if (!state.models.length) {
            emit('toast:show', 'Failed to refresh models — no model list available', 'error');
        } else {
            emit('toast:show', 'Models refreshed', 'success');
        }
    } catch (error) {
        console.error('Failed to refresh theme models:', error);
        emit('toast:show', 'Failed to refresh models', 'error');
    }
};

// Load models for theme generation — uses the already-loaded model list,
// only hitting the network when we have nothing (previously this deleted the
// shared model cache every time the generator opened).
async function loadThemeModels() {
    try {
        if (state.models.length === 0) {
            await loadModels();
        }

        populateThemeModelSelect(state.models);

        // Keep the main dropdown in sync in case loadModels() was needed
        populateModelSelect(state.models);
    } catch (error) {
        console.error('Failed to load theme models:', error);
        emit('toast:show', 'Failed to load AI models for theme generation', 'error');
    }
}

// Filter theme models
window.filterThemeModels = () => {
    const searchTerm = els.themeModelSearch.value.toLowerCase();
    const freeOnly = els.themeFreeOnly.checked;
    
    Array.from(els.themeModelSelect.options).forEach(option => {
        const model = state.models.find(m => m.id === option.value);
        // Name suffixes are part of the option label, so search the label too.
        const shouldShow = modelMatchesFilters(model, { query: searchTerm, freeOnly })
            || option.textContent.toLowerCase().includes(searchTerm);
        option.style.display = shouldShow && (!freeOnly || isFreeModel(model)) ? 'block' : 'none';
    });
};

/**
 * Safely parse a JSON string that may contain:
 * - Markdown code fences (```json ... ```)
 * - Unescaped control characters (literal newlines/tabs inside string values)
 * - Extra text before/after the JSON object
 */
function safelyParseThemeJson(text) {
    if (!text) return null;
    
    // Step 1: Strip markdown code fences (```json ... ``` or ``` ... ```)
    let cleaned = text.replace(/```(?:json)?\s*([\s\S]*?)```/g, '$1').trim();
    
    // Step 2: Extract JSON object via balanced braces (handles nested objects)
    // Find the first '{' and match its closing '}'
    const firstBrace = cleaned.indexOf('{');
    if (firstBrace === -1) return null;
    
    let depth = 0;
    let inString = false;
    let escapeNext = false;
    let endIdx = -1;
    
    for (let i = firstBrace; i < cleaned.length; i++) {
        const char = cleaned[i];
        
        if (escapeNext) {
            escapeNext = false;
            continue;
        }
        
        if (inString) {
            if (char === '\\') {
                escapeNext = true;
            } else if (char === '"') {
                inString = false;
            }
            continue;
        }
        
        if (char === '"') {
            inString = true;
            continue;
        }
        
        if (char === '{') {
            depth++;
        } else if (char === '}') {
            depth--;
            if (depth === 0) {
                endIdx = i + 1;
                break;
            }
        }
    }
    
    // No balanced closing brace (truncated stream): salvage whatever
    // complete key/value pairs arrived instead of giving up entirely.
    // parseAndValidateTheme decides whether a fragment is usable.
    if (endIdx === -1) return salvageThemeJson(cleaned);

    let jsonStr = cleaned.substring(firstBrace, endIdx);
    
    // Step 3: Sanitize unescaped control characters within string values
    // First, find all string values and fix literal newlines/tabs inside them
    jsonStr = sanitizeJsonStringValues(jsonStr);
    
    // Step 4: Try to parse
    try {
        return JSON.parse(jsonStr);
    } catch (e) {
        // If still failing, try a more aggressive approach:
        // Replace all literal newlines with \n, tabs with \t, etc.
        jsonStr = jsonStr
            .replace(/\r\n/g, '\\n')
            .replace(/\n/g, '\\n')
            .replace(/\t/g, '\\t');
        
        try {
            return JSON.parse(jsonStr);
        } catch (e2) {
            // Last resort: try to manually construct a minimal valid theme
            // from whatever partial JSON we can salvage
            return salvageThemeJson(jsonStr);
        }
    }
}

/**
 * Sanitizes unescaped control characters (newlines, tabs) within JSON string values.
 * This handles the case where the AI writes multi-line CSS values like gradients
 * with literal line breaks inside them.
 */
function sanitizeJsonStringValues(str) {
    let result = '';
    let inString = false;
    let escapeNext = false;
    
    for (let i = 0; i < str.length; i++) {
        const char = str[i];
        
        if (escapeNext) {
            result += char;
            escapeNext = false;
            continue;
        }
        
        if (inString) {
            if (char === '\\') {
                escapeNext = true;
                result += char;
            } else if (char === '"') {
                inString = false;
                result += char;
            } else if (char === '\n' || char === '\r') {
                // Replace literal newlines inside strings with \n escape sequence
                result += '\\n';
            } else if (char === '\t') {
                result += '\\t';
            } else {
                result += char;
            }
        } else {
            result += char;
            if (char === '"') {
                inString = true;
            }
        }
    }
    
    return result;
}

/**
 * Last resort: try to salvage a usable theme from broken JSON.
 * Extracts any key-value pairs that can be parsed.
 */
function salvageThemeJson(str) {
    try {
        // Try to extract name
        const nameMatch = str.match(/"name"\s*:\s*"([^"]*)"/);
        const descMatch = str.match(/"description"\s*:\s*"([^"]*)"/);
        
        if (!nameMatch) return null;
        
        // Try to extract any CSS variables we can find
        const cssVars = {};
        const varRegex = /"(--[\w-]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
        let match;
        while ((match = varRegex.exec(str)) !== null) {
            cssVars[match[1]] = match[2];
        }
        
        if (Object.keys(cssVars).length === 0) return null;
        
        return {
            name: nameMatch[1],
            description: descMatch ? descMatch[1] : 'Salvaged custom theme',
            cssVars: cssVars
        };
    } catch (e) {
        return null;
    }
}

// The generation prompt is deliberately small: only the core variables the
// model must set, plus the names of every other catalog variable it may
// override. (Previously the prompt embedded every built-in AND custom theme
// plus the full text of eight CSS files — tens of KB that pushed small
// models past their output limit mid-JSON, which is why generation failed
// so often.) Missing catalog variables are filled from a built-in base by
// completeThemeVars(), so a short response still yields a complete theme.

const JS_ENHANCEMENT_DOC = `
JAVASCRIPT EFFECTS (only run while this theme is active):
- Use themeUtils.addClass(selector, className) / removeClass / toggleClass
- Use themeUtils.addAnimation(selector, animation)
- Use themeUtils.setCSSVar(varName, value) to dynamically set CSS variables
- Use themeUtils.createElement(tag, attributes, text) and themeUtils.appendTo(selector, element)
- Keep the code short and simple, and make onRemove reverse EVERY change onApply makes`;

// Generate custom theme
window.generateCustomTheme = async () => {
    if (themeGenerationInFlight) return;
    const prompt = els.themePrompt.value.trim();
    const generateJS = els.generateJavaScript.checked;
    const selectedModel = els.themeModelSelect.value;

    if (!validateGenerationInputs(prompt, selectedModel)) return;

    // Use the button by id — event.target may be the inner icon <span>, not the button.
    const generateBtn = document.getElementById('generate-theme-btn');
    const originalText = generateBtn ? generateBtn.innerHTML : '';
    const abort = new AbortController();
    themeGenerationAbort = abort;
    themeGenerationInFlight = true;
    let generatedTheme = null;

    try {
        if (generateBtn) setGenerateButtonBusy(generateBtn);
        generatedTheme = await requestThemeFromModel({ prompt, selectedModel, generateJS, signal: abort.signal });
        if (abort.signal.aborted) return; // user closed the modal mid-flight
        let themeId;
        try {
            themeId = await persistCustomTheme(generatedTheme);
        } catch (error) {
            // The theme exists but could not be saved (e.g. quota). Keep it
            // so the user can retry from the toast instead of losing it.
            unsavedGeneratedTheme = generatedTheme;
            if (!reportStorageError(error)) {
                console.error('Generated theme could not be saved:', error);
                emit('toast:show', 'Theme generated but could not be saved. Retry when you have space.', 'error', {
                    label: 'Retry save',
                    onClick: () => retrySaveGeneratedTheme()
                });
            } else {
                emit('toast:show', 'Theme generated. Free up storage, then retry saving it.', 'error', {
                    label: 'Retry save',
                    onClick: () => retrySaveGeneratedTheme()
                });
            }
            return;
        }
        unsavedGeneratedTheme = null;
        await applyNewTheme(themeId, generatedTheme.name);
    } catch (error) {
        if (abort.signal.aborted) {
            // Closed by the user (closeThemeGenerator aborts) — stay quiet.
            // A timeout abort is reported by requestThemeFromModel's own
            // error instead (see timedOut flag there).
            if (error?.name !== 'TimeoutError') return;
        }
        if (!reportStorageError(error)) {
            console.error('Theme generation failed:', error);
            emit('toast:show', friendlyThemeError(error), 'error');
        }
    } finally {
        themeGenerationInFlight = false;
        if (themeGenerationAbort === abort) themeGenerationAbort = null;
        if (generateBtn) restoreGenerateButton(generateBtn, originalText);
    }
};

async function retrySaveGeneratedTheme() {
    const theme = unsavedGeneratedTheme;
    if (!theme) return;
    try {
        const themeId = await persistCustomTheme(theme);
        unsavedGeneratedTheme = null;
        await applyNewTheme(themeId, theme.name);
    } catch (error) {
        if (!reportStorageError(error)) {
            console.error('Retry of generated-theme save failed:', error);
            emit('toast:show', 'Theme still could not be saved', 'error');
        }
    }
}

function friendlyThemeError(error) {
    if (error?.name === 'TimeoutError') {
        return 'Theme generation timed out. Try a faster model or a simpler description.';
    }
    if (error?.name === 'TypeError') {
        return 'Could not reach the AI service. Check your connection and try again.';
    }
    return `Failed to generate theme: ${error?.message || error}`;
}

function validateGenerationInputs(prompt, selectedModel) {
    if (!prompt) {
        emit('toast:show', 'Please describe your desired theme', 'error');
        return false;
    }
    if (!selectedModel) {
        emit('toast:show', 'Please select an AI model', 'error');
        return false;
    }
    return true;
}

function setGenerateButtonBusy(btn) {
    btn.innerHTML = '<span class="material-icons-outlined" style="font-size:16px">hourglass_empty</span> Generating...';
    btn.disabled = true;
}

function restoreGenerateButton(btn, originalText) {
    btn.innerHTML = originalText;
    btn.disabled = false;
}

function coreVarExamples(baseKey) {
    const vars = themeDefinitions[baseKey]?.cssVars || {};
    return JSON.stringify(Object.fromEntries(CORE_CSS_VARS.map(v => [v, vars[v] ?? ''])), null, 2);
}

function buildSystemPrompt({ prompt, generateJS }) {
    const otherVars = [...CATALOG_VAR_NAMES].filter(v => !CORE_CSS_VARS.includes(v));
    const jsRequirement = generateJS
        ? `,
  "javascript": {
    "onApply": "short JavaScript string (theme effects on apply)",
    "onRemove": "short JavaScript string (undo EVERYTHING onApply did)"
  }`
        : '';
    const jsSection = generateJS ? JS_ENHANCEMENT_DOC : '';

    return `You are a theme designer for the PuterGPT chat app (left sidebar, main chat area, modals, message bubbles, inputs, buttons, code blocks).

Respond with ONLY a JSON object, no markdown fences, no other text:
{
  "name": "creative theme name",
  "icon": "exactly one emoji or unicode glyph, e.g. 🌊",
  "description": "one short sentence about the mood",
  "cssVars": {
${CORE_CSS_VARS.map(v => `    "${v}": "string"`).join(',\n')}
  }${jsRequirement}
}

Rules:
- Set ALL of those core variables. Values must be valid CSS color/size/font strings with good text contrast.
- You may also include any of these extra variables if your theme needs them: ${otherVars.join(', ')}
- Any standard variable you omit is filled in automatically from a matching light/dark base, so do not waste output on variables you are not changing.
- The "icon" must be exactly one glyph — never words or an HTML entity.
${jsSection}
${generateJS ? '- The JavaScript must be syntactically valid and short; keep onRemove an exact mirror of onApply.' : '- Do NOT include any JavaScript.'}

Reference values for the core variables in the built-in themes (for format/contrast guidance):
Dark base: ${coreVarExamples('dark')}
Light base: ${coreVarExamples('light')}

USER REQUEST: ${prompt}`;
}

// Combine the caller's abort signal with a hard timeout. Resolves to a
// signal that aborts on either; the timeout error is tagged so callers can
// tell "too slow" apart from "user cancelled".
function timeoutSignalFor(signal, ms) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        const error = new Error('Theme generation timed out');
        error.name = 'TimeoutError';
        controller.abort(error);
    }, ms);
    const onAbort = () => controller.abort(signal.reason);
    if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
    }
    return {
        signal: controller.signal,
        cleanup: () => {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
        }
    };
}

async function requestThemeFromModel({ prompt, selectedModel, generateJS, signal }) {
    const systemPrompt = buildSystemPrompt({ prompt, generateJS });
    const { tokenManager } = await import('./token-manager.js');
    const apiToken = await tokenManager.getApiToken();
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');

    const body = JSON.stringify({
        interface: 'puter-chat-completion',
        driver: 'ai-chat',
        method: 'complete',
        args: {
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: `Generate a theme: ${prompt}` }
            ],
            model: selectedModel,
            stream: false
        }
    });

    // One retry for transient transport failures (network error, gateway
    // 502/503/504). Parse/validation failures are never retried blindly:
    // they would most likely produce the same unusable output.
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
        const timed = timeoutSignalFor(signal, THEME_REQUEST_TIMEOUT_MS);
        try {
            const response = await fetch('https://api.puter.com/drivers/call', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiToken || ''}`,
                    'Accept': '*/*'
                },
                body,
                signal: timed.signal
            });
            if (!response.ok) {
                const error = new Error(`AI service returned HTTP ${response.status}`);
                error.status = response.status;
                if ([502, 503, 504].includes(response.status) && attempt === 1) {
                    lastError = error;
                    continue;
                }
                if (response.status === 401 || response.status === 403) {
                    error.message += ' — your token may be missing, expired, or not allowed for this model';
                }
                throw error;
            }
            let data;
            try {
                data = await response.json();
            } catch {
                throw new Error('AI service returned an unreadable response');
            }
            const themeRaw = extractThemeContent(data);
            if (!themeRaw) {
                throw new Error('No theme generated - AI response was empty');
            }
            const finishReason = data.result?.finish_reason || data.result?.native_finish_reason;
            const truncated = finishReason === 'length';
            try {
                return parseAndValidateTheme(themeRaw, { generateJS, truncated });
            } catch (error) {
                if (truncated && !/output capacity/.test(error.message)) {
                    throw new Error('This model ran out of output capacity while generating the theme. Please try a different model with larger output limits, or a simpler description.');
                }
                throw error;
            }
        } catch (error) {
            if (signal?.aborted) throw error; // user cancelled — never retry
            const isTimeout = error?.name === 'TimeoutError' || timed.signal.reason?.name === 'TimeoutError';
            if (isTimeout) {
                const timeoutError = new Error('Theme generation timed out');
                timeoutError.name = 'TimeoutError';
                throw timeoutError;
            }
            const transient = error instanceof TypeError
                || [502, 503, 504].includes(error?.status);
            if (transient && attempt === 1) {
                lastError = error;
                continue;
            }
            throw error;
        } finally {
            timed.cleanup();
        }
    }
    throw lastError || new Error('Failed to generate theme');
}

// Model responses arrive in several shapes: a plain string, an array of
// content parts ({type:'text', text}) from OpenAI-style providers, or a
// nested message object from the driver wrapper. Normalise all of them to
// text (or an object, if the provider already decoded the JSON).
function contentToText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        const parts = content.map(contentToText).filter(Boolean);
        return parts.length ? parts.join('') : null;
    }
    if (content && typeof content === 'object') {
        if (typeof content.text === 'string') return content.text;
        if ('content' in content) return contentToText(content.content);
        return content;
    }
    return null;
}

function extractThemeContent(data) {
    const raw = data?.result?.message?.content
        ?? data?.result?.content
        ?? data?.result?.message?.content?.[0]?.text
        ?? data?.choices?.[0]?.message?.content
        ?? data?.message?.content
        ?? data?.result?.text
        ?? null;
    return contentToText(raw);
}

function sanitizeCssVars(rawVars) {
    const cssVars = {};
    if (!rawVars || typeof rawVars !== 'object' || Array.isArray(rawVars)) return cssVars;
    for (const [key, value] of Object.entries(rawVars)) {
        if (!/^--[A-Za-z0-9_-]+$/.test(key)) continue;
        if (typeof value !== 'string' && typeof value !== 'number') continue;
        const text = String(value).trim().slice(0, MAX_CSS_VALUE_LENGTH);
        if (!text) continue;
        // Values that can never be legitimate theme colors/sizes; dropping
        // them keeps a confused model from smuggling script URLs into CSS.
        if (/expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding/i.test(text)) continue;
        cssVars[key] = text;
    }
    return cssVars;
}

// Fill every catalog variable the model did not set from the built-in base
// that best matches the generated background, so a sparse (but valid)
// response still produces a complete, readable theme instead of a hybrid
// that falls back to the dark :root defaults in index.html.
function completeThemeVars(cssVars) {
    const rgb = cssColorToRgb(cssVars['--bg-primary']);
    const brightness = rgb ? (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255 : 0;
    const base = brightness > 0.6 ? themeDefinitions.light : themeDefinitions.dark;
    const completed = { ...(base?.cssVars || {}) };
    for (const name of Object.keys(cssVars)) {
        if (name !== '__proto__') completed[name] = cssVars[name];
    }
    return completed;
}

function compileThemeJs(code) {
    try {
        new Function(
            'document', 'window', 'console', 'setTimeout', 'setInterval', 'clearInterval', 'clearTimeout',
            'themeUtils', 'Math', 'Date', 'JSON', 'localStorage', 'sessionStorage',
            `"use strict";\n${code}`);
        return true;
    } catch {
        return false;
    }
}

function sanitizeThemeJavascript(raw, generateJS) {
    // JavaScript only runs when the user explicitly asked for it; a model
    // that included effects unprompted does not get to run them.
    if (!generateJS || !raw || typeof raw !== 'object') return undefined;
    const onApply = typeof raw.onApply === 'string' ? raw.onApply.slice(0, MAX_THEME_JS_LENGTH) : '';
    const onRemove = typeof raw.onRemove === 'string' ? raw.onRemove.slice(0, MAX_THEME_JS_LENGTH) : '';
    if (!onApply.trim() && !onRemove.trim()) return undefined;
    // Broken effects would error on every theme switch — drop the JS and
    // keep the (usable) CSS theme rather than failing the whole generation.
    if ((onApply.trim() && !compileThemeJs(onApply)) || (onRemove.trim() && !compileThemeJs(onRemove))) {
        console.warn('Generated theme JavaScript did not compile; saving the theme without effects');
        return undefined;
    }
    return { onApply, onRemove };
}

function singleGlyphIcon(rawIcon) {
    if (typeof rawIcon !== 'string') return undefined;
    const trimmed = rawIcon.trim();
    if (!trimmed) return undefined;
    try {
        const glyphs = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(trimmed)];
        return glyphs.length === 1 ? trimmed : undefined;
    } catch {
        // Intl.Segmenter unavailable (older browser): accept only a short
        // single-code-point string rather than failing the theme.
        return [...trimmed].length === 1 ? trimmed : undefined;
    }
}

function parseAndValidateTheme(themeRaw, { generateJS = true, truncated = false } = {}) {
    const theme = (themeRaw && typeof themeRaw === 'object')
        ? themeRaw
        : safelyParseThemeJson(themeRaw);
    if (!theme || typeof theme !== 'object' || Array.isArray(theme)) {
        throw new Error('Invalid JSON response from AI - could not parse theme');
    }
    const name = typeof theme.name === 'string'
        ? theme.name.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
        : '';
    if (!name) throw new Error('Invalid theme structure - missing name');

    const cssVars = sanitizeCssVars(theme.cssVars);
    if (Object.keys(cssVars).length === 0) {
        throw new Error('Invalid theme structure - no usable CSS variables');
    }
    if (truncated && !cssVars['--bg-primary'] && !cssVars['--text-primary'] && !cssVars['--accent']) {
        // Salvaged fragments without a palette anchor are not a theme.
        throw new Error('This model ran out of output capacity while generating the theme. Please try a different model with larger output limits, or a simpler description.');
    }

    const clean = {
        name,
        cssVars: completeThemeVars(cssVars)
    };
    const icon = singleGlyphIcon(theme.icon);
    if (icon) clean.icon = icon;
    if (typeof theme.description === 'string' && theme.description.trim()) {
        clean.description = theme.description.trim().slice(0, 300);
    }
    const javascript = sanitizeThemeJavascript(theme.javascript, generateJS);
    if (javascript) clean.javascript = javascript;
    return clean;
}

function generateCustomThemeId() {
    return `custom-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;
}

// Parse the localStorage theme map tolerantly: a corrupt/non-object value
// (partial write, older format, hand-edited storage) must not lose the
// theme being saved — fall back to the module's last-known-good map.
function parseStoredCustomThemes(raw) {
    try {
        const parsed = raw === null ? {} : JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a theme map');
        return parsed;
    } catch {
        return { ...customThemes };
    }
}

export async function persistCustomTheme(theme) {
    const themeId = generateCustomThemeId();

    // Re-read localStorage to get the latest state (a theme may have been
    // deleted since page load).
    const previous = localStorage.getItem('customThemes');
    const currentCustomThemes = parseStoredCustomThemes(previous);
    currentCustomThemes[themeId] = theme;
    const { db } = await import('./indexeddb-storage.js');
    let localChanged = false;
    try {
        await db.transaction('rw', db.settings, async () => {
            await db.settings.put({ key: 'customThemes', value: currentCustomThemes });
            localStorage.setItem('customThemes', JSON.stringify(currentCustomThemes));
            localChanged = true;
        });
    } catch (error) {
        if (localChanged) {
            if (previous === null) localStorage.removeItem('customThemes');
            else localStorage.setItem('customThemes', previous);
        }
        throw error;
    }
    customThemes = currentCustomThemes;

    return themeId;
}

// Persist an update to an existing custom theme, mirroring persistCustomTheme's
// dual-store write (localStorage + IndexedDB) with rollback on failure.
export async function updateCustomTheme(themeId, theme) {
    const previous = localStorage.getItem('customThemes');
    const map = parseStoredCustomThemes(previous);
    map[themeId] = theme;
    const { db } = await import('./indexeddb-storage.js');
    let localChanged = false;
    try {
        await db.transaction('rw', db.settings, async () => {
            await db.settings.put({ key: 'customThemes', value: map });
            localStorage.setItem('customThemes', JSON.stringify(map));
            localChanged = true;
        });
    } catch (error) {
        if (localChanged) {
            if (previous === null) localStorage.removeItem('customThemes');
            else localStorage.setItem('customThemes', previous);
        }
        throw error;
    }
    customThemes = map;
}

async function applyNewTheme(themeId, themeName) {
    const { db } = await import('./indexeddb-storage.js');
    themeDefinitions[themeId] = customThemes[themeId];

    // Switch to the new theme (triggers applyTheme + card sync via subscription)
    const { setState } = await import('./store.js');
    setState((s) => ({ config: { ...s.config, theme: themeId } }));
    // The theme itself is already persisted; failing to remember it as the
    // active selection must not turn a successful generation into an error
    // (and tempt a duplicate on retry).
    let selectionSaved = true;
    try {
        await db.settings.put({ key: 'theme', value: themeId });
    } catch (error) {
        selectionSaved = false;
        console.error('Created theme but could not save it as the active theme:', error);
    }

    const { renderThemeCards } = await import('./theme-ui.js');
    renderThemeCards();
    closeThemeGenerator();

    if (selectionSaved) {
        emit('toast:show', `Custom theme "${themeName}" created and applied!`, 'success');
    } else {
        emit('toast:show', `Custom theme "${themeName}" created and applied — but the choice could not be saved for next visit.`, 'warning');
    }
}

// A stored theme with malformed fields (non-string name/cssVars values,
// malformed javascript) must not break applyTheme()/renderThemeCards() for
// every other theme. Sanitise only the in-memory definition copy — the
// stored maps are left untouched, so backup export still sees (and rejects)
// genuinely invalid stored data instead of silently rewriting it.
function sanitizeStoredThemeForDefinitions(id, theme) {
    if (!theme || typeof theme !== 'object' || Array.isArray(theme)) return null;
    const clean = {
        name: typeof theme.name === 'string' && theme.name.trim() ? theme.name : id,
        cssVars: sanitizeCssVars(theme.cssVars)
    };
    const icon = singleGlyphIcon(theme.icon);
    if (icon) clean.icon = icon;
    else if (typeof theme.icon === 'string' && theme.icon) clean.icon = theme.icon.slice(0, 16);
    if (typeof theme.description === 'string' && theme.description) clean.description = theme.description.slice(0, 300);
    if (theme.javascript && typeof theme.javascript === 'object' && !Array.isArray(theme.javascript)) {
        clean.javascript = {
            onApply: typeof theme.javascript.onApply === 'string' ? theme.javascript.onApply : '',
            onRemove: typeof theme.javascript.onRemove === 'string' ? theme.javascript.onRemove : ''
        };
    }
    return clean;
}

// Load custom themes on startup
export async function loadCustomThemes() {
    let localThemes = {};
    let previousLocal = null;
    let localChanged = false;
    try {
        previousLocal = localStorage.getItem('customThemes');
        localThemes = previousLocal === null ? {} : JSON.parse(previousLocal);
        const { collectBackupThemes } = await import('./backup.js');
        const { db } = await import('./indexeddb-storage.js');
        let reconciled;
        let recovery;
        await db.transaction('rw', db.settings, async () => {
            const stored = (await db.settings.get('customThemes'))?.value;
            const result = collectBackupThemes(localThemes, stored === undefined ? {} : stored);
            reconciled = Object.fromEntries(result.themes.map(({ id, value }) => [id, value]));
            recovery = result.recovery;
            await db.settings.put({ key: 'customThemes', value: reconciled });
            localStorage.setItem('customThemes', JSON.stringify(reconciled));
            localChanged = true;
        });
        customThemes = reconciled;
        if (recovery?.indexedDBCopies.length) {
            emit('toast:show', 'Recovered theme copies with separate IDs.', 'info');
        }
    } catch (error) {
        if (localChanged) {
            if (previousLocal === null) localStorage.removeItem('customThemes');
            else localStorage.setItem('customThemes', previousLocal);
        }
        if (!reportStorageError(error)) console.error('Failed to load or sync custom themes:', error);
        // Leave both stores untouched on failure; retain usable local themes.
        customThemes = localThemes && typeof localThemes === 'object' && !Array.isArray(localThemes) ? localThemes : {};
    }
    Object.entries(customThemes).forEach(([id, theme]) => {
        const clean = sanitizeStoredThemeForDefinitions(id, theme);
        if (clean) themeDefinitions[id] = clean;
    });
}
