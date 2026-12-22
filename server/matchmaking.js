const crypto = require('crypto');

const VALID_MODES = new Set(['text', 'voice', 'video']);

class Matchmaker {
    constructor(store) {
        this.store = store;
        this.queues = {
            text: [],
            voice: [],
            video: []
        };
        this.rooms = new Map();      // roomId -> { id, mode, users: [userA, userB], createdAt, initiatorId }
        this.userRoom = new Map();   // userId -> roomId
        this.userQueue = new Map();  // userId -> mode
    }

    isValidMode(mode) {
        return VALID_MODES.has(mode);
    }

    leaveQueues(userId) {
        for (const mode of VALID_MODES) {
            this.queues[mode] = this.queues[mode].filter(id => id !== userId);
        }
        this.userQueue.delete(userId);
    }

    getRoomForUser(userId) {
        const roomId = this.userRoom.get(userId);
        if (!roomId) return null;
        return this.rooms.get(roomId) || null;
    }

    getPartnerId(room, userId) {
        if (!room) return null;
        return room.users.find(id => id !== userId) || null;
    }

    leaveRoom(userId) {
        const roomId = this.userRoom.get(userId);
        if (!roomId) return null;
        const room = this.rooms.get(roomId);
        this.userRoom.delete(userId);
        if (!room) return null;
        const partnerId = this.getPartnerId(room, userId);
        if (partnerId) {
            this.userRoom.delete(partnerId);
        }
        this.rooms.delete(roomId);
        return { room, partnerId };
    }

    async findMatch(userId, mode, onlineUsersMap, excludeUserId = null) {
        if (!this.isValidMode(mode)) {
            throw new Error('Invalid chat mode.');
        }

        // Clean any prior queue entry
        this.leaveQueues(userId);

        const queue = this.queues[mode];
        const eligible = [];

        for (let i = 0; i < queue.length; i++) {
            const candidateId = queue[i];
            if (candidateId === userId) continue;
            if (!onlineUsersMap.has(candidateId) || this.userRoom.has(candidateId)) {
                queue.splice(i, 1);
                i--;
                continue;
            }
            const blocked = await this.store.isBlockedEitherWay(userId, candidateId);
            if (blocked) continue;
            eligible.push(candidateId);
        }

        let matchedPartnerId = null;
        if (eligible.length > 0) {
            // Prefer someone other than the previous partner on Next if possible
            const nonExcluded = excludeUserId ? eligible.filter(id => id !== excludeUserId) : eligible;
            const pool = nonExcluded.length > 0 ? nonExcluded : eligible;
            matchedPartnerId = pool[crypto.randomInt(0, pool.length)];
            const idx = queue.indexOf(matchedPartnerId);
            if (idx !== -1) queue.splice(idx, 1);
            this.userQueue.delete(matchedPartnerId);
        }

        if (!matchedPartnerId) {
            queue.push(userId);
            this.userQueue.set(userId, mode);
            return { matched: false, mode, queuePosition: queue.length };
        }

        const roomId = `room_${crypto.randomBytes(8).toString('hex')}`;
        const room = {
            id: roomId,
            mode,
            users: [matchedPartnerId, userId],
            initiatorId: matchedPartnerId, // First waiter creates WebRTC offer
            createdAt: new Date().toISOString()
        };
        this.rooms.set(roomId, room);
        this.userRoom.set(matchedPartnerId, roomId);
        this.userRoom.set(userId, roomId);
        await this.store.incrementCounter('total_matches', 1);
        if (mode === 'voice' || mode === 'video') {
            await this.store.incrementCounter('total_calls', 1);
        }

        return {
            matched: true,
            room,
            partnerId: matchedPartnerId
        };
    }

    async createDirectRoom(requesterId, targetId, mode) {
        if (!this.isValidMode(mode)) {
            throw new Error('Invalid chat mode.');
        }
        if (requesterId === targetId) {
            throw new Error('You cannot connect with yourself.');
        }
        const blocked = await this.store.isBlockedEitherWay(requesterId, targetId);
        if (blocked) {
            throw new Error('Unable to connect with this user.');
        }
        this.leaveQueues(requesterId);
        this.leaveQueues(targetId);
        const roomId = `room_${crypto.randomBytes(8).toString('hex')}`;
        const room = {
            id: roomId,
            mode,
            users: [requesterId, targetId],
            initiatorId: requesterId,
            createdAt: new Date().toISOString()
        };
        this.rooms.set(roomId, room);
        this.userRoom.set(requesterId, roomId);
        this.userRoom.set(targetId, roomId);
        await this.store.incrementCounter('total_matches', 1);
        if (mode === 'voice' || mode === 'video') {
            await this.store.incrementCounter('total_calls', 1);
        }
        return room;
    }

    getStats() {
        let activeVoiceCalls = 0;
        let activeVideoCalls = 0;
        let activeTextChats = 0;
        for (const room of this.rooms.values()) {
            if (room.mode === 'voice') activeVoiceCalls++;
            else if (room.mode === 'video') activeVideoCalls++;
            else activeTextChats++;
        }
        return {
            activeRooms: this.rooms.size,
            activeTextChats,
            activeVoiceCalls,
            activeVideoCalls,
            queuedText: this.queues.text.length,
            queuedVoice: this.queues.voice.length,
            queuedVideo: this.queues.video.length
        };
    }

    listActiveRooms() {
        return Array.from(this.rooms.values()).map(r => ({
            id: r.id,
            mode: r.mode,
            users: [...r.users],
            createdAt: r.createdAt
        }));
    }
}

module.exports = { Matchmaker };
