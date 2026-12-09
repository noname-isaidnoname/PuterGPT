import { state, els } from './state.js';
import { getMessageText, generateUniqueId } from './utils.js';
import { emit, on } from './event-bus.js';
import { db, reportStorageError } from './indexeddb-storage.js';
import { setState, subscribe } from './store.js';
import { abortAssistantResponse } from './chat-api.js';
import { normalizeGenerationParams } from './generation-params.js';
import { normalizeSystemPromptOverride } from './chat-system-prompt.js';

// Set up reactive subscription to update chat list when current chat changes
subscribe((newState, prevState) => {
    if (newState.currentChatId !== prevState.currentChatId) {
        loadSavedChats();
    }
});

// Storage & Sidebar Management

function renderTagChips(chats, activeQuery) {
    const wrap = document.getElementById('sidebar-tag-chips');
    if (!wrap) return;
    const counts = new Map();
    for (const chat of chats) {
        if (chat.archived) continue;
        for (const tag of normalizeTags(chat.tags)) counts.set(tag, (counts.get(tag) || 0) + 1);
    }
    wrap.textContent = '';
    if (!counts.size) { wrap.style.display = 'none'; return; }
    wrap.style.display = '';
    for (const [tag, count] of [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'sidebar-tag-chip' + (activeQuery === tag ? ' active' : '');
        chip.textContent = `#${tag} ${count}`;
        chip.onclick = () => {
            const filter = document.getElementById('sidebar-filter');
            filter.value = activeQuery === tag ? '' : tag;
            loadSavedChats();
        };
        wrap.appendChild(chip);
    }
}

async function saveChatToStorage() {
    const pending = state.pendingChatData?.id === state.currentChatId ? state.pendingChatData : null;
    if (!state.currentChatId || (state.messages.length === 0 && !pending)) return;
    
    let title = "New Chat";
    const firstUserMsg = state.messages.find(m => m.role === 'user');
    if (firstUserMsg) {
        const contentText = getMessageText(firstUserMsg);
        title = contentText.substring(0, 25) + (contentText.length > 25 ? '...' : '');
    }

    // Capture the system prompt at chat start so it can be exported with
    // the conversation. Prefer the first user message's snapshot (the
    // prompt that was actually active for the first AI response) and fall
    // back to the current global setting for legacy chats that don't have
    // per-message snapshots.
    const initialSystemPrompt = (firstUserMsg && firstUserMsg.systemPrompt !== undefined)
        ? firstUserMsg.systemPrompt
        : (pending?.systemPrompt ?? (state.config && typeof state.config.systemPrompt === 'string'
            ? state.config.systemPrompt
            : ''));
    
    const chatData = {
        id: state.currentChatId,
        title,
        messages: structuredClone(state.messages),
        generationParams: normalizeGenerationParams(state.generationParams),
        systemPromptOverride: normalizeSystemPromptOverride(state.systemPromptOverride),
        lastModified: Date.now(),
        systemPrompt: initialSystemPrompt
    };

    await db.transaction('rw', db.chats, async () => {
        const existing = await db.chats.get(chatData.id);
        await db.chats.put({ ...existing, ...pending, ...chatData, title: existing?.title || pending?.title || title });
    });
    if (state.pendingChatData === pending && pending) setState({ pendingChatData: null });
    await loadSavedChats();

    // Rebuild search index when chat is saved
    emit('search:rebuild');
}

export async function getSavedChats() {
    const chats = await db.chats.orderBy('lastModified').reverse().toArray();
    return chats.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
}

// Tags: at most 8, lowercased, de-duped; a leading '#' is stripped.
export function normalizeTags(input) {
    const raw = Array.isArray(input) ? input : String(input ?? '').split(',');
    const seen = new Set();
    const out = [];
    for (const piece of raw) {
        const tag = String(piece ?? '').trim().replace(/^#+/, '').toLocaleLowerCase().slice(0, 24);
        if (!tag || seen.has(tag)) continue;
        seen.add(tag);
        out.push(tag);
        if (out.length >= 8) break;
    }
    return out;
}

export async function loadSavedChats() {
    let chats;
    try {
        chats = await getSavedChats();
    } catch (error) {
        console.error('Failed to load saved chats:', error);
        if (els.savedChatsContainer) els.savedChatsContainer.textContent = 'Could not load saved chats.';
        return;
    }
    els.savedChatsContainer.innerHTML = '';
    
    const query = document.getElementById('sidebar-filter').value.trim().toLocaleLowerCase();
    const showArchived = document.getElementById('sidebar-show-archived')?.checked === true;
    renderTagChips(chats, query);
    const visible = chats.filter(chat => {
        if (chat.archived && !showArchived && chat.id !== state.currentChatId) return false;
        if (!query) return true;
        return (chat.title || '').toLocaleLowerCase().includes(query)
            || normalizeTags(chat.tags).some(t => t.includes(query));
    });
    if (visible.length === 0) {
        els.savedChatsContainer.textContent = query ? 'No matching chats.' : 'No saved chats yet.';
        return;
    }

    visible.forEach(chat => {
        const div = document.createElement('div');
        div.className = 'chat-item';
        if (chat.id === state.currentChatId) div.classList.add('active');
        div.dataset.id = chat.id;
        
        const titleSpan = document.createElement('span');
        titleSpan.textContent = chat.title || 'Untitled';
        titleSpan.className = 'chat-title';
        titleSpan.style.flex = '1';
        titleSpan.style.overflow = 'hidden';
        titleSpan.style.textOverflow = 'ellipsis';
        titleSpan.style.whiteSpace = 'nowrap';
        
        const moreBtn = document.createElement('span');
        moreBtn.className = 'material-icons-outlined chat-more-btn';
        moreBtn.textContent = 'more_vert';
        moreBtn.onclick = (e) => {
            e.stopPropagation();
            window.showChatContextMenu(e, chat.id);
        };

        if (chat.pinned) {
            const pin = document.createElement('span');
            pin.className = 'material-icons-outlined';
            pin.style.fontSize = '16px';
            pin.textContent = 'push_pin';
            pin.title = 'Pinned';
            div.appendChild(pin);
        }
        if (chat.archived) {
            const arch = document.createElement('span');
            arch.className = 'material-icons-outlined';
            arch.style.fontSize = '16px';
            arch.textContent = 'archive';
            arch.title = 'Archived';
            div.appendChild(arch);
        }
        div.appendChild(titleSpan);
        const tags = normalizeTags(chat.tags);
        if (tags.length) {
            const tagSpan = document.createElement('span');
            tagSpan.className = 'chat-tags-label';
            tagSpan.textContent = tags.map(t => `#${t}`).join(' ');
            tagSpan.title = tags.map(t => `#${t}`).join(' ');
            div.appendChild(tagSpan);
        }
        div.appendChild(moreBtn);

        div.onclick = () => loadChat(chat.id);
        els.savedChatsContainer.appendChild(div);
    });
}

window.loadChat = async function(id) {
    let chat;
    try {
        chat = await db.chats.get(id);
    } catch (error) {
        if (!reportStorageError(error)) {
            console.error('Failed to load chat:', error);
            emit('toast:show', 'Failed to load chat', 'error');
        }
        return;
    }
    if (chat) {
        // Stop any in-flight generation so the old stream can't write its
        // result into the chat being loaded.
        abortAssistantResponse();
        setState({
            currentChatId: chat.id,
            pendingChatData: null,
            generationParams: normalizeGenerationParams(chat.generationParams),
            systemPromptOverride: normalizeSystemPromptOverride(chat.systemPromptOverride),
            messages: Array.isArray(chat.messages) ? chat.messages : [],
            attachedImages: [], attachedFiles: []
        });
        emit('messages:rerender');
        await loadSavedChats();
        if (window.innerWidth <= 768) els.sideBar.classList.remove('open');
        emit('toast:show', "Chat loaded");
    }
};

window.deleteChat = async function(id) {
    try {
        await db.chats.delete(id);
    } catch (error) {
        if (!reportStorageError(error)) {
            console.error('Failed to delete chat:', error);
            emit('toast:show', 'Failed to delete chat', 'error');
        }
        return;
    }

    // Rebuild search index when chat is deleted
    emit('search:rebuild');

    if (state.currentChatId === id) {
        emit('chat:new-requested');
    } else {
        await loadSavedChats();
    }
};

async function renameChat(id, newTitle) {
    if (!newTitle.trim()) return;
    const chat = await db.chats.get(id);
    if (chat) {
        await db.chats.update(id, { title: newTitle, manuallyRenamed: true });
        await loadSavedChats();
        emit('toast:show', "Chat renamed");
    }
}

window.toggleChatPin = async id => {
    try {
        await db.transaction('rw', db.chats, async () => {
            const chat = await db.chats.get(id);
            if (chat) await db.chats.update(id, { pinned: !chat.pinned });
        });
        await loadSavedChats();
    } catch (error) {
        if (!reportStorageError(error)) emit('toast:show', 'Failed to update pin', 'error');
    }
};

// Fork/duplicate: clone a chat record under a fresh id. Provenance fields
// that identified the *original* record (legacy-migration proof, import/
// share origins) are dropped; tags/generation params/system prompt carry.
function forkRecord(source, title, messages) {
    const clone = structuredClone(source);
    for (const key of Object.keys(clone)) {
        if (/^__puterLegacyMigrationProof_*$/.test(key)) delete clone[key];
    }
    delete clone.importedAt;
    delete clone.sharedAt;
    delete clone.originalExportedAt;
    delete clone.pendingChatData;
    return {
        ...clone,
        id: generateUniqueId(),
        title,
        messages: structuredClone(messages),
        pinned: false,
        archived: false,
        lastModified: Date.now()
    };
}

window.duplicateChat = async (id) => {
    try {
        const source = await db.chats.get(id);
        if (!source) { emit('toast:show', 'Chat not found', 'error'); return; }
        const copy = forkRecord(source, `${source.title || 'New Chat'} (copy)`, source.messages || []);
        await db.chats.put(copy);
        emit('search:rebuild');
        await loadSavedChats();
        emit('toast:show', 'Chat duplicated');
    } catch (error) {
        if (!reportStorageError(error)) emit('toast:show', 'Failed to duplicate chat', 'error');
    }
};

// Branch the active conversation: new chat containing messages up to index.
window.forkChatAt = async (index) => {
    if (state.isGenerating) { emit('toast:show', 'Stop generation before forking.', 'warning'); return; }
    if (!state.currentChatId || !state.messages[index]) {
        emit('toast:show', 'Open a saved chat to fork it.', 'warning');
        return;
    }
    abortAssistantResponse();
    try {
        const source = (await db.chats.get(state.currentChatId))
            || { id: state.currentChatId, title: 'New Chat', messages: state.messages,
                 generationParams: state.generationParams, systemPrompt: state.config.systemPrompt };
        const title = `${source.title || 'New Chat'} (fork)`;
        const fork = forkRecord(source, title, state.messages.slice(0, index + 1));
        await db.chats.put(fork);
        await loadChat(fork.id);
        emit('toast:show', 'Forked chat from here');
    } catch (error) {
        if (!reportStorageError(error)) emit('toast:show', 'Failed to fork chat', 'error');
    }
};

window.setChatTags = async (id, input) => {
    const tags = normalizeTags(input);
    try {
        await db.transaction('rw', db.chats, async () => {
            await db.chats.update(id, { tags });
        });
        emit('search:rebuild');
        await loadSavedChats();
        emit('toast:show', tags.length ? `Tags: ${tags.map(t => `#${t}`).join(' ')}` : 'Tags cleared');
    } catch (error) {
        if (!reportStorageError(error)) emit('toast:show', 'Failed to update tags', 'error');
    }
};

window.toggleChatArchive = async id => {
    try {
        let archived;
        await db.transaction('rw', db.chats, async () => {
            const chat = await db.chats.get(id);
            if (!chat) return;
            archived = !chat.archived;
            await db.chats.update(id, { archived });
        });
        emit('search:rebuild');
        await loadSavedChats();
        emit('toast:show', archived ? 'Chat archived' : 'Chat unarchived');
    } catch (error) {
        if (!reportStorageError(error)) emit('toast:show', 'Failed to archive chat', 'error');
    }
};

document.getElementById('sidebar-filter').addEventListener('input', loadSavedChats);
document.getElementById('sidebar-show-archived')?.addEventListener('change', loadSavedChats);

// Wire up listeners
on('chats:refresh-needed', () => {
    loadSavedChats();
});

on('chat:new-requested', () => {
    // Stop any in-flight generation before resetting the conversation.
    abortAssistantResponse();
    // Reset state and refresh list, then close sidebar on mobile.
    setState({
        messages: [],
        currentChatId: null,
        pendingChatData: null,
        generationParams: normalizeGenerationParams(null),
        systemPromptOverride: null,
        attachedImages: [], attachedFiles: []
    });
    els.chatContainer.innerHTML = '';
    loadSavedChats();
    if (window.innerWidth <= 768) els.sideBar.classList.remove('open');
});

on('chat:save', async () => {
    try {
        await saveChatToStorage();
    } catch (error) {
        if (!reportStorageError(error)) {
            console.error('Failed to save chat:', error);
            emit('toast:show', 'Failed to save chat', 'error');
        }
    }
});

on('chat:rename', (id, newTitle) => {
    renameChat(id, newTitle).catch(error => {
        if (!reportStorageError(error)) {
            console.error('Failed to rename chat:', error);
            emit('toast:show', 'Failed to rename chat', 'error');
        }
    });
});
