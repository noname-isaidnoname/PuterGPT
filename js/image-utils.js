// Image + text-file attachment utilities. Text files are inlined into the
// message as a delimited text part (see chat.js); caps keep a stray large
// file from silently blowing the model's context (see context-budget.js).
export const TEXT_FILE_MAX_BYTES = 100 * 1024;
export const TEXT_FILES_MAX_TOTAL_CHARS = 200 * 1024;
export const TEXT_FILE_EXTENSIONS = new Set([
    'txt', 'md', 'markdown', 'json', 'csv', 'js', 'ts', 'tsx', 'jsx', 'py',
    'html', 'css', 'log', 'xml', 'yaml', 'yml', 'ini', 'toml', 'sh'
]);

export function isTextFile(file) {
    const ext = (file.name || '').split('.').pop()?.toLowerCase();
    return (ext && TEXT_FILE_EXTENSIONS.has(ext)) || (file.type || '').startsWith('text/');
}

export const imageUtils = {
    // Convert file to base64 data URL
    fileToDataUrl(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    },

    // Handle file input change
    async handleFileInput(files) {
        const { setState, getState } = await import('./store.js');
        const { emit } = await import('./event-bus.js');

        const newImages = [];
        const newFiles = [];
        let totalChars = (getState().attachedFiles || []).reduce((n, f) => n + (f.text?.length || 0), 0);
        for (const file of files) {
            if (file.type.startsWith('image/')) {
                try {
                    const dataUrl = await this.fileToDataUrl(file);
                    newImages.push({
                        file,
                        dataUrl,
                        name: file.name
                    });
                } catch (error) {
                    console.error('Error processing image:', error);
                }
            } else if (isTextFile(file)) {
                if (file.size > TEXT_FILE_MAX_BYTES) {
                    emit('toast:show', `"${file.name}" is too large to attach as text (max ${Math.round(TEXT_FILE_MAX_BYTES / 1024)} KB).`, 'error');
                    continue;
                }
                try {
                    const text = await file.text();
                    if (totalChars + text.length > TEXT_FILES_MAX_TOTAL_CHARS) {
                        emit('toast:show', 'Attached text would exceed the total size limit. Remove a file or attach a smaller one.', 'error');
                        continue;
                    }
                    totalChars += text.length;
                    newFiles.push({ name: file.name, text, size: file.size });
                } catch (error) {
                    console.error('Error reading text file:', error);
                    emit('toast:show', `Could not read "${file.name}".`, 'error');
                }
            }
        }

        if (newImages.length > 0 || newFiles.length > 0) {
            setState((state) => ({
                attachedImages: [...state.attachedImages, ...newImages],
                attachedFiles: [...(state.attachedFiles || []), ...newFiles]
            }));
        }
        // Attachment preview updates automatically via subscription
    },

    async removeFile(index) {
        const { setState } = await import('./store.js');
        setState((state) => ({
            attachedFiles: (state.attachedFiles || []).filter((_, i) => i !== index)
        }));
    },

    // Remove image from attached images
    async removeImage(index) {
        const { setState } = await import('./store.js');

        setState((state) => ({
            attachedImages: state.attachedImages.filter((_, i) => i !== index)
        }));
        // Image preview will update automatically via subscription
    },

    // Handle paste event in textarea
    async handlePaste(event) {
        const items = event.clipboardData?.items;
        if (!items) return;

        const imageFiles = [];
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.type.startsWith('image/')) {
                const file = item.getAsFile();
                if (file) {
                    imageFiles.push(file);
                }
            }
        }

        if (imageFiles.length > 0) {
            event.preventDefault(); // Prevent default paste behavior
            await this.handleFileInput(imageFiles);
        }
    },

    // Handle drag and drop
    handleDragOver(event) {
        event.preventDefault();
        event.currentTarget.style.backgroundColor = 'var(--hover-light)';
    },

    handleDragLeave(event) {
        event.preventDefault();
        event.currentTarget.style.backgroundColor = '';
    },

    async handleDrop(event) {
        event.preventDefault();
        event.currentTarget.style.backgroundColor = '';

        const files = Array.from(event.dataTransfer.files);

        if (files.length > 0) {
            await this.handleFileInput(files);
        }
    }
};
