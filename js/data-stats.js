import { db } from './indexeddb-storage.js';
import { on } from './event-bus.js';

// Read-only usage/storage summary for Settings → Data. Costs are the
// client-side estimates stored on assistant messages (msg.cost), never
// billed amounts. Model ids are only recorded on newer messages.

function formatBytes(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return null;
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

export function computeDataStats(chats, tokenCount, lastBackupAt) {
    let messages = 0;
    let costed = 0;
    let free = 0;
    let totalCost = 0;
    const byModel = new Map();
    for (const chat of chats || []) {
        for (const msg of chat?.messages || []) {
            messages++;
            if (msg?.role !== 'assistant') continue;
            const c = msg.cost;
            if (c && typeof c.cost === 'number' && Number.isFinite(c.cost)) {
                costed++;
                totalCost += c.cost;
                if (c.cost === 0) free++;
                const key = typeof msg.modelId === 'string' && msg.modelId ? msg.modelId : 'Unknown model';
                const row = byModel.get(key) || { cost: 0, messages: 0 };
                row.cost += c.cost;
                row.messages++;
                byModel.set(key, row);
            }
        }
    }
    return {
        chats: (chats || []).length,
        tokens: tokenCount || 0,
        messages,
        costed,
        free,
        totalCost,
        byModel: [...byModel.entries()]
            .map(([model, row]) => ({ model, ...row }))
            .sort((a, b) => b.cost - a.cost),
        lastBackupAt: typeof lastBackupAt === 'number' ? lastBackupAt : null
    };
}

async function refreshDataStats() {
    const body = document.getElementById('data-stats-body');
    if (!body) return;
    try {
        const [chats, tokenCount, lastBackupRow, estimate] = await Promise.all([
            db.chats.toArray(),
            db.tokens.count().catch(() => 0),
            db.settings.get('last_backup_at').catch(() => null),
            (navigator.storage?.estimate ? navigator.storage.estimate().catch(() => null) : null)
        ]);
        const stats = computeDataStats(chats, tokenCount, lastBackupRow?.value);
        body.textContent = '';

        const addRow = (label, value) => {
            const row = document.createElement('div');
            row.className = 'data-stats-row';
            const dt = document.createElement('span');
            dt.textContent = label;
            const dd = document.createElement('span');
            dd.textContent = value;
            dd.className = 'data-stats-value';
            row.append(dt, dd);
            body.appendChild(row);
        };

        const usage = estimate ? formatBytes(estimate.usage) : null;
        const quota = estimate ? formatBytes(estimate.quota) : null;
        addRow('Browser storage used', usage
            ? `${usage}${quota ? ` of ${quota}` : ''} (all sites/app data for this origin may be included)`
            : 'Unavailable in this browser');
        addRow('Saved chats', `${stats.chats} (${stats.messages} messages)`);
        addRow('API tokens stored', `${stats.tokens}`);
        addRow('Estimated response cost', stats.costed
            ? `~$${stats.totalCost.toFixed(4)} across ${stats.costed} responses (${stats.free} free) — estimate only, not a bill`
            : 'No costed responses recorded yet');
        for (const row of stats.byModel.slice(0, 5)) {
            addRow(`  ${row.model}`, `~$${row.cost.toFixed(4)} (${row.messages})`);
        }
        addRow('Last backup exported', stats.lastBackupAt
            ? new Date(stats.lastBackupAt).toLocaleString()
            : 'Never — export one before clearing browser data');
    } catch (error) {
        body.textContent = 'Could not load storage summary.';
        console.warn('Data stats failed:', error);
    }
}

export function initializeDataStats() {
    on('data:stats-refresh', () => { refreshDataStats(); });
    // switchSettingsTab('data') emits the refresh; also cover opening the
    // modal straight onto the Data panel.
    refreshDataStats();
}
