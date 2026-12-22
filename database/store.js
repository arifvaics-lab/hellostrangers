const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./../server/config');

const DEFAULT_SETTINGS = {
    maintenanceMode: false,
    allowTextChat: true,
    allowVoiceChat: true,
    allowVideoChat: true,
    allowPrivateMessages: true,
    allowImageUploads: false,
    requireAgeVerification: true,
    minAgeYears: config.minAgeYears,
    profanityFilterEnabled: true,
    announcement: ''
};

const ALIAS_POOL = [
    'Aurora', 'Blossom', 'Cipher', 'Drift', 'Echo', 'Fern', 'Glint', 'Harbor',
    'Indigo', 'Juniper', 'Kestrel', 'Lumen', 'Mist', 'Nova', 'Orbit', 'Pulse',
    'Quartz', 'Ripple', 'Solstice', 'Tide', 'Vesper', 'Willow', 'Zephyr', 'Cobalt'
];

const COLOR_POOL = [
    '#ec4899', '#8b5cf6', '#3b82f6', '#06b6d4', '#10b981', '#6366f1',
    '#a855f7', '#0ea5e9', '#14b8a6', '#f43f5e'
];

const ICON_POOL = ['🌸', '✦', '🌙', '🌊', '⚡', '🦋', '🌿', '💫', '🔮', '🎧'];

const ADMIN_OFFICIAL_ID = 'USER-000000';
const ADMIN_OFFICIAL_PROFILE = {
    userId: ADMIN_OFFICIAL_ID,
    displayAlias: 'HeyStrangersChat Official',
    avatarColor: '#1d9bf0',
    avatarIcon: '🛡️',
    isVerified: true
};

function hashToken(token) {
    return crypto.createHash('sha256').update(String(token) + config.sessionSecret).digest('hex');
}

function generateUserId() {
    const num = crypto.randomInt(100000, 999999);
    return `USER-${num}`;
}

function randomFrom(list) {
    return list[crypto.randomInt(0, list.length)];
}

function makeProfile() {
    return {
        displayAlias: randomFrom(ALIAS_POOL),
        avatarColor: randomFrom(COLOR_POOL),
        avatarIcon: randomFrom(ICON_POOL)
    };
}

class JsonStore {
    constructor(filePath) {
        this.filePath = filePath;
        this.data = {
            users: {},
            tokenIndex: {},
            blocks: {},          // blockerId -> [blockedId]
            privateMessages: [], // max 5000 recent messages kept on disk
            reports: [],
            settings: { ...DEFAULT_SETTINGS },
            counters: {
                total_matches: 0,
                total_messages: 0,
                total_calls: 0
            }
        };
        this.saveTimer = null;
    }

    async init() {
        const dir = path.dirname(this.filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        if (fs.existsSync(this.filePath)) {
            try {
                const raw = fs.readFileSync(this.filePath, 'utf8');
                const parsed = JSON.parse(raw);
                this.data = {
                    ...this.data,
                    ...parsed,
                    settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
                    counters: { ...this.data.counters, ...(parsed.counters || {}) }
                };
                // Reset online flags after server restart
                for (const uid of Object.keys(this.data.users)) {
                    this.data.users[uid].isOnline = false;
                }
            } catch (err) {
                console.error('[store] Failed to load JSON store, starting fresh:', err.message);
            }
        }
        await this.flush();
        await this.ensureOfficialAdmin();
    }

    async ensureOfficialAdmin() {
        if (!this.data.users[ADMIN_OFFICIAL_ID]) {
            const now = new Date().toISOString();
            this.data.users[ADMIN_OFFICIAL_ID] = {
                ...ADMIN_OFFICIAL_PROFILE,
                sessionTokenHash: hashToken('official-admin-reserved-' + config.sessionSecret),
                isOnline: true,
                lastSeen: now,
                ageVerified: true,
                birthYear: 1990,
                isBanned: false,
                banReason: null,
                bannedAt: null,
                createdAt: now,
                updatedAt: now
            };
            this.scheduleSave();
        }
    }

    scheduleSave() {
        if (this.saveTimer) return;
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.flush().catch(err => console.error('[store] Save error:', err.message));
        }, 250);
    }

    async flush() {
        const tmp = this.filePath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
        fs.renameSync(tmp, this.filePath);
    }

    async getOrCreateUserByToken(rawToken) {
        let token = typeof rawToken === 'string' && rawToken.length >= 24 && rawToken.length <= 128
            ? rawToken
            : null;
        if (token) {
            const tokenHash = hashToken(token);
            const existingId = this.data.tokenIndex[tokenHash];
            if (existingId && this.data.users[existingId]) {
                const user = this.data.users[existingId];
                user.updatedAt = new Date().toISOString();
                this.scheduleSave();
                return { user, token, isNew: false };
            }
        }

        token = crypto.randomBytes(32).toString('hex');
        const tokenHash = hashToken(token);
        let userId = generateUserId();
        let guard = 0;
        while (this.data.users[userId] && guard < 100) {
            userId = generateUserId();
            guard++;
        }
        const profile = makeProfile();
        const now = new Date().toISOString();
        const user = {
            userId,
            sessionTokenHash: tokenHash,
            displayAlias: profile.displayAlias,
            avatarColor: profile.avatarColor,
            avatarIcon: profile.avatarIcon,
            isOnline: false,
            lastSeen: now,
            ageVerified: false,
            birthYear: null,
            isBanned: false,
            banReason: null,
            bannedAt: null,
            createdAt: now,
            updatedAt: now
        };
        this.data.users[userId] = user;
        this.data.tokenIndex[tokenHash] = userId;
        this.scheduleSave();
        return { user, token, isNew: true };
    }

    async getUserById(userId) {
        if (!userId) return null;
        return this.data.users[String(userId).toUpperCase().trim()] || null;
    }

    async setUserOnline(userId, isOnline) {
        const user = this.data.users[userId];
        if (!user) return null;
        user.isOnline = Boolean(isOnline);
        user.lastSeen = new Date().toISOString();
        user.updatedAt = user.lastSeen;
        this.scheduleSave();
        return user;
    }

    async verifyUserAge(userId, birthYear) {
        const user = this.data.users[userId];
        if (!user) return null;
        user.ageVerified = true;
        user.birthYear = birthYear;
        user.updatedAt = new Date().toISOString();
        this.scheduleSave();
        return user;
    }

    async updateUserProfile(userId, updates) {
        const user = this.data.users[userId];
        if (!user) return null;
        if (typeof updates.displayAlias === 'string') {
            const cleaned = updates.displayAlias.trim().slice(0, 24);
            if (cleaned) user.displayAlias = cleaned;
        }
        if (typeof updates.avatarColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(updates.avatarColor)) {
            user.avatarColor = updates.avatarColor;
        }
        if (typeof updates.avatarIcon === 'string' && updates.avatarIcon.trim().length > 0 && updates.avatarIcon.length <= 4) {
            user.avatarIcon = updates.avatarIcon.trim();
        }
        user.updatedAt = new Date().toISOString();
        this.scheduleSave();
        return user;
    }

    async setUserBan(userId, isBanned, reason = null) {
        const user = this.data.users[userId];
        if (!user) return null;
        user.isBanned = Boolean(isBanned);
        user.banReason = isBanned ? (reason || 'Violation of community guidelines') : null;
        user.bannedAt = isBanned ? new Date().toISOString() : null;
        user.updatedAt = new Date().toISOString();
        this.scheduleSave();
        return user;
    }

    async listUsers({ onlineOnly = false, limit = 200 } = {}) {
        let list = Object.values(this.data.users);
        if (onlineOnly) list = list.filter(u => u.isOnline);
        list.sort((a, b) => new Date(b.lastSeen) - new Date(a.lastSeen));
        return list.slice(0, limit);
    }

    async addBlock(blockerId, blockedId) {
        if (!this.data.blocks[blockerId]) this.data.blocks[blockerId] = [];
        if (!this.data.blocks[blockerId].includes(blockedId)) {
            this.data.blocks[blockerId].push(blockedId);
            this.scheduleSave();
        }
        return this.data.blocks[blockerId];
    }

    async removeBlock(blockerId, blockedId) {
        if (!this.data.blocks[blockerId]) return [];
        this.data.blocks[blockerId] = this.data.blocks[blockerId].filter(id => id !== blockedId);
        this.scheduleSave();
        return this.data.blocks[blockerId];
    }

    async getBlockedIds(blockerId) {
        return [...(this.data.blocks[blockerId] || [])];
    }

    async isBlockedEitherWay(userA, userB) {
        const aBlocks = this.data.blocks[userA] || [];
        const bBlocks = this.data.blocks[userB] || [];
        return aBlocks.includes(userB) || bBlocks.includes(userA);
    }

    async savePrivateMessage(msg) {
        this.data.privateMessages.push(msg);
        if (this.data.privateMessages.length > 5000) {
            this.data.privateMessages = this.data.privateMessages.slice(-5000);
        }
        this.data.counters.total_messages = (this.data.counters.total_messages || 0) + 1;
        this.scheduleSave();
        return msg;
    }

    async getPrivateConversation(userA, userB, limit = 100) {
        return this.data.privateMessages
            .filter(m =>
                (m.senderId === userA && m.recipientId === userB) ||
                (m.senderId === userB && m.recipientId === userA)
            )
            .slice(-limit);
    }

    async getPrivateConversationsForUser(userId) {
        const map = new Map();
        for (let i = this.data.privateMessages.length - 1; i >= 0; i--) {
            const m = this.data.privateMessages[i];
            if (m.senderId !== userId && m.recipientId !== userId) continue;
            const peerId = m.senderId === userId ? m.recipientId : m.senderId;
            if (!map.has(peerId)) {
                map.set(peerId, {
                    peerId,
                    lastMessage: m,
                    unreadCount: 0
                });
            }
            if (m.recipientId === userId && m.status !== 'read') {
                map.get(peerId).unreadCount += 1;
            }
        }
        const results = [];
        for (const item of map.values()) {
            const peer = this.data.users[item.peerId];
            if (peer) {
                results.push({
                    peerId: peer.userId,
                    displayAlias: peer.displayAlias,
                    avatarColor: peer.avatarColor,
                    avatarIcon: peer.avatarIcon,
                    isOnline: peer.isOnline,
                    lastSeen: peer.lastSeen,
                    lastMessage: item.lastMessage,
                    unreadCount: item.unreadCount
                });
            }
        }
        return results;
    }

    async broadcastFromOfficialAdmin(body, targetUserId = null) {
        await this.ensureOfficialAdmin();
        const now = new Date().toISOString();
        const targets = targetUserId && targetUserId !== 'ALL'
            ? [targetUserId].filter(id => this.data.users[id] && id !== ADMIN_OFFICIAL_ID)
            : Object.keys(this.data.users).filter(id => id !== ADMIN_OFFICIAL_ID);

        const created = [];
        for (const uid of targets) {
            const msg = {
                id: `pm_${crypto.randomBytes(8).toString('hex')}`,
                senderId: ADMIN_OFFICIAL_ID,
                recipientId: uid,
                body,
                mediaData: null,
                mediaType: null,
                status: this.data.users[uid]?.isOnline ? 'delivered' : 'sent',
                createdAt: now
            };
            this.data.privateMessages.push(msg);
            created.push(msg);
        }
        if (this.data.privateMessages.length > 5000) {
            this.data.privateMessages = this.data.privateMessages.slice(-5000);
        }
        this.data.counters.total_messages = (this.data.counters.total_messages || 0) + created.length;
        this.scheduleSave();
        return created;
    }

    async markMessagesDelivered(recipientId) {
        let changed = 0;
        const senderIds = new Set();
        for (const m of this.data.privateMessages) {
            if (m.recipientId === recipientId && m.status === 'sent') {
                m.status = 'delivered';
                senderIds.add(m.senderId);
                changed++;
            }
        }
        if (changed > 0) this.scheduleSave();
        return Array.from(senderIds);
    }

    async markMessagesRead(readerId, senderId) {
        let changed = 0;
        for (const m of this.data.privateMessages) {
            if (m.senderId === senderId && m.recipientId === readerId && m.status !== 'read') {
                m.status = 'read';
                changed++;
            }
        }
        if (changed > 0) this.scheduleSave();
        return changed;
    }

    async createReport(report) {
        this.data.reports.unshift(report);
        if (this.data.reports.length > 2000) {
            this.data.reports = this.data.reports.slice(0, 2000);
        }
        this.scheduleSave();
        return report;
    }

    async listReports({ status = null, limit = 100 } = {}) {
        let list = this.data.reports;
        if (status && status !== 'all') {
            list = list.filter(r => r.status === status);
        }
        return list.slice(0, limit);
    }

    async updateReport(reportId, updates) {
        const report = this.data.reports.find(r => r.id === reportId);
        if (!report) return null;
        if (updates.status) report.status = updates.status;
        if (typeof updates.adminNote === 'string') report.adminNote = updates.adminNote;
        if (updates.status && updates.status !== 'pending') {
            report.resolvedAt = new Date().toISOString();
        }
        this.scheduleSave();
        return report;
    }

    async getSettings() {
        return { ...DEFAULT_SETTINGS, ...this.data.settings };
    }

    async updateSettings(partial) {
        this.data.settings = {
            ...DEFAULT_SETTINGS,
            ...this.data.settings,
            ...partial
        };
        this.scheduleSave();
        return this.data.settings;
    }

    async incrementCounter(key, amount = 1) {
        this.data.counters[key] = (this.data.counters[key] || 0) + amount;
        this.scheduleSave();
        return this.data.counters[key];
    }

    async getCounters() {
        return { ...this.data.counters };
    }
}

class PostgresStore {
    constructor(connectionString, ssl) {
        const { Pool } = require('pg');
        this.pool = new Pool({
            connectionString,
            ssl: ssl ? { rejectUnauthorized: false } : false
        });
    }

    async init() {
        const schemaPath = path.join(__dirname, 'schema.sql');
        const schema = fs.readFileSync(schemaPath, 'utf8');
        await this.pool.query(schema);
        await this.pool.query('UPDATE anonymous_users SET is_online = FALSE');
        await this.ensureOfficialAdmin();
    }

    async ensureOfficialAdmin() {
        await this.pool.query(
            `INSERT INTO anonymous_users (user_id, session_token_hash, display_alias, avatar_color, avatar_icon, is_online, age_verified)
             VALUES ($1, $2, $3, $4, $5, TRUE, TRUE)
             ON CONFLICT (user_id) DO UPDATE SET display_alias = $3, avatar_color = $4, avatar_icon = $5, is_online = TRUE`,
            [
                ADMIN_OFFICIAL_ID,
                hashToken('official-admin-reserved-' + config.sessionSecret),
                ADMIN_OFFICIAL_PROFILE.displayAlias,
                ADMIN_OFFICIAL_PROFILE.avatarColor,
                ADMIN_OFFICIAL_PROFILE.avatarIcon
            ]
        );
    }

    mapUser(row) {
        if (!row) return null;
        return {
            userId: row.user_id,
            sessionTokenHash: row.session_token_hash,
            displayAlias: row.display_alias,
            avatarColor: row.avatar_color,
            avatarIcon: row.avatar_icon,
            isOnline: row.is_online,
            lastSeen: row.last_seen instanceof Date ? row.last_seen.toISOString() : row.last_seen,
            ageVerified: row.age_verified,
            birthYear: row.birth_year,
            isBanned: row.is_banned,
            banReason: row.ban_reason,
            bannedAt: row.banned_at instanceof Date ? row.banned_at.toISOString() : row.banned_at,
            createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
            updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
        };
    }

    async getOrCreateUserByToken(rawToken) {
        let token = typeof rawToken === 'string' && rawToken.length >= 24 && rawToken.length <= 128
            ? rawToken
            : null;
        if (token) {
            const tokenHash = hashToken(token);
            const res = await this.pool.query(
                'SELECT * FROM anonymous_users WHERE session_token_hash = $1 LIMIT 1',
                [tokenHash]
            );
            if (res.rows[0]) {
                return { user: this.mapUser(res.rows[0]), token, isNew: false };
            }
        }
        token = crypto.randomBytes(32).toString('hex');
        const tokenHash = hashToken(token);
        const profile = makeProfile();
        for (let i = 0; i < 20; i++) {
            const userId = generateUserId();
            try {
                const res = await this.pool.query(
                    `INSERT INTO anonymous_users
                     (user_id, session_token_hash, display_alias, avatar_color, avatar_icon)
                     VALUES ($1, $2, $3, $4, $5)
                     RETURNING *`,
                    [userId, tokenHash, profile.displayAlias, profile.avatarColor, profile.avatarIcon]
                );
                return { user: this.mapUser(res.rows[0]), token, isNew: true };
            } catch (err) {
                if (err.code !== '23505') throw err;
            }
        }
        throw new Error('Could not generate unique anonymous user ID.');
    }

    async getUserById(userId) {
        if (!userId) return null;
        const res = await this.pool.query(
            'SELECT * FROM anonymous_users WHERE user_id = $1 LIMIT 1',
            [String(userId).toUpperCase().trim()]
        );
        return this.mapUser(res.rows[0]);
    }

    async setUserOnline(userId, isOnline) {
        const res = await this.pool.query(
            'UPDATE anonymous_users SET is_online = $2, last_seen = NOW(), updated_at = NOW() WHERE user_id = $1 RETURNING *',
            [userId, Boolean(isOnline)]
        );
        return this.mapUser(res.rows[0]);
    }

    async verifyUserAge(userId, birthYear) {
        const res = await this.pool.query(
            'UPDATE anonymous_users SET age_verified = TRUE, birth_year = $2, updated_at = NOW() WHERE user_id = $1 RETURNING *',
            [userId, birthYear]
        );
        return this.mapUser(res.rows[0]);
    }

    async updateUserProfile(userId, updates) {
        const current = await this.getUserById(userId);
        if (!current) return null;
        const displayAlias = typeof updates.displayAlias === 'string' && updates.displayAlias.trim()
            ? updates.displayAlias.trim().slice(0, 24)
            : current.displayAlias;
        const avatarColor = typeof updates.avatarColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(updates.avatarColor)
            ? updates.avatarColor
            : current.avatarColor;
        const avatarIcon = typeof updates.avatarIcon === 'string' && updates.avatarIcon.trim() && updates.avatarIcon.length <= 4
            ? updates.avatarIcon.trim()
            : current.avatarIcon;
        const res = await this.pool.query(
            `UPDATE anonymous_users SET display_alias = $2, avatar_color = $3, avatar_icon = $4, updated_at = NOW()
             WHERE user_id = $1 RETURNING *`,
            [userId, displayAlias, avatarColor, avatarIcon]
        );
        return this.mapUser(res.rows[0]);
    }

    async setUserBan(userId, isBanned, reason = null) {
        const res = await this.pool.query(
            `UPDATE anonymous_users
             SET is_banned = $2,
                 ban_reason = $3,
                 banned_at = CASE WHEN $2 THEN NOW() ELSE NULL END,
                 updated_at = NOW()
             WHERE user_id = $1 RETURNING *`,
            [userId, Boolean(isBanned), isBanned ? (reason || 'Violation of community guidelines') : null]
        );
        return this.mapUser(res.rows[0]);
    }

    async listUsers({ onlineOnly = false, limit = 200 } = {}) {
        const res = onlineOnly
            ? await this.pool.query('SELECT * FROM anonymous_users WHERE is_online = TRUE ORDER BY last_seen DESC LIMIT $1', [limit])
            : await this.pool.query('SELECT * FROM anonymous_users ORDER BY last_seen DESC LIMIT $1', [limit]);
        return res.rows.map(r => this.mapUser(r));
    }

    async addBlock(blockerId, blockedId) {
        await this.pool.query(
            'INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [blockerId, blockedId]
        );
        return this.getBlockedIds(blockerId);
    }

    async removeBlock(blockerId, blockedId) {
        await this.pool.query('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [blockerId, blockedId]);
        return this.getBlockedIds(blockerId);
    }

    async getBlockedIds(blockerId) {
        const res = await this.pool.query('SELECT blocked_id FROM blocks WHERE blocker_id = $1', [blockerId]);
        return res.rows.map(r => r.blocked_id);
    }

    async isBlockedEitherWay(userA, userB) {
        const res = await this.pool.query(
            'SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1',
            [userA, userB]
        );
        return res.rows.length > 0;
    }

    async savePrivateMessage(msg) {
        await this.pool.query(
            `INSERT INTO private_messages (id, sender_id, recipient_id, body, media_data, media_type, status, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [msg.id, msg.senderId, msg.recipientId, msg.body || null, msg.mediaData || null, msg.mediaType || null, msg.status || 'sent', msg.createdAt]
        );
        await this.incrementCounter('total_messages', 1);
        return msg;
    }

    async getPrivateConversation(userA, userB, limit = 100) {
        const res = await this.pool.query(
            `SELECT * FROM (
                SELECT * FROM private_messages
                WHERE (sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1)
                ORDER BY created_at DESC LIMIT $3
             ) sub ORDER BY created_at ASC`,
            [userA, userB, limit]
        );
        return res.rows.map(r => ({
            id: r.id,
            senderId: r.sender_id,
            recipientId: r.recipient_id,
            body: r.body || '',
            mediaData: r.media_data || null,
            mediaType: r.media_type || null,
            status: r.status,
            createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at
        }));
    }

    async getPrivateConversationsForUser(userId) {
        const res = await this.pool.query(
            `SELECT DISTINCT ON (peer_id)
                peer_id, id, sender_id, recipient_id, body, media_type, status, created_at
             FROM (
                SELECT *, CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END AS peer_id
                FROM private_messages
                WHERE sender_id = $1 OR recipient_id = $1
             ) sub
             ORDER BY peer_id, created_at DESC`,
            [userId]
        );
        const results = [];
        for (const row of res.rows) {
            const peer = await this.getUserById(row.peer_id);
            if (!peer) continue;
            const unreadRes = await this.pool.query(
                "SELECT COUNT(*)::int AS cnt FROM private_messages WHERE sender_id = $1 AND recipient_id = $2 AND status <> 'read'",
                [row.peer_id, userId]
            );
            results.push({
                peerId: peer.userId,
                displayAlias: peer.displayAlias,
                avatarColor: peer.avatarColor,
                avatarIcon: peer.avatarIcon,
                isOnline: peer.isOnline,
                lastSeen: peer.lastSeen,
                lastMessage: {
                    id: row.id,
                    senderId: row.sender_id,
                    recipientId: row.recipient_id,
                    body: row.body || '',
                    mediaType: row.media_type || null,
                    status: row.status,
                    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
                },
                unreadCount: unreadRes.rows[0]?.cnt || 0
            });
        }
        results.sort((a, b) => new Date(b.lastMessage.createdAt) - new Date(a.lastMessage.createdAt));
        return results;
    }

    async broadcastFromOfficialAdmin(body, targetUserId = null) {
        await this.ensureOfficialAdmin();
        const usersRes = targetUserId && targetUserId !== 'ALL'
            ? await this.pool.query('SELECT user_id, is_online FROM anonymous_users WHERE user_id = $1 AND user_id <> $2', [targetUserId, ADMIN_OFFICIAL_ID])
            : await this.pool.query('SELECT user_id, is_online FROM anonymous_users WHERE user_id <> $1 ORDER BY last_seen DESC LIMIT 1000', [ADMIN_OFFICIAL_ID]);

        const now = new Date().toISOString();
        const created = [];
        for (const row of usersRes.rows) {
            const msg = {
                id: `pm_${crypto.randomBytes(8).toString('hex')}`,
                senderId: ADMIN_OFFICIAL_ID,
                recipientId: row.user_id,
                body,
                mediaData: null,
                mediaType: null,
                status: row.is_online ? 'delivered' : 'sent',
                createdAt: now
            };
            await this.pool.query(
                `INSERT INTO private_messages (id, sender_id, recipient_id, body, status, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [msg.id, msg.senderId, msg.recipientId, msg.body, msg.status, msg.createdAt]
            );
            created.push(msg);
        }
        if (created.length > 0) {
            await this.incrementCounter('total_messages', created.length);
        }
        return created;
    }

    async markMessagesDelivered(recipientId) {
        const res = await this.pool.query(
            "UPDATE private_messages SET status = 'delivered' WHERE recipient_id = $1 AND status = 'sent' RETURNING sender_id",
            [recipientId]
        );
        return Array.from(new Set(res.rows.map(r => r.sender_id)));
    }

    async markMessagesRead(readerId, senderId) {
        const res = await this.pool.query(
            "UPDATE private_messages SET status = 'read' WHERE sender_id = $1 AND recipient_id = $2 AND status <> 'read'",
            [senderId, readerId]
        );
        return res.rowCount;
    }

    async createReport(report) {
        await this.pool.query(
            `INSERT INTO reports (id, reporter_id, reported_id, context, reason, details, message_excerpt, status, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [report.id, report.reporterId, report.reportedId, report.context, report.reason, report.details || '', report.messageExcerpt || '', report.status || 'pending', report.createdAt]
        );
        return report;
    }

    async listReports({ status = null, limit = 100 } = {}) {
        const res = status && status !== 'all'
            ? await this.pool.query('SELECT * FROM reports WHERE status = $1 ORDER BY created_at DESC LIMIT $2', [status, limit])
            : await this.pool.query('SELECT * FROM reports ORDER BY created_at DESC LIMIT $1', [limit]);
        return res.rows.map(r => ({
            id: r.id,
            reporterId: r.reporter_id,
            reportedId: r.reported_id,
            context: r.context,
            reason: r.reason,
            details: r.details || '',
            messageExcerpt: r.message_excerpt || '',
            status: r.status,
            adminNote: r.admin_note || '',
            createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
            resolvedAt: r.resolved_at instanceof Date ? r.resolved_at.toISOString() : r.resolved_at
        }));
    }

    async updateReport(reportId, updates) {
        const res = await this.pool.query(
            `UPDATE reports
             SET status = COALESCE($2, status),
                 admin_note = COALESCE($3, admin_note),
                 resolved_at = CASE WHEN $2 IS NOT NULL AND $2 <> 'pending' THEN NOW() ELSE resolved_at END
             WHERE id = $1 RETURNING *`,
            [reportId, updates.status || null, typeof updates.adminNote === 'string' ? updates.adminNote : null]
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
            id: r.id,
            reporterId: r.reporter_id,
            reportedId: r.reported_id,
            context: r.context,
            reason: r.reason,
            details: r.details || '',
            messageExcerpt: r.message_excerpt || '',
            status: r.status,
            adminNote: r.admin_note || '',
            createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
            resolvedAt: r.resolved_at instanceof Date ? r.resolved_at.toISOString() : r.resolved_at
        };
    }

    async getSettings() {
        const res = await this.pool.query("SELECT value_json FROM platform_settings WHERE key = 'general' LIMIT 1");
        return { ...DEFAULT_SETTINGS, ...(res.rows[0]?.value_json || {}) };
    }

    async updateSettings(partial) {
        const next = { ...(await this.getSettings()), ...partial };
        await this.pool.query(
            `INSERT INTO platform_settings (key, value_json, updated_at)
             VALUES ('general', $1::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET value_json = $1::jsonb, updated_at = NOW()`,
            [JSON.stringify(next)]
        );
        return next;
    }

    async incrementCounter(key, amount = 1) {
        const res = await this.pool.query(
            `INSERT INTO stats_counters (key, value, updated_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (key) DO UPDATE SET value = stats_counters.value + $2, updated_at = NOW()
             RETURNING value`,
            [key, amount]
        );
        return Number(res.rows[0]?.value || 0);
    }

    async getCounters() {
        const res = await this.pool.query('SELECT key, value FROM stats_counters');
        const out = { total_matches: 0, total_messages: 0, total_calls: 0 };
        for (const r of res.rows) {
            out[r.key] = Number(r.value);
        }
        return out;
    }
}

function createStore() {
    if (config.databaseUrl) {
        console.log('[store] Using PostgreSQL backend.');
        return { type: 'postgres', store: new PostgresStore(config.databaseUrl, config.databaseSsl) };
    }
    const filePath = path.join(__dirname, '..', 'data', 'db.json');
    console.log('[store] Using persistent local JSON store at', filePath);
    return { type: 'json', store: new JsonStore(filePath) };
}

module.exports = { createStore, DEFAULT_SETTINGS, hashToken, ADMIN_OFFICIAL_ID, ADMIN_OFFICIAL_PROFILE };
