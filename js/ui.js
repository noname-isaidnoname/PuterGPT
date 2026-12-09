import { els, state, hasSettingsChanged, resetSettingsToOriginal } from './state.js';
import { db, reportStorageError } from './indexeddb-storage.js';
import { setState, getState, subscribe, themeDefinitions } from './store.js';
import { emit, on } from './event-bus.js';
import { abortAssistantResponse } from './chat-api.js';
import { createConfirmModal, createPromptModal } from './modal-helper.js';
import { normalizeGenerationParams } from './generation-params.js';

// Set up reactive subscription to update image preview when attached images change
subscribe((newState, prevState) => {
    if (newState.attachedImages !== prevState.attachedImages
        || newState.attachedFiles !== prevState.attachedFiles) {
        updateImagePreview();
    }
});

// Wire up toast listener
on('toast:show', (msg, type, action) => showToast(msg, type, action));

// Wire up scroll-to-bottom listener
on('ui:scroll-bottom', () => scrollToBottom());

// Toast Pool - manages up to 3 concurrent toasts
const MAX_TOASTS = 3;
const TOAST_VISIBLE_DURATION = 2500;
const TOAST_GAP = 8;
const TOAST_HIDDEN_BOTTOM = -100;
const toastPool = [];

function updateToastPositions() {
    let currentBottom = 0;
    for (let i = 0; i < toastPool.length; i++) {
        const toastObj = toastPool[i];
        toastObj.element.style.bottom = `${currentBottom}px`;
        currentBottom += toastObj.element.offsetHeight + TOAST_GAP;
    }
}

function removeToast(toastObj) {
    clearTimeout(toastObj.fadeOutTimer);
    clearTimeout(toastObj.hideTimer);
    // Slide out downward and fade
    toastObj.element.style.bottom = `${TOAST_HIDDEN_BOTTOM}px`;
    toastObj.element.classList.remove('show');
    toastObj.element.classList.add('hiding');
    toastObj.hideTimer = setTimeout(() => {
        toastObj.element.remove();
        const idx = toastPool.indexOf(toastObj);
        if (idx !== -1) toastPool.splice(idx, 1);
        updateToastPositions();
    }, 300);
}

function removeToastImmediate(toastObj) {
    clearTimeout(toastObj.fadeOutTimer);
    clearTimeout(toastObj.hideTimer);
    toastObj.element.remove();
    const idx = toastPool.indexOf(toastObj);
    if (idx !== -1) toastPool.splice(idx, 1);
}

export function showToast(msg, type = 'info', action = null) {
    // Normalize type: 'warn' -> 'warning'
    const normalizedType = type === 'warn' ? 'warning' : type;
    
    // If pool is full, remove the oldest toast immediately
    if (toastPool.length >= MAX_TOASTS) {
        const oldest = toastPool.shift();
        removeToastImmediate(oldest);
    }
    
    // Create a new toast element
    const toastEl = document.createElement('div');
    toastEl.className = 'toast';
    toastEl.classList.add(normalizedType);
    toastEl.textContent = msg;
    if (action) {
        toastEl.classList.add('toast-actionable');
        const button = document.createElement('button');
        button.className = 'btn';
        button.textContent = action.label;
        button.addEventListener('click', action.onClick);
        toastEl.appendChild(button);
    }
    // Start off-screen below
    toastEl.style.bottom = `${TOAST_HIDDEN_BOTTOM}px`;
    els.toastContainer.appendChild(toastEl);
    
    const toastObj = { element: toastEl, fadeOutTimer: null, hideTimer: null };
    toastPool.push(toastObj);
    
    // Double rAF: first frame commits the initial bottom:-100px state,
    // second frame updates positions and adds .show to trigger both transitions
    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            updateToastPositions();
            toastEl.classList.add('show');
        });
    });
    
    // Schedule fade-out
    toastObj.fadeOutTimer = setTimeout(() => {
        removeToast(toastObj);
    }, action ? 15000 : TOAST_VISIBLE_DURATION);
}

export function scrollToBottom() {
    const shouldScroll = els.autoScroll ? els.autoScroll.checked : true;
    if(shouldScroll) els.chatContainer.scrollTop = els.chatContainer.scrollHeight;
}

// Global Actions
window.toggleSidebar = () => els.sideBar.classList.toggle('open');

// Image Preview Management
async function updateImagePreview() {
    const { state, els } = await import('./state.js');
    const imagePreview = document.getElementById('image-preview');

    const files = state.attachedFiles || [];
    if (state.attachedImages.length === 0 && files.length === 0) {
        imagePreview.style.display = 'none';
        imagePreview.innerHTML = '';
        return;
    }

    imagePreview.style.display = 'flex';
    imagePreview.innerHTML = '';

    state.attachedImages.forEach((imageData, index) => {
        const imageItem = document.createElement('div');
        imageItem.className = 'image-item';

        const img = document.createElement('img');
        img.src = imageData.dataUrl;
        img.alt = imageData.name;

        const removeBtn = document.createElement('button');
        removeBtn.className = 'remove-image';
        removeBtn.innerHTML = '×';
        removeBtn.onclick = async () => {
            const { imageUtils } = await import('./image-utils.js');
            await imageUtils.removeImage(index);
        };

        imageItem.appendChild(img);
        imageItem.appendChild(removeBtn);
        imagePreview.appendChild(imageItem);
    });

    files.forEach((fileData, index) => {
        const chip = document.createElement('div');
        chip.className = 'attached-file-chip';
        const label = document.createElement('span');
        label.textContent = `${fileData.name} (${(fileData.text || '').length.toLocaleString()} chars)`;
        const removeBtn = document.createElement('button');
        removeBtn.className = 'remove-image';
        removeBtn.type = 'button';
        removeBtn.textContent = '×';
        removeBtn.title = 'Remove attachment';
        removeBtn.onclick = async () => {
            const { imageUtils } = await import('./image-utils.js');
            await imageUtils.removeFile(index);
        };
        chip.append(label, removeBtn);
        imagePreview.appendChild(chip);
    });
}
let activeContextChatId = null;
const contextMenu = document.getElementById('chat-context-menu');

// Registered while the menu is open; removed whenever the menu closes.
let contextMenuCloseListener = null;

function hideContextMenu() {
    contextMenu.classList.remove('active');
    if (contextMenuCloseListener) {
        document.removeEventListener('click', contextMenuCloseListener);
        contextMenuCloseListener = null;
    }
}

export function showChatContextMenu(e, chatId) {
    activeContextChatId = chatId;
    hideContextMenu(); // ensure any stale outside-click listener is removed
    contextMenu.classList.add('active');
    document.getElementById('context-pin-label').textContent = 'Pin / unpin chat';
    const archiveLabel = document.getElementById('context-archive-label');
    if (archiveLabel) {
        archiveLabel.textContent = 'Archive chat';
        db.chats.get(chatId).then(chat => {
            if (activeContextChatId === chatId && chat) {
                archiveLabel.textContent = chat.archived ? 'Unarchive chat' : 'Archive chat';
            }
        }).catch(() => {});
    }

    // Position menu
    const rect = e.currentTarget.getBoundingClientRect();
    contextMenu.style.top = `${rect.bottom + 5}px`;
    // Keep the menu on-screen even for narrow sidebars
    const menuWidth = contextMenu.offsetWidth || 180;
    contextMenu.style.left = `${Math.max(4, rect.right - menuWidth)}px`;

    // Close on click outside
    const closeMenu = (event) => {
        if (!contextMenu.contains(event.target)) {
            hideContextMenu();
        }
    };
    contextMenuCloseListener = closeMenu;

    setTimeout(() => document.addEventListener('click', closeMenu), 0);
}

window.showChatContextMenu = showChatContextMenu;

window.handleRenameChat = async () => {
    const chat = await db.chats.get(activeContextChatId);
    createPromptModal({
        title: 'Rename Chat',
        label: 'Chat name',
        defaultValue: chat ? chat.title : '',
        placeholder: 'Enter a name for this chat',
        confirmLabel: 'Rename',
        onConfirm: (newTitle) => {
            emit('chat:rename', activeContextChatId, newTitle);
        }
    });
    hideContextMenu();
};

window.handleDeleteChat = () => {
    createConfirmModal({
        title: 'Delete Chat?',
        body: '<p style="color: var(--text-secondary); font-size: 0.9rem; line-height: 1.5; margin: 0;">This chat will be permanently deleted. This action cannot be undone.</p>',
        confirmLabel: 'Delete',
        cancelLabel: 'Cancel',
        confirmStyle: 'danger',
        onConfirm: () => window.deleteChat(activeContextChatId)
    });
    hideContextMenu();
};

window.handleExportChat = () => {
    emit('chat:export-json', activeContextChatId);
    hideContextMenu();
};

window.handleTogglePinChat = () => {
    window.toggleChatPin(activeContextChatId);
    hideContextMenu();
};

window.handleEditChatTags = async () => {
    const chat = await db.chats.get(activeContextChatId);
    hideContextMenu();
    if (!chat) return;
    const current = Array.isArray(chat.tags) ? chat.tags.join(', ') : '';
    createPromptModal({
        title: 'Edit tags',
        label: 'Tags, separated by commas',
        defaultValue: current,
        placeholder: 'e.g. rust, ideas, homework',
        confirmLabel: 'Save tags',
        onConfirm: (value) => window.setChatTags(activeContextChatId, value)
    });
};

window.handleDuplicateChat = () => {
    window.duplicateChat(activeContextChatId);
    hideContextMenu();
};

window.handleToggleArchiveChat = () => {
    window.toggleChatArchive(activeContextChatId);
    hideContextMenu();
};

window.handleExportMarkdown = () => {
    emit('chat:export-markdown', activeContextChatId);
    hideContextMenu();
};

window.handleBackupSettings = () => {
    hideContextMenu();
    window.openSettings();
    window.switchSettingsTab('data');
};

window.handleShareChat = () => {
    emit('chat:share', activeContextChatId);
    hideContextMenu();
};

window.importChat = () => {
    const importInput = document.getElementById('import-input');
    importInput.click();
};

window.newChat = () => {
    // Stop any in-flight generation first so the old stream can't finalize
    // into the fresh conversation.
    abortAssistantResponse();
    setState({
        messages: [],
        currentChatId: null,
        pendingChatData: null,
        generationParams: normalizeGenerationParams(null),
        systemPromptOverride: null,
        attachedImages: [], attachedFiles: []
    });
    els.chatContainer.innerHTML = '';
    emit('chats:refresh-needed');
    if (window.innerWidth <= 768) els.sideBar.classList.remove('open');
};

window.switchSettingsTab = (tab) => {
    const modal = els.settingsModal;
    if (!modal) return;
    modal.querySelectorAll('.settings-tab').forEach(btn => {
        const active = btn.dataset.tab === tab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    modal.querySelectorAll('.settings-panel').forEach(panel => {
        panel.classList.toggle('active', panel.id === `settings-panel-${tab}`);
    });
    // The content column is the scroller; reopening a tab mid-scroll kept
    // its heading clipped under the modal header.
    const scroller = modal.querySelector('.settings-content');
    if (scroller) scroller.scrollTop = 0;
    if (tab === 'data') emit('data:stats-refresh');
    if (window.innerWidth <= 768) {
        modal.querySelector(`.settings-tab[data-tab="${tab}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
};

window.openSettings = () => {
    els.settingsModal.classList.add('active');
    // Store current values as original when opening settings
    const currentSettings = {
        systemPrompt: els.systemPrompt.value,
        modelId: els.modelSelect.value,
        autoScroll: els.autoScroll.checked,
        tokenRotation: els.tokenRotation.checked,
        enableWebSearch: els.enableWebSearch ? els.enableWebSearch.checked : false,
        theme: state.config?.theme || 'dark'
    };
    setState({ originalSettings: currentSettings });
};

window.closeSettings = () => {
    // Check if settings have been changed
    if (hasSettingsChanged()) {
        // Show confirmation dialog
        els.settingsConfirmModal.classList.add('active');
    } else {
        // No changes, just close
        els.settingsModal.classList.remove('active');
    }
};

window.cancelCloseSettings = () => {
    // User wants to keep editing, just close the confirmation dialog
    els.settingsConfirmModal.classList.remove('active');
};

window.discardChangesAndClose = async () => {
    // User wants to discard changes, reset to original values and close both modals
    resetSettingsToOriginal();
    // Also clear IndexedDB settings to ensure changes are not persisted
    const currentState = getState();
    try {
        await db.settings.put({ key: 'system_prompt', value: currentState.originalSettings.systemPrompt });
        await db.settings.put({ key: 'model', value: currentState.originalSettings.modelId });
        await db.settings.put({ key: 'auto_scroll', value: currentState.originalSettings.autoScroll });
        await db.settings.put({ key: 'token_rotation', value: currentState.originalSettings.tokenRotation });
        await db.settings.put({ key: 'enable_web_search', value: currentState.originalSettings.enableWebSearch });
        await db.settings.put({ key: 'theme', value: currentState.originalSettings.theme });
    } catch (error) {
        // Keep the dialogs open so the user can retry instead of believing
        // the discard persisted when it may not have.
        if (!reportStorageError(error)) {
            console.error('Failed to persist discarded settings:', error);
            showToast('Could not save discarded settings — please try again', 'error');
        }
        return;
    }
    
    // Restore the original theme in state so cards/UI stay in sync
    setState((state) => ({
        config: { ...state.config, theme: currentState.originalSettings.theme }
    }));

    // Apply the original theme
    const { applyTheme } = await import('./state.js');
    applyTheme(currentState.originalSettings.theme);

    els.settingsModal.classList.remove('active');
    els.settingsConfirmModal.classList.remove('active');
    showToast("Changes discarded");
};

window.saveSettings = async () => {
    // Token management is now handled by tokenManager, no single token to save
    const configUpdates = {
        autoScroll: els.autoScroll.checked,
        systemPrompt: els.systemPrompt.value,
        modelId: els.modelSelect.value,
        enableWebSearch: els.enableWebSearch ? els.enableWebSearch.checked : false
    };
    
    setState((state) => ({
        config: { ...state.config, ...configUpdates }
    }));

    // Persist before treating this as the new baseline: if a write fails,
    // keep the modal open and say so, rather than claiming "Settings saved"
    // for values that will revert on reload.
    try {
        await db.settings.put({ key: 'system_prompt', value: configUpdates.systemPrompt });
        await db.settings.put({ key: 'model', value: configUpdates.modelId });
        await db.settings.put({ key: 'auto_scroll', value: configUpdates.autoScroll });
        await db.settings.put({ key: 'enable_web_search', value: configUpdates.enableWebSearch });
    } catch (error) {
        if (!reportStorageError(error)) {
            console.error('Failed to save settings:', error);
            showToast('Could not save settings — please try again', 'error');
        }
        return;
    }

    // Saved = new baseline. Otherwise "Discard Changes?" fires on the next
    // close even though everything was persisted.
    setState((state) => ({
        originalSettings: {
            systemPrompt: configUpdates.systemPrompt,
            modelId: configUpdates.modelId,
            autoScroll: configUpdates.autoScroll,
            enableWebSearch: configUpdates.enableWebSearch,
            tokenRotation: els.tokenRotation ? els.tokenRotation.checked : state.originalSettings.tokenRotation,
            theme: state.config?.theme || 'dark'
        }
    }));

    // Close both modals if confirmation is open
    els.settingsModal.classList.remove('active');
    els.settingsConfirmModal.classList.remove('active');
    showToast("Settings saved");
};

// Delete theme modal functions
window.openDeleteThemeModal = () => {
    els.deleteThemeModal.classList.add('active');
};

window.closeDeleteThemeModal = () => {
    els.deleteThemeModal.classList.remove('active');
};

function canDeleteCurrentTheme() {
    const currentTheme = state.config.theme;
    if (currentTheme === 'dark' || currentTheme === 'light') {
        showToast('Cannot delete built-in themes', 'error');
        return null;
    }
    if (!currentTheme || !currentTheme.startsWith('custom-')) {
        showToast('No custom theme selected', 'error');
        return null;
    }
    return currentTheme;
}

window.deleteCustomTheme = () => {
    if (!canDeleteCurrentTheme()) return;
    // Open confirmation modal
    openDeleteThemeModal();
};

window.confirmDeleteTheme = async () => {
    const currentTheme = canDeleteCurrentTheme();
    if (!currentTheme) return;
    const previousLocal = localStorage.getItem('customThemes');
    let localChanged = false;
    try {
        const customThemes = JSON.parse(previousLocal || '{}');
        delete customThemes[currentTheme];
        await db.transaction('rw', db.settings, async () => {
            await db.settings.put({ key: 'customThemes', value: customThemes });
            await db.settings.put({ key: 'theme', value: 'dark' });
            localStorage.setItem('customThemes', JSON.stringify(customThemes));
            localChanged = true;
        });
    } catch (error) {
        if (localChanged) {
            if (previousLocal === null) localStorage.removeItem('customThemes');
            else localStorage.setItem('customThemes', previousLocal);
        }
        if (!reportStorageError(error)) {
            console.error('Failed to delete custom theme:', error);
            showToast('Failed to delete custom theme', 'error');
        }
        return;
    }

    // Execute theme's onRemove JavaScript to clean up effects before deletion
    if (themeDefinitions[currentTheme]?.javascript?.onRemove) {
        try {
            // Import the executeThemeJS function from state.js
            const { executeThemeJS } = await import('./state.js');
            executeThemeJS(
                themeDefinitions[currentTheme].javascript.onRemove,
                currentTheme,
                'onRemove'
            );
        } catch (error) {
            console.error('Failed to execute theme cleanup:', error);
        }
    }
    
    // Delete from theme definitions
    delete themeDefinitions[currentTheme];
    
    // Reset to the default (dark) theme
    setState((state) => ({
        config: { ...state.config, theme: 'dark' }
    }));

    // Apply dark theme
    const { applyTheme } = await import('./state.js');
    applyTheme('dark');
    
    // Re-render theme cards (the deleted theme must disappear)
    const { renderThemeCards } = await import('./theme-ui.js');
    renderThemeCards();
    
    // Close modal
    closeDeleteThemeModal();
    
    showToast('Custom theme deleted successfully', 'success');
};
