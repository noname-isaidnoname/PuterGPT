import { state, els } from './state.js';
import { generateUniqueId } from './utils.js';
import { showChatContextMenu } from './ui.js';
import { tokenManager } from './token-manager.js';
import { abortAssistantResponse } from './chat-api.js';
import { setState } from './store.js';
import { emit, on } from './event-bus.js';
import './chat-edit.js'; // Registers global edit functions
import { effectiveSystemPrompt } from './chat-system-prompt.js';
import { clearCurrentDraft } from './drafts.js';

// Chat Logic & Rendering
window.showChatContextMenu = showChatContextMenu;

export function resizeInput() {
    els.input.style.height = 'auto';
    els.input.style.height = Math.min(els.input.scrollHeight, 200) + 'px';
}

export function handleInputKey(e) {
    // Don't send while the user is composing with an IME — Enter there
    // confirms the candidate, it doesn't submit the message.
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
    }
}

export async function sendMessage() {
    const text = els.input.value.trim();
    if (!text && state.attachedImages.length === 0 && !(state.attachedFiles || []).length) return;

    // Check if assistant response is already in progress - if so, abort it
    if (state.isGenerating) {
        abortAssistantResponse();
        return;
    }

    // Check if there are images and model supports vision (early validation)
    const hasImages = state.attachedImages.length > 0;
    const currentModel = state.models.find(m => m.id === state.config.modelId);
    const modelSupportsVision = currentModel && currentModel.supportsVision;

    if (hasImages && !modelSupportsVision) {
        emit('toast:show', `Current model "${currentModel ? currentModel.name : 'Unknown'}" doesn't support vision. Please switch to a model with "(Vision)" in the name.`, 'error');
        return;
    }

    let currentToken;
    try {
        currentToken = await tokenManager.getCurrentToken();
    } catch (error) {
        console.error('Failed to load tokens before sending:', error);
        emit('toast:show', 'Could not load your tokens. Please try again.', 'error');
        return;
    }
    if (!currentToken) {
        openSettings();
        emit('toast:show', "Please add at least one token in Settings!", 'error');
        return;
    }

    clearCurrentDraft();
    els.input.value = '';
    resizeInput();

    // Process message with images first
    await processUserTurn(text);
    
    // Clear attached images after processing
    setState({ attachedImages: [], attachedFiles: [] });
    // Image preview will update automatically via subscription
}

async function processUserTurn(text) {
    const isNewChat = !state.currentChatId && state.messages.length === 0;
    if (!state.currentChatId) {
        setState({ currentChatId: generateUniqueId() });
    }

    // Create message content with images and/or text-file attachments
    let messageContent = text;
    let hasImagesForApi = false;
    const attachedFiles = (state.attachedFiles || []).map(f => ({
        name: String(f.name || 'file').replace(/[<>\r\n]/g, '').slice(0, 200),
        text: String(f.text || ''),
        size: f.size
    }));

    if (state.attachedImages.length > 0 || attachedFiles.length > 0) {
        hasImagesForApi = state.attachedImages.length > 0;
        const contentParts = [];

        if (text.trim()) {
            contentParts.push({ type: 'text', text: text });
        } else if (hasImagesForApi) {
            contentParts.push({
                type: 'text',
                text: 'Please analyze this image and describe what you see.'
            });
        } else {
            contentParts.push({
                type: 'text',
                text: 'Please read the attached file(s) and respond to them.'
            });
        }

        // Text files ride as one delimited text part each. The stored
        // `files` field below is display/export metadata; the part is
        // what the API receives.
        for (const file of attachedFiles) {
            contentParts.push({
                type: 'text',
                text: `<attached_file name="${file.name}">\n${file.text}\n</attached_file>`
            });
        }

        state.attachedImages.forEach(imageData => {
            contentParts.push({
                type: 'image_url',
                image_url: { url: imageData.dataUrl }
            });
        });

        messageContent = contentParts;
    }

    // Store the message with images/files for rendering
    const newMessage = {
        role: 'user',
        content: messageContent,
        images: hasImagesForApi ? state.attachedImages.map(img => img.dataUrl) : null,
        ...(attachedFiles.length ? { files: attachedFiles } : {}),
        // Snapshot the system prompt that will be used for the AI's response
        // to this turn. Consumers of the exported JSON can use this to
        // understand which prompt influenced each assistant response.
        systemPrompt: effectiveSystemPrompt()
    };
    
    setState((state) => ({
        messages: [...state.messages, newMessage]
    }));

    emit('message:append', state.messages.length - 1, newMessage);
    emit('chat:save');

    await import('./chat-api.js').then(m => m.triggerAssistantResponse({ autoTitle: isNewChat }));
}

