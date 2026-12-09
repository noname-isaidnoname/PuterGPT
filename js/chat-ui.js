import { state, els } from './state.js';
import { generateUniqueId, getMessageText, escapeHtml } from './utils.js';
import { sanitizeHtml } from './sanitize.js';
import { emit, on } from './event-bus.js';
import { variantsOf } from './variants.js';
import { readAloudSupported, isSpeakingIndex } from './read-aloud.js';

// getMessageText is re-exported from utils for backward compatibility
export { getMessageText };

// Reject image URLs that aren't safe to embed (data:, blob:, http(s): only)
function isSafeImageUrl(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    return /^data:image\/(png|gif|jpe?g|webp|bmp|ico|avif);/i.test(trimmed)
        || /^https:\/\//i.test(trimmed)
        || /^http:\/\//i.test(trimmed)
        || /^blob:/i.test(trimmed);
}

// Copy Button Logic
export function decorateCodeBlocks(root) {
    const preBlocks = root.querySelectorAll('pre');

    preBlocks.forEach(pre => {
        if (pre.parentElement.classList.contains('code-block-wrapper')) {
            return;
        }

        const wrapper = document.createElement('div');
        wrapper.className = 'code-block-wrapper';

        // Banner header: language label on the left, actions on the right
        const header = document.createElement('div');
        header.className = 'code-block-header';

        const codeForLang = pre.querySelector('code');
        const langClass = codeForLang ? Array.from(codeForLang.classList).find(c => c.startsWith('language-')) : null;
        const langLabel = document.createElement('span');
        langLabel.className = 'code-block-lang';
        langLabel.textContent = langClass ? langClass.replace('language-', '').toUpperCase() : 'CODE';
        header.appendChild(langLabel);

        const actions = document.createElement('div');
        actions.className = 'code-block-actions';
        header.appendChild(actions);

        wrapper.appendChild(header);

        const btn = document.createElement('button');
        btn.className = 'copy-btn';
        btn.title = 'Copy code';
        btn.innerHTML = '<span class="material-icons-outlined">content_copy</span>';

        btn.onclick = (e) => {
            e.stopPropagation();
            const codeBlock = pre.querySelector('code');
            const text = codeBlock ? codeBlock.innerText : pre.innerText;

            navigator.clipboard.writeText(text).then(() => {
                btn.innerHTML = '<span class="material-icons-outlined">check</span>';
                btn.classList.add('copied');
                setTimeout(() => {
                    btn.innerHTML = '<span class="material-icons-outlined">content_copy</span>';
                    btn.classList.remove('copied');
                }, 2000);
            }).catch(err => {
                console.error('Failed to copy:', err);
            });
        };

        pre.parentNode.insertBefore(wrapper, pre);
        wrapper.insertBefore(pre, null); // append pre directly after the header
        actions.appendChild(btn);

        // Add a "Run" button for HTML / JavaScript code blocks.
        // The function `isRunnableLanguage` and `openCodeRunner` are exposed on
        // `window` by `js/code-runner.js`, which is loaded as a side-effect from
        // `js/app.js`, so they are available here at runtime.
        const codeBlock = pre.querySelector('code');
        if (codeBlock && typeof window.isRunnableLanguage === 'function' && typeof window.openCodeRunner === 'function') {
            const langClass = Array.from(codeBlock.classList).find(c => c.startsWith('language-'));
            const lang = langClass ? langClass.replace('language-', '') : '';
            const runnable = window.isRunnableLanguage(lang);
            if (runnable) {
                const runBtn = document.createElement('button');
                runBtn.className = `run-btn run-btn-${runnable}`;
                runBtn.title = runnable === 'html' ? 'Preview HTML' : 'Run JavaScript';
                runBtn.innerHTML = '<span class="material-icons-outlined">play_arrow</span>';
                runBtn.onclick = (e) => {
                    e.stopPropagation();
                    const text = codeBlock.innerText;
                    window.openCodeRunner(text, runnable);
                };
                // Insert the run button just before the copy button so copy stays
                // rightmost and the run button sits to its left.
                actions.insertBefore(runBtn, btn);
            }
        }
    });
}

// Message Rendering
export function renderMessage(index, message, isTyping = false) {
    const id = 'msg-' + generateUniqueId();
    const msgDiv = document.createElement('div');
    msgDiv.className = `message ${message.role}`;
    msgDiv.id = id;
    msgDiv.dataset.index = index;

    let innerContent = '';
    if (isTyping) {
        innerContent = `<div class="typing-indicator"><div class="dot"></div><div class="dot"></div><div class="dot"></div></div>`;
    } else {
        // Handle images in content. Only allow image-safe origins; anything
        // else (e.g. javascript: URLs smuggled into an imported chat) is dropped.
        if (message.images && message.images.length > 0) {
            const imageHtml = message.images
                .filter(isSafeImageUrl)
                .map(imgUrl =>
                    `<img src="${escapeHtml(imgUrl)}" style="max-width: 300px; max-height: 300px; border-radius: 8px; margin: 4px;" alt="Attached image">`
                ).join('');
            innerContent += imageHtml;
        }

        // Text-file attachments: name + collapsible pre-escaped preview.
        // The full text also lives in a content part; getMessageText would
        // otherwise dump it into the bubble, so it is filtered out below.
        if (Array.isArray(message.files) && message.files.length > 0) {
            for (const file of message.files) {
                if (!file || typeof file.name !== 'string') continue;
                const body = typeof file.text === 'string' ? file.text : '';
                innerContent += `<details class="attached-file-details"><summary>${escapeHtml(file.name)} (${body.length.toLocaleString()} chars)</summary><pre>${escapeHtml(body)}</pre></details>`;
            }
        }

        // Handle text content
        const textContent = getMessageText(message);
        if (textContent.trim()) {
            innerContent += sanitizeHtml(marked.parse(textContent));
        }
    }

    let reasoningHTML = '';
    if (!isTyping && message.reasoning && message.reasoning.trim().length > 0) {
        reasoningHTML = `
            <div class="reasoning-block">
                <div class="reasoning-header">
                    <span>Thinking Process</span>
                    <span class="material-icons-outlined" style="font-size:16px">expand_more</span>
                </div>
                <div class="reasoning-content">${escapeHtml(message.reasoning)}</div>
            </div>
        `;
    }

    // Persisted tool use (e.g. web searches). Validate imported shapes and
    // escape everything — labels are model/upstream-controlled text.
    let toolUseHTML = '';
    if (!isTyping && message.role === 'assistant' && Array.isArray(message.toolUses) && message.toolUses.length) {
        const uses = message.toolUses
            .filter(u => u && typeof u === 'object' && typeof u.name === 'string')
            .map(u => ({
                name: u.name.slice(0, 80),
                label: typeof u.label === 'string' ? u.label.slice(0, 300) : ''
            }))
            .filter(u => u.label || u.name !== 'web_search');
        if (uses.length) {
            const allSearch = uses.every(u => u.name === 'web_search');
            const lines = uses.map(u => escapeHtml(
                u.name === 'web_search' ? `Searching for: ${u.label}` : `Tool: ${u.name} - ${u.label}`)).join('<br>');
            toolUseHTML = `
            <div class="tool-use-block persisted-tool-use">
                <div class="tool-use-header"><span class="material-icons-outlined" style="font-size:16px">search</span> <span>${allSearch ? 'Searched the web' : 'Used tools'}</span></div>
                <div class="tool-use-content">${lines}</div>
            </div>`;
        }
    }

    let costHTML = '';
    if (!isTyping && message.role === 'assistant' && message.cost && message.cost.formatted) {
        const costDetails = message.cost.formatted === 'Free' 
            ? 'Free' 
            : `${message.cost.inputTokens} input, ${message.cost.outputTokens} output tokens`;
            
        const costText = message.cost.formatted === 'Free' ? 'Free' : `~${message.cost.formatted}`;
        costHTML = `
            <div class="message-cost">
                <span>
                    ${costDetails}
                </span>
                <span style="font-weight: 600; color: var(--text-primary); margin-left: 6px;">${costText}</span>
            </div>
        `;
    }

    const bodyHTML = (message.role === 'user')
        ? `<div class="user-bubble">${innerContent}</div>`
        : `${costHTML}${toolUseHTML}${reasoningHTML}<div class="rendered-content">${innerContent}</div>`;
    const variants = message.role === 'assistant' ? variantsOf(message) : [];
    const activeVariant = Number.isInteger(message.activeVariant) && message.activeVariant >= 0
        && message.activeVariant < variants.length ? message.activeVariant : 0;
    const variantControls = state.variantsEnabled && message.role === 'assistant' && !isTyping
        ? `${variants.length > 1 ? `
            <span class="variant-switcher" aria-label="Response variant">
                <button class="action-btn variant-prev" onclick="switchResponseVariant(${index}, -1)" title="Previous response" aria-label="Previous response" ${activeVariant === 0 ? 'disabled' : ''}><span class="material-icons-outlined">chevron_left</span></button>
                <span aria-live="polite">${activeVariant + 1}/${variants.length}</span>
                <button class="action-btn variant-next" onclick="switchResponseVariant(${index}, 1)" title="Next response" aria-label="Next response" ${activeVariant === variants.length - 1 ? 'disabled' : ''}><span class="material-icons-outlined">chevron_right</span></button>
            </span>` : ''}
            ${index === state.messages.length - 1 && state.messages[index - 1]?.role === 'user' ? `
                <button class="action-btn regenerate" onclick="regenerateResponseVariant(${index})" title="Regenerate response" aria-label="Regenerate response"><span class="material-icons-outlined">refresh</span></button>` : ''}`
        : '';

    msgDiv.innerHTML = `
        <div class="message-wrapper">
            <div class="message-content">
                ${bodyHTML}
            </div>
            <div class="msg-footer">
                ${!isTyping && message.role === 'assistant' && index === state.messages.length - 1 && message.finishReason === 'length' ? `
                    <button class="action-btn continue" onclick="continueResponse(${index})" title="Continue this response from where it stopped" aria-label="Continue response">
                        <span class="material-icons-outlined">play_arrow</span><span class="continue-label">Continue</span>
                    </button>
                ` : ''}
                ${variantControls}
                ${!isTyping && ((getMessageText(message) && getMessageText(message).trim().length > 0) || (message.reasoning && message.reasoning.trim().length > 0)) ? `
                    <button class="action-btn edit" onclick="enterEditMode(${index})" title="Edit Message">
                        <span class="material-icons-outlined">edit</span>
                    </button>
                    <button class="action-btn fork" onclick="forkChatAt(${index})" title="Fork chat from here" aria-label="Fork chat from here">
                        <span class="material-icons-outlined">call_split</span>
                    </button>
                    ${message.role === 'assistant' && readAloudSupported() ? `
                    <button class="action-btn read-aloud${isSpeakingIndex(index) ? ' speaking' : ''}" onclick="toggleReadAloud(${index})" title="${isSpeakingIndex(index) ? 'Stop reading aloud' : 'Read aloud'}" aria-label="${isSpeakingIndex(index) ? 'Stop reading aloud' : 'Read aloud'}">
                        <span class="material-icons-outlined">${isSpeakingIndex(index) ? 'volume_off' : 'volume_up'}</span>
                    </button>` : ''}
                ` : ''}
            </div>
        </div>
    `;

    els.chatContainer.appendChild(msgDiv);
    emit('ui:scroll-bottom');
    
    if (!isTyping && message.reasoning) {
        const rHeader = msgDiv.querySelector('.reasoning-header');
        const rContent = msgDiv.querySelector('.reasoning-content');
        const rIcon = rHeader.querySelector('.material-icons-outlined');
        rHeader.onclick = () => {
            const isOpen = rContent.classList.toggle('open');
            rIcon.textContent = isOpen ? 'expand_less' : 'expand_more';
        };
    }
    
    if(!isTyping && message.content) {
        const renderedDiv = msgDiv.querySelector('.rendered-content');
        if (renderedDiv) {
            renderedDiv.querySelectorAll('pre code').forEach((block) => hljs.highlightElement(block));
            decorateCodeBlocks(renderedDiv);
        }
    }

    emit('ui:scroll-bottom');
    return id;
}

export function reRenderAllMessages() {
    els.chatContainer.innerHTML = '';
    state.messages.forEach((msg, index) => {
        if (msg.content === '' && msg.role === 'assistant') return;
        renderMessage(index, msg);
    });
    emit('ui:scroll-bottom');
}

// Listen for message-append events
on('message:append', (index, message, isTyping = false) => {
    renderMessage(index, message, isTyping);
});

// Listen for rerender requests
on('messages:rerender', () => {
    reRenderAllMessages();
});
