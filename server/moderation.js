const config = require('./config');

// Basic configurable profanity / abuse filter (kept neutral and extensible)
const BLOCKED_TERMS = [
    'kill yourself',
    'kys',
    'child porn',
    'cp link',
    'send nudes',
    'free crypto scam',
    'discord.gg/',
    't.me/'
];

const ALLOWED_IMAGE_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'image/gif'
]);

const userMessageLog = new Map(); // userId -> { timestamps: [], lastTexts: [] }

function sanitizeText(input, maxLength = config.maxMessageLength) {
    if (typeof input !== 'string') return '';
    return input
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .trim()
        .slice(0, maxLength);
}

function filterMessageText(text, enabled = true) {
    if (!enabled || !text) {
        return { text, flagged: false, reasons: [] };
    }
    let filtered = text;
    const reasons = [];
    const lower = text.toLowerCase();

    for (const term of BLOCKED_TERMS) {
        if (lower.includes(term)) {
            reasons.push(`Filtered restricted phrase`);
            const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            filtered = filtered.replace(new RegExp(escaped, 'gi'), '***');
        }
    }

    // Excessive repeated characters spam normalization
    if (/(.)\1{14,}/.test(filtered)) {
        filtered = filtered.replace(/(.)\1{14,}/g, '$1$1$1$1$1');
        reasons.push('Collapsed excessive character repetition');
    }

    return { text: filtered, flagged: reasons.length > 0, reasons };
}

function checkRateLimit(userId, messageText = '') {
    const now = Date.now();
    const windowMs = config.rateLimitWindowMs;
    let entry = userMessageLog.get(userId);
    if (!entry) {
        entry = { timestamps: [], lastTexts: [] };
        userMessageLog.set(userId, entry);
    }

    entry.timestamps = entry.timestamps.filter(ts => now - ts < windowMs);
    if (entry.timestamps.length >= config.rateLimitMaxMessages) {
        return {
            allowed: false,
            reason: 'You are sending messages too quickly. Please slow down.'
        };
    }

    const normalized = String(messageText).trim().toLowerCase();
    if (normalized.length > 3) {
        entry.lastTexts.push({ text: normalized, ts: now });
        entry.lastTexts = entry.lastTexts.filter(item => now - item.ts < 20000);
        const dupCount = entry.lastTexts.filter(item => item.text === normalized).length;
        if (dupCount > config.spamDuplicateLimit) {
            return {
                allowed: false,
                reason: 'Duplicate spam detected. Please send varied messages.'
            };
        }
    }

    entry.timestamps.push(now);
    return { allowed: true };
}

function validateImagePayload(mediaData, mediaType) {
    if (!mediaData) return { valid: true, mediaData: null, mediaType: null };
    if (typeof mediaData !== 'string' || typeof mediaType !== 'string') {
        return { valid: false, error: 'Invalid image payload.' };
    }
    const normalizedType = mediaType.toLowerCase().trim();
    if (!ALLOWED_IMAGE_TYPES.has(normalizedType)) {
        return { valid: false, error: 'Only PNG, JPEG, WEBP, and GIF images are allowed.' };
    }
    const expectedPrefix = `data:${normalizedType};base64,`;
    if (!mediaData.startsWith(expectedPrefix) && !mediaData.startsWith('data:image/')) {
        return { valid: false, error: 'Malformed image data URL.' };
    }
    const commaIdx = mediaData.indexOf(',');
    if (commaIdx === -1) {
        return { valid: false, error: 'Malformed image encoding.' };
    }
    const base64Body = mediaData.slice(commaIdx + 1);
    const approxBytes = Math.floor((base64Body.length * 3) / 4);
    if (approxBytes > config.maxImageSizeBytes) {
        const maxMb = (config.maxImageSizeBytes / (1024 * 1024)).toFixed(1);
        return { valid: false, error: `Image exceeds the ${maxMb} MB limit.` };
    }
    return { valid: true, mediaData, mediaType: normalizedType };
}

function cleanupUser(userId) {
    userMessageLog.delete(userId);
}

module.exports = {
    sanitizeText,
    filterMessageText,
    checkRateLimit,
    validateImagePayload,
    cleanupUser
};
