import { state, els } from './state.js';
import { db } from './indexeddb-storage.js';
import { setState } from './store.js';
import { emit } from './event-bus.js';

/**
 * Strict "free model" check: the id must end with `:free` AND the cost info
 * must explicitly report 0 for both input and output (undefined/unknown does
 * not count as free).
 */
export function isFreeModel(model) {
    if (!model || typeof model.id !== 'string' || !model.id.endsWith(':free')) return false;
    const cost = model.costInfo;
    return !!cost && cost.inputCost === 0 && cost.outputCost === 0;
}

/**
 * Populate a <select> with <option> entries for the given model list.
 * @param {HTMLSelectElement} selectEl
 * @param {Array<{id: string, name?: string}>} models
 */
export function populateSelectWithModels(selectEl, models) {
    if (!selectEl) return;
    selectEl.innerHTML = '';
    models.forEach(m => {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.name || m.id;
        selectEl.appendChild(opt);
    });
}

// Shared filter predicate for every model picker (settings, theme
// generator; compare only borrows the ordering). Capability flags come from
// parseModelData — unknown/legacy records simply fail a capability filter.
export function modelMatchesFilters(model, { query = '', freeOnly = false, visionOnly = false, searchOnly = false, reasoningOnly = false } = {}) {
    if (!model) return false;
    if (query) {
        const q = query.toLowerCase();
        if (!((model.name || '').toLowerCase().includes(q) || model.id.toLowerCase().includes(q))) return false;
    }
    if (freeOnly && !isFreeModel(model)) return false;
    if (visionOnly && !model.supportsVision) return false;
    if (searchOnly && !model.supportsSearch) return false;
    if (reasoningOnly && model.supportsReasoning !== true) return false;
    return true;
}

// Favourites/recents ordering: favourites first, then recents, then the
// list's natural order. Ids not in the list are ignored.
let favoriteModelIds = [];
let recentModelIds = [];

export function modelOrderRank(id) {
    const fav = favoriteModelIds.indexOf(id);
    if (fav !== -1) return fav;
    const rec = recentModelIds.indexOf(id);
    return rec === -1 ? 1000 : 100 + rec;
}

async function loadModelPreferences() {
    try {
        const [favs, recents] = await Promise.all([
            db.settings.get('favorite_models'),
            db.settings.get('recent_models')
        ]);
        favoriteModelIds = Array.isArray(favs?.value) ? favs.value.filter(v => typeof v === 'string') : [];
        recentModelIds = Array.isArray(recents?.value) ? recents.value.filter(v => typeof v === 'string') : [];
    } catch { /* ordering defaults to natural order */ }
}

export async function recordRecentModel(id) {
    if (!id) return;
    recentModelIds = [id, ...recentModelIds.filter(m => m !== id)].slice(0, 5);
    try { await db.settings.put({ key: 'recent_models', value: recentModelIds }); } catch {}
}

export async function toggleFavoriteModel(id) {
    if (!id) return favoriteModelIds;
    favoriteModelIds = favoriteModelIds.includes(id)
        ? favoriteModelIds.filter(m => m !== id)
        : [...favoriteModelIds, id];
    try { await db.settings.put({ key: 'favorite_models', value: favoriteModelIds }); } catch {}
    return favoriteModelIds;
}

export function isFavoriteModel(id) {
    return favoriteModelIds.includes(id);
}

function syncFavoriteButton() {
    const btn = document.getElementById('favorite-model-btn');
    if (!btn) return;
    const current = els.modelSelect?.value;
    const fav = !!current && isFavoriteModel(current);
    btn.setAttribute('aria-pressed', String(fav));
    btn.title = fav ? 'Remove from favourites' : 'Add current model to favourites';
    const icon = btn.querySelector('.material-icons-outlined');
    if (icon) icon.textContent = fav ? 'star' : 'star_border';
}

// Model Management
export async function loadModels() {
    await loadModelPreferences();
    if(state.models.length > 0) return;

    // Try to load from cache in IndexedDB first. A storage failure here
    // (private mode, blocked IDB, …) must not abort model loading — treat
    // it as a cache miss and let the network/fallback path run.
    let cachedModels = null;
    try {
        cachedModels = await db.settings.get('cached_models');
    } catch (error) {
        console.warn('Could not read cached models:', error);
    }
    if (cachedModels && Array.isArray(cachedModels.value) && cachedModels.value.length > 0) {
        setState({ models: cachedModels.value });
        populateModelSelect(cachedModels.value);
        // We still refresh in background if it's older than 1 hour, or just return for now
        // For simplicity, let's just return cached and allow manual refresh
        return;
    }

    try {
        const models = await fetchPuterModelsWithRetry();
        if (models && models.length > 0) {
            setState({ models });
            try { await db.settings.put({ key: 'cached_models', value: models }); }
            catch (error) { console.warn('Fetched models but could not cache them:', error); }
            populateModelSelect(models);
        } else {
            const fallback = [
               { 
                   id: "openrouter:google/gemini-2.0-flash-lite-preview-02-05:free", 
                   name: "Gemini 2.0 Flash Lite (Free, Vision)", 
                   supportsVision: true,
                   costInfo: { isFree: true, inputCost: 0, outputCost: 0, currency: 'USD' }
               },
               { 
                   id: "openrouter:deepseek/deepseek-r1:free", 
                   name: "DeepSeek R1 (Free, Reasoning)", 
                   supportsVision: false,
                   costInfo: { isFree: true, inputCost: 0, outputCost: 0, currency: 'USD' }
               },
               { 
                   id: "openrouter:meta-llama/llama-3.3-70b-instruct:free", 
                   name: "Llama 3.3 70B (Free)", 
                   supportsVision: false,
                   costInfo: { isFree: true, inputCost: 0, outputCost: 0, currency: 'USD' }
               }
            ];
            // Ensure all fallback models have supportsVision property
            fallback.forEach(model => {
                if (model.supportsVision === undefined) {
                    model.supportsVision = model.name.toLowerCase().includes('gemini') || model.name.toLowerCase().includes('vision');
                }
            });
            setState({ models: fallback });
            populateModelSelect(fallback);
        }
    } catch (e) {
        console.error(e);
    }
}

export function populateModelSelect(models) {
    const currentModel = state.config.modelId;
    let found = false;
    models.forEach(m => {
        if (m.id === currentModel) found = true;
    });
    const ordered = [...models].sort((a, b) => modelOrderRank(a.id) - modelOrderRank(b.id));
    populateSelectWithModels(els.modelSelect, ordered);
    if(!found && currentModel) {
         const opt = document.createElement('option');
         opt.value = currentModel;
         opt.textContent = currentModel + " (Saved)";
         els.modelSelect.prepend(opt);
    }
    els.modelSelect.value = currentModel;

    // Update cost display when model selection changes
    updateCostDisplay();
    syncFavoriteButton();
}

function capabilityFilterFlags(prefixEls) {
    const get = id => document.getElementById(id)?.checked === true;
    return {
        freeOnly: prefixEls.freeOnly,
        visionOnly: get(prefixEls.vision),
        searchOnly: get(prefixEls.search),
        reasoningOnly: get(prefixEls.reasoning)
    };
}

export function filterModels() {
    const query = els.modelSearch.value.toLowerCase();
    const flags = capabilityFilterFlags({
        freeOnly: els.freeOnlyFilter.checked,
        vision: 'vision-only-filter', search: 'search-only-filter', reasoning: 'reasoning-only-filter'
    });
    populateModelSelect(state.models.filter(m => modelMatchesFilters(m, { query, ...flags })));
}

async function fetchPuterModelsWithRetry() {
    const maxRetries = 3;
    const baseDelay = 1000; // 1 second
    
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            const resp = await fetch('https://api.puter.com/puterai/chat/models/details', {
                signal: AbortSignal.timeout(10000) // 10 second timeout
            });
            
            if (resp.ok) {
                const data = await resp.json();
                if (data.models) return parseModelData(data.models);
            } else {
                throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
            }
        } catch (error) {
            console.warn(`Model fetch attempt ${attempt + 1} failed:`, error);
            
            // Don't retry on client errors (4xx) or if this is the last attempt
            if (error.name === 'AbortError' || 
                (error.name === 'TypeError' && error.message.includes('Failed to fetch')) ||
                attempt === maxRetries - 1) {
                break;
            }
            
            // Exponential backoff with jitter
            const delay = baseDelay * Math.pow(2, attempt) + Math.random() * 1000;
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
    
    return null;
}

function extractCostInfo(model) {
    if (!model.costs) {
        return null;
    }

    const costs = model.costs;
    const currency = model.costs_currency || 'usd-cents';
    const isCents = currency === 'usd-cents';
    
    // Extract input cost
    let inputCost = null;
    const inputKey = model.input_cost_key || 'prompt_tokens';
    
    if (costs[inputKey] !== undefined) {
        inputCost = costs[inputKey];
    } else if (costs.prompt !== undefined) {
        inputCost = costs.prompt;
    } else if (costs.input !== undefined) {
        inputCost = costs.input;
    } else if (costs.input_tokens !== undefined) {
        inputCost = costs.input_tokens;
    }

    // Extract output cost
    let outputCost = null;
    const outputKey = model.output_cost_key || 'completion_tokens';
    
    if (costs[outputKey] !== undefined) {
        outputCost = costs[outputKey];
    } else if (costs.completion !== undefined) {
        outputCost = costs.completion;
    } else if (costs.output !== undefined) {
        outputCost = costs.output;
    } else if (costs.output_tokens !== undefined) {
        outputCost = costs.output_tokens;
    }

    // Convert to USD per million tokens
    const convertToUsdPerMillion = (cost) => {
        if (cost === null || cost === undefined) return null;
        
        // Convert from cents to dollars if needed
        const usdCost = isCents ? cost / 100 : cost;
        
        // Normalize to per million tokens
        const tokenBase = costs.tokens || 1000000;
        return (usdCost / tokenBase) * 1000000;
    };

    return {
        inputCost: convertToUsdPerMillion(inputCost),
        outputCost: convertToUsdPerMillion(outputCost),
        currency: 'USD',
        isFree: inputCost === 0 && outputCost === 0
    };
}

function parseModelData(rawModels) {
    return rawModels.map(m => {
        let name = m.name || m.id.split('/').pop();
        if (m.costs && m.costs.input_tokens === 0 && m.costs.output_tokens === 0) name += " (Free)";
        if (m.description && m.description.toLowerCase().includes('reasoning')) name += " (Reasoning)";
        
        // Extract cost information
        const costInfo = extractCostInfo(m);
        
        // Check if model supports vision - use modalities field or fall back to name patterns
        let supportsVision = false;
        if (m.modalities && m.modalities.input && m.modalities.input.includes('image')) {
            supportsVision = true;
            name += " (Vision)";
        } else {
            // Fallback: check model name for vision indicators
            const modelId = m.id || '';
            const modelName = m.name || modelId.split('/').pop();
            if (modelName.toLowerCase().includes('gemini') || 
                modelName.toLowerCase().includes('vision') ||
                modelName.toLowerCase().includes('claude') ||
                modelId.toLowerCase().includes('gpt-4') ||
                modelName.toLowerCase().includes('gpt-4o') ||
                modelName.toLowerCase().includes('pixtral') ||
                modelName.toLowerCase().includes('llava')) {
                supportsVision = true;
                name += " (Vision)";
            }
        }
        
        // Context/output limits from the live payload (verified fields:
        // maxInputTokens/context for input, max_tokens for output; 0 = unset).
        const posNum = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
        const contextLimit = posNum(m.maxInputTokens) ?? posNum(m.context);
        const maxOutputTokens = posNum(m.max_tokens);
        const supportsReasoning = Array.isArray(m.capabilities) && m.capabilities.includes('Reasoning');
        const supportsTools = m.tool_call === true
            || (Array.isArray(m.features) && m.features.includes('function-calling'));

        // Check if model supports web search
        let supportsSearch = false;
        // Primary: explicit feature flag, then costs.web_search in the payload
        if (Array.isArray(m.features) && m.features.includes('web-search')) {
            supportsSearch = true;
            if (!name.includes('(Web Search)')) name += " (Web Search)";
        } else if (m.costs && m.costs.web_search !== undefined) {
            supportsSearch = true;
            name += " (Web Search)";
        } else {
            // Fallback: check model name/ID for known search-capable patterns
            const modelId = m.id || '';
            const modelName = m.name || modelId.split('/').pop();
            const searchPatterns = [
                /grok/i,
                /gemini-2\.\d+-flash/i,
                /gemini-2\.5/i
            ];
            if (searchPatterns.some(pattern => pattern.test(modelId) || pattern.test(modelName))) {
                supportsSearch = true;
                name += " (Web Search)";
            }
        }
        
        return {
            id: m.id,
            name: name,
            supportsVision: supportsVision,
            supportsSearch: supportsSearch,
            supportsReasoning: supportsReasoning,
            supportsTools: supportsTools,
            contextLimit: contextLimit,
            maxOutputTokens: maxOutputTokens,
            costInfo: costInfo
        };
    });
}

// More accurate token counting approximation
export function estimateTokens(text) {
    if (!text) return 0;
    
    // Improved token estimation based on common patterns
    // This is still an approximation but more accurate than simple character division
    let tokens = 0;
    
    // Split by whitespace and punctuation to get word-like units
    const words = text.split(/\s+|[.,;:!?'"(){}[\]<>\/\\]/);
    
    for (const word of words) {
        if (!word.trim()) continue; // Skip empty strings
        
        // Common patterns for token estimation:
        // - Short words (1-3 chars): usually 1 token
        // - Medium words (4-7 chars): usually 1-2 tokens  
        // - Long words (8+ chars): usually 2+ tokens
        // - Numbers and special patterns: vary
        
        if (/^\d+$/.test(word)) {
            // Pure numbers: typically 1-2 tokens
            tokens += Math.ceil(word.length / 3);
        } else if (/^[a-zA-Z]+$/.test(word)) {
            // Pure alphabetic words
            if (word.length <= 3) {
                tokens += 1;
            } else if (word.length <= 7) {
                tokens += Math.ceil(word.length / 4);
            } else {
                tokens += Math.ceil(word.length / 3.5);
            }
        } else {
            // Mixed content (numbers, letters, symbols)
            tokens += Math.ceil(word.length / 3);
        }
    }
    
    // Add tokens for whitespace and punctuation
    const whitespaceMatches = text.match(/\s+/g) || [];
    const punctuationMatches = text.match(/[.,;:!?'"(){}[\]<>\/\\]/g) || [];
    tokens += whitespaceMatches.length + punctuationMatches.length;
    
    return Math.max(tokens, Math.ceil(text.length / 6)); // Minimum fallback
}

export function calculateMessageCost(inputTokens, outputTokens, costInfo) {
    if (!costInfo || costInfo.isFree) {
        return { cost: 0, formatted: 'Free' };
    }
    
    const inputCost = (inputTokens / 1000000) * (costInfo.inputCost || 0);
    const outputCost = (outputTokens / 1000000) * (costInfo.outputCost || 0);
    const totalCost = inputCost + outputCost;
    
    return {
        cost: totalCost,
        formatted: `$${totalCost.toFixed(6)}`,
        inputCost: inputCost,
        outputCost: outputCost,
        inputTokens: inputTokens,
        outputTokens: outputTokens
    };
}

function formatCostDisplay(costInfo) {
    if (!costInfo) {
        return 'Cost information not available, Try refreshing models!';
    }
    
    if (costInfo.isFree) {
        return 'Free';
    }
    
    const formatCost = (cost) => {
        if (cost === null || cost === undefined) return 'N/A';
        return `$${cost.toFixed(4)}`;
    };
    
    const inputCost = formatCost(costInfo.inputCost);
    const outputCost = formatCost(costInfo.outputCost);
    
    return `${inputCost}/1M input, ${outputCost}/1M output`;
}

// Fill (or hide) the cost display — never leave a blank bordered box behind.
export function updateCostDisplay() {
    if (!els.modelCostDisplay) return;

    const currentModel = state.models.find(m => m.id === state.config.modelId);
    if (currentModel) {
        els.modelCostDisplay.textContent = formatCostDisplay(currentModel.costInfo);
        els.modelCostDisplay.style.display = '';
    } else if (state.models.length > 0) {
        // Model list is loaded but the saved model isn't in it
        els.modelCostDisplay.textContent = 'Cost information not available, Try refreshing models!';
        els.modelCostDisplay.style.display = '';
    } else {
        // Models haven't loaded yet — don't flash a confusing empty box
        els.modelCostDisplay.textContent = '';
        els.modelCostDisplay.style.display = 'none';
    }
}

window.refreshModels = async () => {
    const previousModels = state.models;
    const previousSelection = els.modelSelect?.value || state.config.modelId;
    setState({ models: [] });
    try {
        await db.settings.delete('cached_models');
    } catch { /* deleting the cache is best-effort; loadModels refetches anyway */ }
    try {
        await loadModels();
    } catch (error) {
        console.error('Failed to refresh models:', error);
    }
    if (!state.models.length && previousModels.length) {
        // Never leave the picker empty because a refresh failed.
        setState({ models: previousModels });
        populateModelSelect(previousModels);
        if (previousSelection && els.modelSelect) els.modelSelect.value = previousSelection;
        emit('toast:show', 'Could not refresh models — keeping the previous list', 'error');
        return;
    }
    if (previousSelection && els.modelSelect
        && ![...els.modelSelect.options].some(o => o.value === previousSelection)
        && state.models.some(m => m.id === previousSelection)) {
        els.modelSelect.value = previousSelection;
    }
    emit('toast:show', state.models.length ? 'Models refreshed' : 'Could not refresh models', state.models.length ? 'success' : 'error');
};
