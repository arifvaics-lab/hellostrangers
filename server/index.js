const path = require('path');
const http = require('http');
const crypto = require('crypto');
const os = require('os');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { Server } = require('socket.io');

const config = require('./config');
const { createStore, hashToken, ADMIN_OFFICIAL_ID, ADMIN_OFFICIAL_PROFILE } = require('../database/store');
const { Matchmaker } = require('./matchmaking');
const {
    sanitizeText,
    filterMessageText,
    checkRateLimit,
    validateImagePayload,
    cleanupUser
} = require('./moderation');

const { type: storeType, store } = createStore();
const matchmaker = new Matchmaker(store);

// Admin password hash computed at startup
const adminPasswordHash = bcrypt.hashSync(config.adminPassword, 10);

// Live socket tracking (never exposed with IP addresses)
const onlineUsers = new Map(); // userId -> { sockets: Set<string>, connectedAt: string }
const socketToUser = new Map(); // socketId -> userId
const serverStartedAt = new Date();

function publicUser(user) {
    if (!user) return null;
    const isAdmin = user.userId === ADMIN_OFFICIAL_ID;
    const live = isAdmin || onlineUsers.has(user.userId);
    return {
        userId: user.userId,
        displayAlias: user.displayAlias,
        avatarColor: user.avatarColor,
        avatarIcon: user.avatarIcon,
        isVerified: isAdmin,
        isOnline: live,
        lastSeen: live ? new Date().toISOString() : user.lastSeen
    };
}

function selfUser(user) {
    if (!user) return null;
    return {
        ...publicUser(user),
        ageVerified: Boolean(user.ageVerified),
        isBanned: Boolean(user.isBanned),
        banReason: user.banReason || null,
        createdAt: user.createdAt
    };
}

function emitToUser(io, userId, event, payload) {
    const entry = onlineUsers.get(userId);
    if (!entry) return false;
    for (const sid of entry.sockets) {
        io.to(sid).emit(event, payload);
    }
    return entry.sockets.size > 0;
}

function broadcastOnlineStats(io) {
    io.emit('stats:online', {
        onlineUsers: onlineUsers.size,
        ...matchmaker.getStats()
    });
}

function extractBearer(req) {
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) return header.slice(7).trim();
    return req.headers['x-session-token'] || '';
}

async function resolveSessionUser(req) {
    const rawToken = extractBearer(req);
    if (!rawToken || rawToken.length < 24) return null;
    const { user, isNew } = await store.getOrCreateUserByToken(rawToken);
    if (isNew) return null; // Do not silently mint inside protected user routes
    return user;
}

async function requireUser(req, res, next) {
    try {
        const user = await resolveSessionUser(req);
        if (!user) return res.status(401).json({ error: 'Valid anonymous session required.' });
        if (user.isBanned) {
            return res.status(403).json({
                error: 'This session has been suspended.',
                reason: user.banReason || 'Violation of community guidelines.'
            });
        }
        req.anonUser = user;
        next();
    } catch (err) {
        next(err);
    }
}

function requireAdmin(req, res, next) {
    const token = extractBearer(req);
    if (!token) return res.status(401).json({ error: 'Admin authentication required.' });
    try {
        const payload = jwt.verify(token, config.adminJwtSecret);
        if (!payload || payload.role !== 'admin') {
            return res.status(403).json({ error: 'Forbidden.' });
        }
        req.admin = payload;
        next();
    } catch {
        return res.status(401).json({ error: 'Invalid or expired admin token.' });
    }
}

async function createApp() {
    await store.init();

    const app = express();
    const server = http.createServer(app);
    const io = new Server(server, {
        cors: {
            origin: config.corsOrigin,
            methods: ['GET', 'POST']
        },
        maxHttpBufferSize: Math.max(config.maxImageSizeBytes * 2, 5 * 1024 * 1024)
    });

    app.use(helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'"],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
                fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
                imgSrc: ["'self'", 'data:', 'blob:'],
                mediaSrc: ["'self'", 'blob:', 'mediastream:'],
                connectSrc: ["'self'", 'ws:', 'wss:']
            }
        },
        crossOriginEmbedderPolicy: false
    }));
    app.use(cors({ origin: config.corsOrigin }));
    app.use(express.json({ limit: '4mb' }));

    // Serve static frontend
    const publicDir = path.join(__dirname, '..', 'public');
    app.use(express.static(publicDir));

    // ---------------- Public Config & Health ----------------
    app.get('/api/health', (req, res) => {
        res.json({
            status: 'ok',
            uptimeSeconds: Math.floor((Date.now() - serverStartedAt.getTime()) / 1000),
            onlineUsers: onlineUsers.size,
            store: storeType
        });
    });

    app.get('/api/config', async (req, res) => {
        const settings = await store.getSettings();
        res.json({
            iceServers: config.iceServers,
            maxMessageLength: config.maxMessageLength,
            maxImageSizeBytes: config.maxImageSizeBytes,
            onlineUsers: onlineUsers.size,
            settings: {
                maintenanceMode: settings.maintenanceMode,
                allowTextChat: settings.allowTextChat,
                allowVoiceChat: settings.allowVoiceChat,
                allowVideoChat: settings.allowVideoChat,
                allowPrivateMessages: settings.allowPrivateMessages,
                allowImageUploads: settings.allowImageUploads,
                requireAgeVerification: settings.requireAgeVerification,
                minAgeYears: settings.minAgeYears,
                announcement: settings.announcement || ''
            }
        });
    });

    // ---------------- Anonymous Session API ----------------
    app.post('/api/session', async (req, res, next) => {
        try {
            const incomingToken = req.body?.sessionToken || extractBearer(req) || null;
            const { user, token, isNew } = await store.getOrCreateUserByToken(incomingToken);
            const blockedIds = await store.getBlockedIds(user.userId);
            res.json({
                sessionToken: token,
                isNew,
                user: selfUser(user),
                blockedIds
            });
        } catch (err) {
            next(err);
        }
    });

    app.post('/api/verify-age', requireUser, async (req, res, next) => {
        try {
            const settings = await store.getSettings();
            const minAge = Number(settings.minAgeYears) || config.minAgeYears;
            const birthYear = parseInt(req.body?.birthYear, 10);
            const confirmedTerms = Boolean(req.body?.confirmedTerms);
            const confirmedAge = Boolean(req.body?.confirmedAge);
            const currentYear = new Date().getFullYear();

            if (!confirmedAge || !confirmedTerms) {
                return res.status(400).json({ error: 'Please confirm you are 18+ and agree to the rules.' });
            }
            if (req.body?.birthYear !== undefined && req.body?.birthYear !== '') {
                if (!Number.isInteger(birthYear) || birthYear < 1900 || birthYear > currentYear) {
                    return res.status(400).json({ error: 'Please enter a valid 4-digit birth year.' });
                }
                if (currentYear - birthYear < minAge) {
                    return res.status(403).json({
                        error: `You must be at least ${minAge} years old to use this platform.`
                    });
                }
            }
            const updated = await store.verifyUserAge(req.anonUser.userId, Number.isInteger(birthYear) ? birthYear : null);
            res.json({ user: selfUser(updated) });
        } catch (err) {
            next(err);
        }
    });

    app.patch('/api/profile', requireUser, async (req, res, next) => {
        try {
            const updates = {};
            if (typeof req.body?.displayAlias === 'string') {
                updates.displayAlias = sanitizeText(req.body.displayAlias, 24);
            }
            if (typeof req.body?.avatarColor === 'string') {
                updates.avatarColor = req.body.avatarColor;
            }
            if (typeof req.body?.avatarIcon === 'string') {
                updates.avatarIcon = req.body.avatarIcon;
            }
            const updated = await store.updateUserProfile(req.anonUser.userId, updates);
            res.json({ user: selfUser(updated) });
        } catch (err) {
            next(err);
        }
    });

    // ---------------- User Search & Presence ----------------
    app.get('/api/users/:userId', requireUser, async (req, res, next) => {
        try {
            const targetId = sanitizeText(req.params.userId, 20).toUpperCase();
            if (!/^USER-\d{6}$/.test(targetId)) {
                return res.status(400).json({ error: 'Invalid Anonymous ID format. Expected USER-123456.' });
            }
            const target = await store.getUserById(targetId);
            if (!target) {
                return res.status(404).json({ error: 'No anonymous user found with that ID.' });
            }
            const isBlocked = await store.isBlockedEitherWay(req.anonUser.userId, targetId);
            res.json({
                user: publicUser(target),
                isBlocked
            });
        } catch (err) {
            next(err);
        }
    });

    // ---------------- Blocks API ----------------
    app.get('/api/blocks', requireUser, async (req, res, next) => {
        try {
            const ids = await store.getBlockedIds(req.anonUser.userId);
            res.json({ blockedIds: ids });
        } catch (err) {
            next(err);
        }
    });

    app.post('/api/blocks', requireUser, async (req, res, next) => {
        try {
            const blockedId = sanitizeText(req.body?.userId, 20).toUpperCase();
            if (!/^USER-\d{6}$/.test(blockedId) || blockedId === req.anonUser.userId) {
                return res.status(400).json({ error: 'Invalid user ID to block.' });
            }
            const blockedIds = await store.addBlock(req.anonUser.userId, blockedId);
            // Immediately sever active room if paired with blocked user
            const room = matchmaker.getRoomForUser(req.anonUser.userId);
            if (room && room.users.includes(blockedId)) {
                matchmaker.leaveRoom(req.anonUser.userId);
                emitToUser(io, blockedId, 'match:partner-left', {
                    roomId: room.id,
                    reason: 'disconnected'
                });
                emitToUser(io, req.anonUser.userId, 'match:left', { roomId: room.id });
            }
            res.json({ blockedIds });
        } catch (err) {
            next(err);
        }
    });

    app.delete('/api/blocks/:blockedId', requireUser, async (req, res, next) => {
        try {
            const blockedId = sanitizeText(req.params.blockedId, 20).toUpperCase();
            const blockedIds = await store.removeBlock(req.anonUser.userId, blockedId);
            res.json({ blockedIds });
        } catch (err) {
            next(err);
        }
    });

    // ---------------- Private Messages API ----------------
    app.get('/api/messages/conversations', requireUser, async (req, res, next) => {
        try {
            const conversations = await store.getPrivateConversationsForUser(req.anonUser.userId);
            const enriched = conversations.map(c => ({
                ...c,
                isVerified: c.peerId === ADMIN_OFFICIAL_ID,
                isOnline: c.peerId === ADMIN_OFFICIAL_ID || onlineUsers.has(c.peerId)
            }));
            res.json({ conversations: enriched });
        } catch (err) {
            next(err);
        }
    });

    app.get('/api/messages/:peerId', requireUser, async (req, res, next) => {
        try {
            const peerId = sanitizeText(req.params.peerId, 20).toUpperCase();
            if (!/^USER-\d{6}$/.test(peerId)) {
                return res.status(400).json({ error: 'Invalid user ID.' });
            }
            const peer = await store.getUserById(peerId);
            if (!peer) {
                return res.status(404).json({ error: 'User not found.' });
            }
            const messages = await store.getPrivateConversation(req.anonUser.userId, peerId, 100);
            const isBlocked = await store.isBlockedEitherWay(req.anonUser.userId, peerId);
            await store.markMessagesRead(req.anonUser.userId, peerId);
            emitToUser(io, peerId, 'pm:read', { readerId: req.anonUser.userId });
            res.json({
                peer: publicUser(peer),
                isBlocked,
                messages
            });
        } catch (err) {
            next(err);
        }
    });

    // ---------------- Reports API ----------------
    app.post('/api/reports', requireUser, async (req, res, next) => {
        try {
            const reportedId = sanitizeText(req.body?.reportedId, 20).toUpperCase();
            const context = sanitizeText(req.body?.context || 'random_chat', 32);
            const reason = sanitizeText(req.body?.reason || 'Inappropriate behavior', 120);
            const details = sanitizeText(req.body?.details || '', 600);
            const messageExcerpt = sanitizeText(req.body?.messageExcerpt || '', 300);

            if (!/^USER-\d{6}$/.test(reportedId)) {
                return res.status(400).json({ error: 'Valid reported user ID is required.' });
            }
            if (reportedId === req.anonUser.userId) {
                return res.status(400).json({ error: 'You cannot report yourself.' });
            }

            const report = {
                id: `rpt_${crypto.randomBytes(8).toString('hex')}`,
                reporterId: req.anonUser.userId,
                reportedId,
                context,
                reason,
                details,
                messageExcerpt,
                status: 'pending',
                adminNote: '',
                createdAt: new Date().toISOString(),
                resolvedAt: null
            };
            await store.createReport(report);

            if (req.body?.alsoBlock) {
                await store.addBlock(req.anonUser.userId, reportedId);
                const room = matchmaker.getRoomForUser(req.anonUser.userId);
                if (room && room.users.includes(blockedIdOr(reportedId))) {
                    matchmaker.leaveRoom(req.anonUser.userId);
                    emitToUser(io, reportedId, 'match:partner-left', { roomId: room.id, reason: 'disconnected' });
                }
            }
            res.status(201).json({ reportId: report.id, status: report.status });
        } catch (err) {
            next(err);
        }
    });

    function blockedIdOr(id) { return id; }

    // ---------------- Admin Authentication ----------------
    app.post('/api/admin/login', async (req, res) => {
        const username = String(req.body?.username || '').trim();
        const password = String(req.body?.password || '');

        if (username !== config.adminUsername) {
            return res.status(401).json({ error: 'Invalid admin credentials.' });
        }
        const ok = await bcrypt.compare(password, adminPasswordHash);
        if (!ok) {
            return res.status(401).json({ error: 'Invalid admin credentials.' });
        }
        const token = jwt.sign(
            { role: 'admin', username },
            config.adminJwtSecret,
            { expiresIn: '12h' }
        );
        res.json({ token, username });
    });

    // ---------------- Protected Admin Endpoints ----------------
    app.get('/api/admin/overview', requireAdmin, async (req, res, next) => {
        try {
            const counters = await store.getCounters();
            const reports = await store.listReports({ status: 'pending', limit: 500 });
            const allUsers = await store.listUsers({ limit: 500 });
            const matchStats = matchmaker.getStats();
            const settings = await store.getSettings();
            res.json({
                onlineUsers: onlineUsers.size,
                totalUsers: allUsers.length,
                bannedUsers: allUsers.filter(u => u.isBanned).length,
                pendingReports: reports.length,
                ...matchStats,
                totalMatches: counters.total_matches || 0,
                totalMessages: counters.total_messages || 0,
                totalCalls: counters.total_calls || 0,
                settings
            });
        } catch (err) {
            next(err);
        }
    });

    app.get('/api/admin/sessions', requireAdmin, async (req, res, next) => {
        try {
            const onlineOnly = req.query.online === 'true';
            const users = await store.listUsers({ onlineOnly, limit: 200 });
            const activeRooms = matchmaker.listActiveRooms();
            const sessionRows = users.map(u => {
                const room = matchmaker.getRoomForUser(u.userId);
                return {
                    userId: u.userId,
                    displayAlias: u.displayAlias,
                    avatarColor: u.avatarColor,
                    isOnline: onlineUsers.has(u.userId),
                    ageVerified: Boolean(u.ageVerified),
                    isBanned: Boolean(u.isBanned),
                    banReason: u.banReason || '',
                    lastSeen: u.lastSeen,
                    createdAt: u.createdAt,
                    activeRoomMode: room ? room.mode : null,
                    activeQueueMode: matchmaker.userQueue.get(u.userId) || null
                };
            }).sort((a, b) => Number(b.isOnline) - Number(a.isOnline));
            res.json({ sessions: sessionRows, activeRooms });
        } catch (err) {
            next(err);
        }
    });

    app.get('/api/admin/reports', requireAdmin, async (req, res, next) => {
        try {
            const status = req.query.status || 'all';
            const reports = await store.listReports({ status, limit: 200 });
            res.json({ reports });
        } catch (err) {
            next(err);
        }
    });

    app.patch('/api/admin/reports/:reportId', requireAdmin, async (req, res, next) => {
        try {
            const allowedStatuses = new Set(['pending', 'reviewed', 'dismissed', 'action_taken']);
            const status = allowedStatuses.has(req.body?.status) ? req.body.status : null;
            const adminNote = typeof req.body?.adminNote === 'string'
                ? sanitizeText(req.body.adminNote, 500)
                : undefined;
            const updated = await store.updateReport(req.params.reportId, { status, adminNote });
            if (!updated) return res.status(404).json({ error: 'Report not found.' });
            res.json({ report: updated });
        } catch (err) {
            next(err);
        }
    });

    app.post('/api/admin/users/:userId/ban', requireAdmin, async (req, res, next) => {
        try {
            const userId = sanitizeText(req.params.userId, 20).toUpperCase();
            const reason = sanitizeText(req.body?.reason || 'Abusive behavior detected by moderator.', 200);
            const updated = await store.setUserBan(userId, true, reason);
            if (!updated) return res.status(404).json({ error: 'User not found.' });

            // Kick immediately from queues, rooms, and live sockets
            matchmaker.leaveQueues(userId);
            const left = matchmaker.leaveRoom(userId);
            if (left && left.partnerId) {
                emitToUser(io, left.partnerId, 'match:partner-left', {
                    roomId: left.room.id,
                    reason: 'disconnected'
                });
            }
            const entry = onlineUsers.get(userId);
            if (entry) {
                for (const sid of entry.sockets) {
                    const sock = io.sockets.sockets.get(sid);
                    if (sock) {
                        sock.emit('session:banned', { reason });
                        sock.disconnect(true);
                    }
                }
            }
            broadcastOnlineStats(io);
            res.json({ user: selfUser(updated) });
        } catch (err) {
            next(err);
        }
    });

    app.delete('/api/admin/users/:userId/ban', requireAdmin, async (req, res, next) => {
        try {
            const userId = sanitizeText(req.params.userId, 20).toUpperCase();
            const updated = await store.setUserBan(userId, false, null);
            if (!updated) return res.status(404).json({ error: 'User not found.' });
            res.json({ user: selfUser(updated) });
        } catch (err) {
            next(err);
        }
    });

    app.get('/api/admin/settings', requireAdmin, async (req, res, next) => {
        try {
            res.json({ settings: await store.getSettings() });
        } catch (err) {
            next(err);
        }
    });

    app.put('/api/admin/settings', requireAdmin, async (req, res, next) => {
        try {
            const incoming = req.body || {};
            const sanitized = {};
            const boolKeys = [
                'maintenanceMode', 'allowTextChat', 'allowVoiceChat', 'allowVideoChat',
                'allowPrivateMessages', 'allowImageUploads', 'requireAgeVerification',
                'profanityFilterEnabled'
            ];
            for (const key of boolKeys) {
                if (typeof incoming[key] === 'boolean') sanitized[key] = incoming[key];
            }
            if (incoming.minAgeYears !== undefined) {
                const age = parseInt(incoming.minAgeYears, 10);
                if (age >= 13 && age <= 25) sanitized.minAgeYears = age;
            }
            if (typeof incoming.announcement === 'string') {
                sanitized.announcement = sanitizeText(incoming.announcement, 240);
            }
            const settings = await store.updateSettings(sanitized);
            io.emit('platform:settings', settings);
            res.json({ settings });
        } catch (err) {
            next(err);
        }
    });

    app.post('/api/admin/broadcast', requireAdmin, async (req, res, next) => {
        try {
            const body = sanitizeText(req.body?.body || '', config.maxMessageLength);
            const targetUserId = req.body?.targetUserId
                ? sanitizeText(req.body.targetUserId, 20).toUpperCase()
                : 'ALL';
            if (!body) {
                return res.status(400).json({ error: 'Broadcast message cannot be empty.' });
            }
            const created = await store.broadcastFromOfficialAdmin(body, targetUserId);
            const senderProfile = {
                ...ADMIN_OFFICIAL_PROFILE,
                isOnline: true,
                lastSeen: new Date().toISOString()
            };
            for (const msg of created) {
                emitToUser(io, msg.recipientId, 'pm:receive', {
                    message: msg,
                    sender: senderProfile
                });
            }
            res.json({ sentCount: created.length });
        } catch (err) {
            next(err);
        }
    });

    app.get('/api/admin/health', requireAdmin, (req, res) => {
        const mem = process.memoryUsage();
        res.json({
            status: 'healthy',
            nodeVersion: process.version,
            platform: `${os.platform()} ${os.release()}`,
            storeBackend: storeType,
            uptimeSeconds: Math.floor((Date.now() - serverStartedAt.getTime()) / 1000),
            memoryRssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
            memoryHeapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
            memoryHeapTotalMb: Number((mem.heapTotal / (1024 * 1024)).toFixed(1)),
            loadAvg: os.loadavg(),
            cpuCount: os.cpus().length,
            connectedSockets: io.sockets.sockets.size,
            onlineUsers: onlineUsers.size,
            activeRooms: matchmaker.rooms.size,
            timestamp: new Date().toISOString()
        });
    });

    // Friendly page routes
    app.get('/admin', (req, res) => {
        res.sendFile(path.join(publicDir, 'admin.html'));
    });

    app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api/')) return next();
        res.sendFile(path.join(publicDir, 'index.html'));
    });

    app.use((err, req, res, _next) => {
        console.error('[server] Error:', err);
        res.status(500).json({ error: 'Internal server error.' });
    });

    // ---------------- Socket.IO Auth & Realtime Events ----------------
    io.use(async (socket, next) => {
        try {
            const rawToken = socket.handshake.auth?.sessionToken;
            if (!rawToken || typeof rawToken !== 'string' || rawToken.length < 24) {
                return next(new Error('AUTH_REQUIRED'));
            }
            const { user } = await store.getOrCreateUserByToken(rawToken);
            if (user.isBanned) {
                return next(new Error(`BANNED:${user.banReason || 'Session suspended'}`));
            }
            socket.userId = user.userId;
            socket.user = user;
            next();
        } catch (err) {
            next(new Error('AUTH_ERROR'));
        }
    });

    io.on('connection', (socket) => {
        const userId = socket.userId;
        socketToUser.set(socket.id, userId);

        let userLive = onlineUsers.get(userId);
        const wasOffline = !userLive;
        if (!userLive) {
            userLive = { sockets: new Set(), connectedAt: new Date().toISOString() };
            onlineUsers.set(userId, userLive);
        }
        userLive.sockets.add(socket.id);

        // Update DB online status and deliver any offline private messages
        store.setUserOnline(userId, true)
            .then(() => store.markMessagesDelivered(userId))
            .then((senderIds) => {
                if (senderIds && senderIds.length > 0) {
                    socket.emit('pm:sync');
                    senderIds.forEach(sid => emitToUser(io, sid, 'pm:delivered', { recipientId: userId }));
                }
            })
            .catch(err => console.error('[presence] Error:', err.message));

        if (wasOffline) {
            socket.broadcast.emit('presence:update', {
                userId,
                isOnline: true,
                lastSeen: new Date().toISOString()
            });
        }
        broadcastOnlineStats(io);

        socket.on('stats:request', () => {
            socket.emit('stats:online', {
                onlineUsers: onlineUsers.size,
                ...matchmaker.getStats()
            });
        });

        // Helper to enforce active non-banned status & mode availability
        async function ensureAllowed(mode = null) {
            const fresh = await store.getUserById(userId);
            if (!fresh || fresh.isBanned) {
                socket.emit('session:banned', { reason: fresh?.banReason || 'Session suspended' });
                socket.disconnect(true);
                return false;
            }
            const settings = await store.getSettings();
            if (settings.maintenanceMode) {
                socket.emit('app:error', { message: 'Platform is temporarily in maintenance mode.' });
                return false;
            }
            if (settings.requireAgeVerification && !fresh.ageVerified) {
                socket.emit('age:required', { minAgeYears: settings.minAgeYears });
                return false;
            }
            if (mode === 'text' && !settings.allowTextChat) {
                socket.emit('app:error', { message: 'Random text chat is currently disabled.' });
                return false;
            }
            if (mode === 'voice' && !settings.allowVoiceChat) {
                socket.emit('app:error', { message: 'Voice chat is currently disabled.' });
                return false;
            }
            if (mode === 'video' && !settings.allowVideoChat) {
                socket.emit('app:error', { message: 'Video chat is currently disabled.' });
                return false;
            }
            return true;
        }

        async function emitMatched(room) {
            const [userA, userB] = room.users;
            const profileA = publicUser(await store.getUserById(userA));
            const profileB = publicUser(await store.getUserById(userB));
            emitToUser(io, userA, 'match:found', {
                roomId: room.id,
                mode: room.mode,
                partner: profileB,
                isInitiator: room.initiatorId === userA,
                createdAt: room.createdAt
            });
            emitToUser(io, userB, 'match:found', {
                roomId: room.id,
                mode: room.mode,
                partner: profileA,
                isInitiator: room.initiatorId === userB,
                createdAt: room.createdAt
            });
            broadcastOnlineStats(io);
        }

        // ---- Random Matchmaking ----
        socket.on('match:join', async (payload) => {
            const mode = payload?.mode || 'text';
            if (!matchmaker.isValidMode(mode)) {
                return socket.emit('app:error', { message: 'Invalid chat mode.' });
            }
            if (!(await ensureAllowed(mode))) return;

            // Leave any prior room first
            const prev = matchmaker.leaveRoom(userId);
            if (prev && prev.partnerId) {
                emitToUser(io, prev.partnerId, 'match:partner-left', {
                    roomId: prev.room.id,
                    reason: 'next'
                });
            }

            try {
                const result = await matchmaker.findMatch(userId, mode, onlineUsers);
                if (!result.matched) {
                    console.log(`[match] ${userId} waiting in ${mode} queue (pos ${result.queuePosition}, online ${onlineUsers.size})`);
                    socket.emit('match:waiting', { mode, queuePosition: result.queuePosition });
                    broadcastOnlineStats(io);
                    return;
                }
                console.log(`[match] Paired ${result.room.users.join(' <-> ')} in ${mode} (${result.room.id})`);
                await emitMatched(result.room);
            } catch (err) {
                console.error('[match] Error:', err);
                socket.emit('app:error', { message: err.message || 'Could not start matchmaking.' });
            }
        });

        socket.on('match:next', async (payload) => {
            const mode = payload?.mode || 'text';
            if (!matchmaker.isValidMode(mode)) return;
            if (!(await ensureAllowed(mode))) return;

            const prev = matchmaker.leaveRoom(userId);
            const prevPartnerId = prev?.partnerId || null;
            if (prev && prevPartnerId) {
                emitToUser(io, prevPartnerId, 'match:partner-left', {
                    roomId: prev.room.id,
                    reason: 'next'
                });
            }
            matchmaker.leaveQueues(userId);

            try {
                const result = await matchmaker.findMatch(userId, mode, onlineUsers, prevPartnerId);
                if (!result.matched) {
                    console.log(`[match:next] ${userId} waiting in ${mode} queue (pos ${result.queuePosition}, online ${onlineUsers.size})`);
                    socket.emit('match:waiting', { mode, queuePosition: result.queuePosition });
                    broadcastOnlineStats(io);
                    return;
                }
                console.log(`[match:next] Paired ${result.room.users.join(' <-> ')} in ${mode} (${result.room.id})`);
                await emitMatched(result.room);
            } catch (err) {
                socket.emit('app:error', { message: err.message || 'Could not find next stranger.' });
            }
        });

        socket.on('match:leave', () => {
            matchmaker.leaveQueues(userId);
            const prev = matchmaker.leaveRoom(userId);
            if (prev && prev.partnerId) {
                emitToUser(io, prev.partnerId, 'match:partner-left', {
                    roomId: prev.room.id,
                    reason: 'left'
                });
            }
            socket.emit('match:left', { roomId: prev?.room?.id || null });
            broadcastOnlineStats(io);
        });

        // Connect directly with an Anonymous ID into a live chat/voice/video room
        socket.on('match:direct', async (payload) => {
            const targetId = sanitizeText(payload?.targetUserId || '', 20).toUpperCase();
            const mode = payload?.mode || 'text';
            if (!/^USER-\d{6}$/.test(targetId)) {
                return socket.emit('app:error', { message: 'Enter a valid Anonymous ID (e.g. USER-123456).' });
            }
            if (!(await ensureAllowed(mode))) return;
            if (!onlineUsers.has(targetId)) {
                return socket.emit('app:error', { message: `${targetId} is currently offline.` });
            }
            if (matchmaker.getRoomForUser(targetId)) {
                return socket.emit('app:error', { message: `${targetId} is currently in another session.` });
            }

            const prev = matchmaker.leaveRoom(userId);
            if (prev && prev.partnerId) {
                emitToUser(io, prev.partnerId, 'match:partner-left', { roomId: prev.room.id, reason: 'left' });
            }
            try {
                const room = await matchmaker.createDirectRoom(userId, targetId, mode);
                await emitMatched(room);
            } catch (err) {
                socket.emit('app:error', { message: err.message || 'Unable to connect with that user.' });
            }
        });

        // ---- Room Chat (Random Text / In-Call Chat) ----
        socket.on('chat:message', async (payload) => {
            const room = matchmaker.getRoomForUser(userId);
            if (!room) return;
            const partnerId = matchmaker.getPartnerId(room, userId);
            if (!partnerId) return;

            const settings = await store.getSettings();
            if (await store.isBlockedEitherWay(userId, partnerId)) {
                return socket.emit('app:error', { message: 'Cannot send message to this user.' });
            }

            const rawText = sanitizeText(payload?.body || '', config.maxMessageLength);
            const imgCheck = validateImagePayload(payload?.mediaData, payload?.mediaType);
            if (!imgCheck.valid) {
                return socket.emit('app:error', { message: imgCheck.error });
            }
            if (imgCheck.mediaData && !settings.allowImageUploads) {
                return socket.emit('app:error', { message: 'Image sharing is currently disabled.' });
            }
            if (!rawText && !imgCheck.mediaData) return;

            const rate = checkRateLimit(userId, rawText);
            if (!rate.allowed) {
                return socket.emit('app:error', { message: rate.reason });
            }

            const filtered = filterMessageText(rawText, settings.profanityFilterEnabled);
            const msg = {
                id: `msg_${crypto.randomBytes(8).toString('hex')}`,
                roomId: room.id,
                senderId: userId,
                body: filtered.text,
                mediaData: imgCheck.mediaData,
                mediaType: imgCheck.mediaType,
                flagged: filtered.flagged,
                status: 'sent',
                createdAt: new Date().toISOString()
            };

            await store.incrementCounter('total_messages', 1);
            socket.emit('chat:message', { ...msg, status: 'delivered' });
            const delivered = emitToUser(io, partnerId, 'chat:message', { ...msg, status: 'delivered' });
            if (delivered) {
                socket.emit('chat:status', { messageId: msg.id, status: 'delivered' });
            }
        });

        socket.on('chat:typing', (payload) => {
            const room = matchmaker.getRoomForUser(userId);
            if (!room) return;
            const partnerId = matchmaker.getPartnerId(room, userId);
            if (!partnerId) return;
            emitToUser(io, partnerId, 'chat:typing', {
                roomId: room.id,
                isTyping: Boolean(payload?.isTyping)
            });
        });

        socket.on('chat:read', (payload) => {
            const room = matchmaker.getRoomForUser(userId);
            if (!room) return;
            const partnerId = matchmaker.getPartnerId(room, userId);
            if (!partnerId) return;
            emitToUser(io, partnerId, 'chat:read', {
                roomId: room.id,
                messageIds: Array.isArray(payload?.messageIds) ? payload.messageIds.slice(0, 50) : []
            });
        });

        // ---- WebRTC Signaling ----
        socket.on('webrtc:offer', (payload) => {
            const room = matchmaker.getRoomForUser(userId);
            if (!room || (payload?.roomId && payload.roomId !== room.id)) return;
            const partnerId = matchmaker.getPartnerId(room, userId);
            if (!partnerId || !payload?.sdp) return;
            emitToUser(io, partnerId, 'webrtc:offer', {
                roomId: room.id,
                from: userId,
                sdp: payload.sdp
            });
        });

        socket.on('webrtc:answer', (payload) => {
            const room = matchmaker.getRoomForUser(userId);
            if (!room || (payload?.roomId && payload.roomId !== room.id)) return;
            const partnerId = matchmaker.getPartnerId(room, userId);
            if (!partnerId || !payload?.sdp) return;
            emitToUser(io, partnerId, 'webrtc:answer', {
                roomId: room.id,
                from: userId,
                sdp: payload.sdp
            });
        });

        socket.on('webrtc:ice-candidate', (payload) => {
            const room = matchmaker.getRoomForUser(userId);
            if (!room || (payload?.roomId && payload.roomId !== room.id)) return;
            const partnerId = matchmaker.getPartnerId(room, userId);
            if (!partnerId || !payload?.candidate) return;
            emitToUser(io, partnerId, 'webrtc:ice-candidate', {
                roomId: room.id,
                from: userId,
                candidate: payload.candidate
            });
        });

        socket.on('webrtc:media-state', (payload) => {
            const room = matchmaker.getRoomForUser(userId);
            if (!room) return;
            const partnerId = matchmaker.getPartnerId(room, userId);
            if (!partnerId) return;
            emitToUser(io, partnerId, 'webrtc:media-state', {
                roomId: room.id,
                audioEnabled: Boolean(payload?.audioEnabled),
                videoEnabled: Boolean(payload?.videoEnabled)
            });
        });

        // ---- Private Messaging (Direct by Anonymous ID) ----
        socket.on('pm:send', async (payload, ack) => {
            const respond = typeof ack === 'function' ? ack : () => {};
            try {
                const settings = await store.getSettings();
                if (!settings.allowPrivateMessages) {
                    return respond({ ok: false, error: 'Private messaging is currently disabled.' });
                }
                const recipientId = sanitizeText(payload?.recipientId || '', 20).toUpperCase();
                if (!/^USER-\d{6}$/.test(recipientId)) {
                    return respond({ ok: false, error: 'Invalid recipient Anonymous ID.' });
                }
                if (recipientId === userId) {
                    return respond({ ok: false, error: 'You cannot send a message to yourself.' });
                }
                const recipient = await store.getUserById(recipientId);
                if (!recipient) {
                    return respond({ ok: false, error: 'Recipient Anonymous ID not found.' });
                }
                if (await store.isBlockedEitherWay(userId, recipientId)) {
                    return respond({ ok: false, error: 'Message could not be delivered (user blocked).' });
                }

                const rawText = sanitizeText(payload?.body || '', config.maxMessageLength);
                const imgCheck = validateImagePayload(payload?.mediaData, payload?.mediaType);
                if (!imgCheck.valid) {
                    return respond({ ok: false, error: imgCheck.error });
                }
                if (imgCheck.mediaData && !settings.allowImageUploads) {
                    return respond({ ok: false, error: 'Image sharing is currently disabled.' });
                }
                if (!rawText && !imgCheck.mediaData) {
                    return respond({ ok: false, error: 'Message cannot be empty.' });
                }

                const rate = checkRateLimit(userId, rawText);
                if (!rate.allowed) {
                    return respond({ ok: false, error: rate.reason });
                }

                const filtered = filterMessageText(rawText, settings.profanityFilterEnabled);
                const isRecipientOnline = onlineUsers.has(recipientId);
                const msg = {
                    id: `pm_${crypto.randomBytes(8).toString('hex')}`,
                    senderId: userId,
                    recipientId,
                    body: filtered.text,
                    mediaData: imgCheck.mediaData,
                    mediaType: imgCheck.mediaType,
                    status: isRecipientOnline ? 'delivered' : 'sent',
                    createdAt: new Date().toISOString()
                };
                await store.savePrivateMessage(msg);

                const senderProfile = publicUser(await store.getUserById(userId));
                if (isRecipientOnline) {
                    emitToUser(io, recipientId, 'pm:receive', { message: msg, sender: senderProfile });
                }
                emitToUser(io, userId, 'pm:sent', { message: msg, recipient: publicUser(recipient) });
                respond({ ok: true, message: msg });
            } catch (err) {
                respond({ ok: false, error: 'Failed to send private message.' });
            }
        });

        socket.on('pm:typing', (payload) => {
            const recipientId = sanitizeText(payload?.recipientId || '', 20).toUpperCase();
            if (!/^USER-\d{6}$/.test(recipientId)) return;
            emitToUser(io, recipientId, 'pm:typing', {
                fromUserId: userId,
                isTyping: Boolean(payload?.isTyping)
            });
        });

        socket.on('pm:read', async (payload) => {
            const senderId = sanitizeText(payload?.senderId || '', 20).toUpperCase();
            if (!/^USER-\d{6}$/.test(senderId)) return;
            await store.markMessagesRead(userId, senderId);
            emitToUser(io, senderId, 'pm:read', { readerId: userId });
        });

        // ---- Disconnect Handling ----
        socket.on('disconnect', async () => {
            socketToUser.delete(socket.id);
            const live = onlineUsers.get(userId);
            if (live) {
                live.sockets.delete(socket.id);
                if (live.sockets.size === 0) {
                    onlineUsers.delete(userId);
                    cleanupUser(userId);
                    await store.setUserOnline(userId, false);
                    matchmaker.leaveQueues(userId);
                    const left = matchmaker.leaveRoom(userId);
                    if (left && left.partnerId) {
                        emitToUser(io, left.partnerId, 'match:partner-left', {
                            roomId: left.room.id,
                            reason: 'disconnected'
                        });
                    }
                    io.emit('presence:update', {
                        userId,
                        isOnline: false,
                        lastSeen: new Date().toISOString()
                    });
                }
            }
            broadcastOnlineStats(io);
        });
    });

    // Periodic queue sweep: ensures any 2+ users waiting in the same mode always pair
    setInterval(async () => {
        for (const mode of ['voice', 'text', 'video']) {
            const q = matchmaker.queues[mode];
            if (q.length < 2) continue;
            const firstId = q[0];
            try {
                const res = await matchmaker.findMatch(firstId, mode, onlineUsers);
                if (res.matched) {
                    const [userA, userB] = res.room.users;
                    const profileA = publicUser(await store.getUserById(userA));
                    const profileB = publicUser(await store.getUserById(userB));
                    emitToUser(io, userA, 'match:found', {
                        roomId: res.room.id, mode, partner: profileB,
                        isInitiator: res.room.initiatorId === userA, createdAt: res.room.createdAt
                    });
                    emitToUser(io, userB, 'match:found', {
                        roomId: res.room.id, mode, partner: profileA,
                        isInitiator: res.room.initiatorId === userB, createdAt: res.room.createdAt
                    });
                    broadcastOnlineStats(io);
                }
            } catch {}
        }
    }, 1500);

    server.listen(config.port, () => {
        console.log(`Anonymous Stranger server running on http://localhost:${config.port}`);
        console.log(`Admin Dashboard available at http://localhost:${config.port}/admin`);
        console.log(`Storage backend: ${storeType}`);
    });

    return { app, server, io };
}

createApp().catch(err => {
    console.error('[fatal] Failed to start server:', err);
    process.exit(1);
});
