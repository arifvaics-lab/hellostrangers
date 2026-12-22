const crypto = require('crypto');
require('dotenv').config();

function parseCsv(value, fallback = []) {
    if (!value || typeof value !== 'string') return fallback;
    return value.split(',').map(v => v.trim()).filter(Boolean);
}

const stunUrls = parseCsv(process.env.STUN_URLS, [
    'stun:stun.l.google.com:19302',
    'stun:stun1.l.google.com:19302',
    'stun:stun2.l.google.com:19302'
]);

const iceServers = stunUrls.map(url => ({ urls: url }));

const turnUrls = parseCsv(process.env.TURN_URLS, []);
if (turnUrls.length > 0 && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    iceServers.push({
        urls: turnUrls,
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL
    });
}

// Ephemeral fallback secrets generated at boot only for local dev.
// Production deployments MUST configure strong values via environment variables.
const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const adminJwtSecret = process.env.ADMIN_JWT_SECRET || crypto.randomBytes(32).toString('hex');
const adminPassword = process.env.ADMIN_PASSWORD || 'admin12345';

if (!process.env.ADMIN_PASSWORD && process.env.NODE_ENV === 'production') {
    throw new Error('ADMIN_PASSWORD must be set in production mode.');
}

module.exports = {
    port: parseInt(process.env.PORT, 10) || 3000,
    nodeEnv: process.env.NODE_ENV || 'development',
    corsOrigin: process.env.CORS_ORIGIN || '*',
    sessionSecret,
    adminUsername: process.env.ADMIN_USERNAME || 'admin',
    adminPassword,
    adminJwtSecret,
    databaseUrl: process.env.DATABASE_URL || '',
    databaseSsl: process.env.DATABASE_SSL === 'true',
    iceServers,
    maxMessageLength: parseInt(process.env.MAX_MESSAGE_LENGTH, 10) || 1200,
    maxImageSizeBytes: parseInt(process.env.MAX_IMAGE_SIZE_BYTES, 10) || 2 * 1024 * 1024,
    minAgeYears: parseInt(process.env.MIN_AGE_YEARS, 10) || 18,
    rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 10000,
    rateLimitMaxMessages: parseInt(process.env.RATE_LIMIT_MAX_MESSAGES, 10) || 12,
    spamDuplicateLimit: parseInt(process.env.SPAM_DUPLICATE_LIMIT, 10) || 3
};
