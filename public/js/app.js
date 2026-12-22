(function () {
    'use strict';

    const SESSION_KEY = 'hs_anon_session_token';
    const THEME_KEY = 'hs_theme';
    const EMOJIS = [
        '😀','😂','😊','😍','😎','🤔','🥺','🔥',
        '👍','👏','🙌','❤️','💜','💙','✨','🎉',
        '👋','🤝','🎧','💬','🌙','🌸','🚀','😊'
    ];

    const ROUTES = {
        '': 'home',
        '/': 'home',
        '/about': 'about',
        '/guidelines': 'guidelines',
        '/friends': 'friends',
        '/privacy': 'privacy',
        '/terms': 'terms',
        '/contact': 'contact',
        '/appeal': 'appeal',
        '/report': 'report',
        '/voice': 'voice',
        '/chat': 'chat'
    };

    const state = {
        token: localStorage.getItem(SESSION_KEY) || '',
        user: null,
        blockedIds: new Set(),
        config: null,
        socket: null,
        activeRoute: 'home',
        pendingAction: null,

        room: null,
        roomMode: 'voice',
        lastPartner: null,
        callTimer: null,
        callSeconds: 0,
        lastExcerpt: '',

        conversations: [],
        activePmPeer: null,
        reportContext: null,
        pendingEmits: [],
        initPromise: null
    };

    // Real-time Web Audio voice activity detector for BOTH partner avatar ring and my mic button
    let voiceAudioCtx = null;
    let voiceRafId = null;
    let localAudioCtx = null;
    let localRafId = null;

    function stopLocalVoiceLevelMonitor() {
        if (localRafId) {
            cancelAnimationFrame(localRafId);
            localRafId = null;
        }
        if (localAudioCtx) {
            localAudioCtx.close().catch(() => {});
            localAudioCtx = null;
        }
        if ($('ac-mic-btn')) {
            $('ac-mic-btn').classList.remove('speaking');
            $('ac-mic-btn').style.transform = '';
        }
    }

    function startLocalVoiceLevelMonitor(stream) {
        stopLocalVoiceLevelMonitor();
        if (!stream || !stream.getAudioTracks || !stream.getAudioTracks().length) return;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        try {
            // Monitor a cloned stream so AudioContext NEVER interferes with outgoing WebRTC mic track
            const monitorStream = typeof stream.clone === 'function' ? stream.clone() : new MediaStream(stream.getAudioTracks());
            localAudioCtx = new AudioCtx();
            if (localAudioCtx.state === 'suspended') localAudioCtx.resume().catch(() => {});
            const source = localAudioCtx.createMediaStreamSource(monitorStream);
            const analyser = localAudioCtx.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.65;
            source.connect(analyser);
            const data = new Uint8Array(analyser.frequencyBinCount);
            const micBtn = $('ac-mic-btn');
            const tick = () => {
                if (localAudioCtx && localAudioCtx.state === 'suspended') {
                    localAudioCtx.resume().catch(() => {});
                }
                analyser.getByteFrequencyData(data);
                let sum = 0;
                for (let i = 0; i < data.length; i++) sum += data[i];
                const avg = sum / data.length;
                const speaking = rtc.audioEnabled && avg > 6;
                if (micBtn) {
                    micBtn.classList.toggle('speaking', speaking);
                    micBtn.style.transform = speaking
                        ? `scale(${(1 + Math.min(0.14, avg / 260)).toFixed(3)})`
                        : '';
                }
                localRafId = requestAnimationFrame(tick);
            };
            tick();
        } catch {
            stopLocalVoiceLevelMonitor();
        }
    }

    function stopVoiceLevelMonitor() {
        if (voiceRafId) {
            cancelAnimationFrame(voiceRafId);
            voiceRafId = null;
        }
        if (voiceAudioCtx) {
            voiceAudioCtx.close().catch(() => {});
            voiceAudioCtx = null;
        }
        if ($('ac-avatar-ring')) {
            $('ac-avatar-ring').classList.remove('speaking');
            $('ac-avatar-ring').style.transform = '';
        }
        stopLocalVoiceLevelMonitor();
    }

    function startVoiceLevelMonitor(stream) {
        stopVoiceLevelMonitor();
        if (!stream || !stream.getAudioTracks || !stream.getAudioTracks().length) return;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        try {
            // Monitor a cloned stream so AudioContext NEVER interferes with <audio> playback
            const monitorStream = typeof stream.clone === 'function' ? stream.clone() : new MediaStream(stream.getAudioTracks());
            voiceAudioCtx = new AudioCtx();
            if (voiceAudioCtx.state === 'suspended') voiceAudioCtx.resume().catch(() => {});
            const source = voiceAudioCtx.createMediaStreamSource(monitorStream);
            const analyser = voiceAudioCtx.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.65;
            source.connect(analyser);
            const data = new Uint8Array(analyser.frequencyBinCount);
            const ring = $('ac-avatar-ring');
            const tick = () => {
                analyser.getByteFrequencyData(data);
                let sum = 0;
                for (let i = 0; i < data.length; i++) sum += data[i];
                const avg = sum / data.length;
                const speaking = avg > 6;
                if (ring) {
                    ring.classList.toggle('speaking', speaking);
                    ring.style.transform = speaking
                        ? `scale(${(1 + Math.min(0.16, avg / 220)).toFixed(3)})`
                        : '';
                }
                voiceRafId = requestAnimationFrame(tick);
            };
            tick();
        } catch {
            stopVoiceLevelMonitor();
        }
    }

    const rtc = new WebRTCManager({
        socket: null,
        onStatus: handleRtcStatus,
        onRemoteStream: (stream) => {
            const audio = $('ac-remote-audio');
            if (audio) {
                audio.muted = false;
                audio.volume = 1.0;
                audio.srcObject = stream;
                audio.play().catch(() => {});
            }
            setTimeout(() => startVoiceLevelMonitor(stream), 250);
            const hasVideo = stream && stream.getVideoTracks && stream.getVideoTracks().length > 0;
            if (hasVideo) {
                const rv = $('ac-remote-video');
                if (rv) {
                    rv.srcObject = stream;
                    rv.play().catch(() => {});
                }
                $('ac-video-stage')?.classList.remove('hidden');
                $('ac-avatar-ring')?.classList.add('hidden');
            }
        },
        onError: (msg) => toast(msg, 'error')
    });

    const $ = (id) => document.getElementById(id);

    const BLUE_TICK_SVG = '<span class="blue-tick" title="Verified Official Admin"><svg width="14" height="14" viewBox="0 0 24 24" fill="#1d9bf0"><path d="M22.5 12.5c0-1.58-.875-2.95-2.148-3.6.154-.435.238-.905.238-1.4 0-2.21-1.71-3.998-3.818-3.998-.47 0-.92.084-1.336.25C14.818 2.415 13.51 1.5 12 1.5s-2.816.917-3.437 2.25c-.415-.165-.866-.25-1.336-.25-2.11 0-3.818 1.79-3.818 4 0 .494.083.964.237 1.4-1.272.65-2.147 2.018-2.147 3.6 0 1.495.782 2.798 1.942 3.486-.02.17-.032.34-.032.514 0 2.21 1.708 4 3.818 4 .47 0 .92-.086 1.335-.25.62 1.334 1.926 2.25 3.437 2.25 1.512 0 2.818-.916 3.437-2.25.415.163.865.248 1.336.248 2.11 0 3.818-1.79 3.818-4 0-.174-.012-.344-.033-.513 1.158-.687 1.943-1.99 1.943-3.484zm-6.616-3.334l-4.334 6.5c-.145.217-.382.334-.625.334-.143 0-.288-.04-.416-.126l-.115-.094-2.415-2.415c-.293-.293-.293-.768 0-1.06s.768-.294 1.06 0l1.77 1.767 3.825-5.74c.23-.345.696-.436 1.04-.207.346.23.44.696.21 1.04z"/></svg></span>';

    function toast(msg, type = 'info') {
        const c = $('toast-container');
        if (!c) return;
        const el = document.createElement('div');
        el.className = `toast ${type}`;
        el.textContent = msg;
        c.appendChild(el);
        setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 220); }, 3400);
    }

    function escapeHtml(s) {
        return String(s || '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function formatDuration(sec) {
        return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
    }

    function formatTime(iso) {
        try { return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
        catch { return ''; }
    }

    async function api(url, options = {}) {
        const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
        if (state.token) headers.Authorization = `Bearer ${state.token}`;
        const res = await fetch(url, { ...options, headers });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        return data;
    }

    // ---------------- Theme Toggle ----------------
    function applyTheme(theme) {
        const t = theme === 'light' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', t);
        localStorage.setItem(THEME_KEY, t);
        $('theme-icon-sun')?.classList.toggle('hidden', t === 'light');
        $('theme-icon-moon')?.classList.toggle('hidden', t !== 'light');
    }

    // ---------------- Hash Router ----------------
    function parseRoute() {
        const hash = window.location.hash.replace(/^#/, '') || '/';
        return ROUTES[hash] || 'home';
    }

    function navigate(routeName) {
        const targetHash = routeName === 'home' ? '#/' : `#/${routeName}`;
        if (window.location.hash !== targetHash) {
            window.location.hash = targetHash;
        } else {
            renderRoute(routeName);
        }
    }

    function renderRoute(routeName) {
        state.activeRoute = routeName;
        document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
        $(`view-${routeName}`)?.classList.add('active');
        document.querySelectorAll('.hs-nav-link').forEach(a => {
            a.classList.toggle('active', a.dataset.route === routeName);
        });
        $('mobile-drawer')?.classList.add('hidden');
        document.title = routeName === 'home'
            ? 'HeyStrangersChat — Random Voice Chat With Strangers'
            : `${routeName.charAt(0).toUpperCase() + routeName.slice(1)} — HeyStrangersChat`;
        if (routeName === 'friends') loadConversations();
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    // ---------------- Age Verification Gate ----------------
    async function requireAgeThen(fn) {
        if (!state.user && state.initPromise) {
            await state.initPromise.catch(() => {});
        }
        const mustVerify = state.config?.settings?.requireAgeVerification !== false;
        if (mustVerify && state.user && !state.user.ageVerified) {
            state.pendingAction = fn;
            $('age-error').classList.add('hidden');
            $('age-modal').classList.remove('hidden');
            return;
        }
        fn();
    }

    // ---------------- Live Counts & Call Timer ----------------
    function updateOnlineCounts(count, stats = null) {
        const v = String(count);
        if ($('home-online-count')) $('home-online-count').textContent = v;
        if ($('header-online-count')) $('header-online-count').textContent = v;
        if ($('rc-online-count')) $('rc-online-count').textContent = v;
        if ($('ac-search-online-pill')) $('ac-search-online-pill').textContent = `${v} online`;
        if (stats && $('ac-queue-pill')) {
            const q = Number(stats.queuedVoice || 0);
            const others = Math.max(0, q - 1);
            $('ac-queue-pill').textContent = others === 1 ? '1 other waiting' : `${others} waiting`;
        }
    }

    function startWaitTimer() {
        stopWaitTimer();
        let sec = 0;
        if ($('ac-wait-timer')) $('ac-wait-timer').textContent = '00:00';
        state.waitTimer = setInterval(() => {
            sec++;
            if ($('ac-wait-timer')) $('ac-wait-timer').textContent = formatDuration(sec);
            // Safety re-sync every 5s while waiting so user never gets stuck out of queue
            if (sec % 5 === 0 && !state.room && state.roomMode === 'voice' && state.socket?.connected) {
                state.socket.emit('match:join', { mode: 'voice' });
            }
        }, 1000);
    }

    function stopWaitTimer() {
        if (state.waitTimer) {
            clearInterval(state.waitTimer);
            state.waitTimer = null;
        }
    }

    function startTimer() {
        stopTimer();
        state.callSeconds = 0;
        $('ac-timer').textContent = '00:00';
        state.callTimer = setInterval(() => {
            state.callSeconds++;
            $('ac-timer').textContent = formatDuration(state.callSeconds);
        }, 1000);
    }

    function stopTimer() {
        if (state.callTimer) {
            clearInterval(state.callTimer);
            state.callTimer = null;
        }
    }

    function handleRtcStatus(connState) {
        const pill = $('ac-status-pill');
        if (connState === 'connected') {
            pill.classList.add('connected');
            $('ac-status-text').textContent = 'Voice Connected';
            $('ac-sub-status').textContent = 'Connected · Relay-assisted clear audio';
        } else if (connState === 'disconnected' || connState === 'failed') {
            pill.classList.remove('connected');
            $('ac-status-text').textContent = 'Reconnecting...';
            stopVoiceLevelMonitor();
        }
    }

    function setVoiceState(mode, partner = null) {
        const searchCard = $('ac-searching-card');
        const callCard = $('ac-call-card');
        const endedCard = $('ac-ended-card');
        if (mode === 'waiting') {
            endedCard.classList.add('hidden');
            callCard.classList.add('hidden');
            searchCard?.classList.remove('hidden');
            startWaitTimer();
        } else if (mode === 'connected' && partner) {
            stopWaitTimer();
            searchCard?.classList.add('hidden');
            endedCard.classList.add('hidden');
            callCard.classList.remove('hidden');
            $('ac-status-pill').classList.add('connected');
            $('ac-status-text').textContent = 'Voice Connected';
            $('ac-partner-name').textContent = partner.displayAlias || 'Stranger';
            $('ac-partner-avatar').textContent = partner.avatarIcon || '🌸';
            $('ac-partner-avatar').style.background = partner.avatarColor || '#0d9488';
            $('ac-sub-status').textContent = 'Connected · Relay-assisted clear audio';
            $('ac-report-btn').disabled = false;
            $('ac-add-friend-btn').disabled = false;
            $('ac-input').disabled = false;
            $('ac-send-btn').disabled = false;
            $('ac-messages').innerHTML = '';
        } else if (mode === 'ended') {
            stopWaitTimer();
            searchCard?.classList.add('hidden');
            callCard.classList.add('hidden');
            endedCard.classList.remove('hidden');
            const name = partner?.displayAlias || 'Stranger';
            $('ac-ended-avatar').textContent = partner?.avatarIcon || '🌸';
            $('ac-ended-avatar').style.background = partner?.avatarColor || '#0d9488';
            $('ac-ended-summary').textContent = `You spoke with ${name} for ${formatDuration(state.callSeconds)}`;
            document.querySelectorAll('#ac-rating-stars button').forEach(b => { b.classList.remove('active'); b.textContent = '☆'; });
            document.querySelectorAll('#ac-feedback-tags .ce-tag').forEach(t => t.classList.remove('selected'));
        }
    }

    function setChatControls(connected) {
        $('rc-input').disabled = !connected;
        $('rc-send-btn').disabled = !connected;
        $('rc-emoji-btn').disabled = !connected;
        $('rc-image-btn').disabled = !connected;
        $('rc-add-friend-btn').disabled = !connected;
        $('rc-disconnect-btn').disabled = !connected;
        $('rc-block-btn').disabled = !connected;
        $('rc-report-btn').disabled = !connected;
    }

    function appendSystemMsg(feed, text) {
        if (!feed) return;
        const row = document.createElement('div');
        row.className = 'sc-system-line';
        row.textContent = text;
        feed.appendChild(row);
        feed.scrollTop = feed.scrollHeight;
    }

    function appendMsg(feed, msg, mine) {
        if (!feed) return;
        const row = document.createElement('div');
        row.className = `msg-row ${mine ? 'mine' : 'theirs'}`;
        const b = document.createElement('div');
        b.className = 'msg-bubble';
        if (msg.body) b.textContent = msg.body;
        if (msg.mediaData) {
            const img = document.createElement('img');
            img.src = msg.mediaData;
            img.className = 'msg-img';
            img.addEventListener('click', () => {
                $('lightbox-img').src = msg.mediaData;
                $('img-lightbox').classList.remove('hidden');
            });
            b.appendChild(img);
        }
        const meta = document.createElement('div');
        meta.className = 'msg-meta';
        meta.textContent = formatTime(msg.createdAt);
        row.appendChild(b);
        row.appendChild(meta);
        feed.appendChild(row);
        feed.scrollTop = feed.scrollHeight;
    }

    function emitWhenConnected(event, payload) {
        if (state.socket && state.socket.connected) {
            state.socket.emit(event, payload);
        } else {
            state.pendingEmits.push({ event, payload });
        }
    }

    // ---------------- Actions ----------------
    function startVoiceMatch(directTargetId = null) {
        state.roomMode = 'voice';
        navigate('voice');
        setVoiceState('waiting');
        // Emit matchmaking immediately so users never get stuck waiting on slow mic prompts
        if (directTargetId) {
            emitWhenConnected('match:direct', { targetUserId: directTargetId, mode: 'voice' });
        } else {
            emitWhenConnected('match:join', { mode: 'voice' });
        }
        // Request microphone concurrently
        if (!rtc.localStream || rtc.mode !== 'voice') {
            rtc.startLocalPreview('voice').then(() => {
                // If already paired before mic finished, attach audio track now
                if (rtc.pc && rtc.localStream) {
                    const aTrack = rtc.localStream.getAudioTracks()[0];
                    if (aTrack) {
                        const sender = rtc.pc.getSenders().find(s => s.track && s.track.kind === 'audio');
                        if (sender) sender.replaceTrack(aTrack).catch(() => {});
                        else rtc.pc.addTrack(aTrack, rtc.localStream);
                    }
                }
            }).catch(() => {});
        }
    }

    function startTextMatch() {
        state.roomMode = 'text';
        navigate('chat');
        $('rc-messages').innerHTML = '';
        $('rc-partner-name').textContent = 'Finding a stranger...';
        $('rc-partner-sub').textContent = '';
        setChatControls(false);
        appendSystemMsg($('rc-messages'), 'Looking for a stranger...');
        emitWhenConnected('match:join', { mode: 'text' });
    }

    // ---------------- Friends / PM ----------------
    async function loadConversations() {
        try {
            const { conversations } = await api('/api/messages/conversations');
            state.conversations = conversations || [];
            const empty = $('friends-empty');
            const active = $('friends-active');
            const badge = $('nav-pm-badge');
            let unread = 0;
            state.conversations.forEach(c => { unread += c.unreadCount || 0; });
            badge.textContent = String(unread);
            badge.classList.toggle('hidden', unread <= 0);

            if (!state.conversations.length && !state.activePmPeer) {
                empty.classList.remove('hidden');
                active.classList.add('hidden');
                return;
            }
            empty.classList.add('hidden');
            active.classList.remove('hidden');
            const list = $('pm-conversations');
            list.innerHTML = '';
            state.conversations.forEach(c => {
                const item = document.createElement('div');
                item.className = `convo-item ${state.activePmPeer?.userId === c.peerId ? 'active' : ''}`;
                item.innerHTML = `
                    <span class="vc-avatar sm" style="width:36px;height:36px;font-size:1.1rem;background:${escapeHtml(c.avatarColor || '#0d9488')}">${escapeHtml(c.avatarIcon || '🌸')}</span>
                    <div style="flex:1;min-width:0;">
                        <div style="font-weight:600;font-size:0.88rem;display:flex;align-items:center;gap:5px;">
                            <span>${escapeHtml(c.displayAlias)}</span>
                            ${c.isVerified ? BLUE_TICK_SVG : ''}
                        </div>
                        <div class="muted small">${c.isOnline ? 'Online' : 'Offline'}</div>
                    </div>
                    ${c.unreadCount > 0 ? `<span class="badge-dot">${c.unreadCount}</span>` : ''}
                `;
                item.addEventListener('click', () => openPmThread(c.peerId));
                list.appendChild(item);
            });
            // Auto-open the first friend conversation if none is selected yet
            if (!state.activePmPeer && state.conversations.length > 0) {
                openPmThread(state.conversations[0].peerId);
            }
        } catch {}
    }

    async function openPmThread(peerId) {
        try {
            const data = await api(`/api/messages/${encodeURIComponent(peerId)}`);
            state.activePmPeer = data.peer;
            $('friends-empty').classList.add('hidden');
            $('friends-active').classList.remove('hidden');
            $('pm-peer-name').innerHTML = data.peer.isVerified
                ? `${escapeHtml(data.peer.displayAlias)} ${BLUE_TICK_SVG}`
                : escapeHtml(data.peer.displayAlias);
            $('pm-peer-sub').textContent = data.peer.isOnline ? 'Online' : 'Offline';
            $('pm-input').disabled = data.isBlocked;
            $('pm-send-btn').disabled = data.isBlocked;
            $('pm-block-btn').disabled = false;
            $('pm-block-btn').textContent = state.blockedIds.has(peerId) ? 'Unblock' : 'Block';
            $('pm-report-btn').disabled = false;
            const feed = $('pm-messages');
            feed.innerHTML = '';
            data.messages.forEach(m => appendMsg(feed, m, m.senderId === state.user.userId));
            if (data.isBlocked) {
                appendSystemMessageSafely(feed, state.blockedIds.has(peerId)
                    ? 'You blocked this user. Click Unblock to message again.'
                    : 'Messaging is unavailable because this user blocked you.');
            }
            // Refresh unread count & sidebar highlight without infinite loop
            const conv = state.conversations.find(c => c.peerId === peerId);
            if (conv) conv.unreadCount = 0;
            let unread = 0;
            state.conversations.forEach(c => { unread += c.unreadCount || 0; });
            const badge = $('nav-pm-badge');
            if (badge) {
                badge.textContent = String(unread);
                badge.classList.toggle('hidden', unread <= 0);
            }
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    function compressImageForChat(file, cb) {
        if (!file || !file.type.startsWith('image/')) return cb(null);
        // Keep animated GIFs as-is if under 2MB
        if (file.type === 'image/gif' && file.size <= 2 * 1024 * 1024) {
            const r = new FileReader();
            r.onload = () => cb(r.result, file.type);
            r.readAsDataURL(file);
            return;
        }
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                const maxDim = 1080;
                let { width, height } = img;
                if (width > maxDim || height > maxDim) {
                    const ratio = Math.min(maxDim / width, maxDim / height);
                    width = Math.round(width * ratio);
                    height = Math.round(height * ratio);
                }
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, width, height);
                const out = canvas.toDataURL('image/jpeg', 0.82);
                cb(out, 'image/jpeg');
            };
            img.onerror = () => cb(null);
            img.src = reader.result;
        };
        reader.onerror = () => cb(null);
        reader.readAsDataURL(file);
    }

    function appendSystemMessageSafely(feed, text) {
        appendSystemMsg(feed, text);
    }

    // ---------------- Socket.IO ----------------
    function connectSocket() {
        const socket = io({
            auth: { sessionToken: state.token },
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000
        });
        state.socket = socket;
        rtc.setSocket(socket);

        socket.on('connect', () => {
            socket.emit('stats:request');
            while (state.pendingEmits.length > 0) {
                const item = state.pendingEmits.shift();
                socket.emit(item.event, item.payload);
            }
        });

        socket.on('connect_error', (err) => {
            if (err && err.message === 'AUTH_REQUIRED') {
                api('/api/session', { method: 'POST', body: JSON.stringify({}) })
                    .then(s => {
                        state.token = s.sessionToken;
                        state.user = s.user;
                        socket.auth = { sessionToken: state.token };
                        socket.connect();
                    }).catch(() => {});
            }
        });

        socket.on('stats:online', (d) => {
            updateOnlineCounts(d.onlineUsers || 0, d);
        });
        socket.on('age:required', () => {
            $('age-error')?.classList.add('hidden');
            $('age-modal')?.classList.remove('hidden');
        });
        socket.on('app:error', ({ message }) => toast(message || 'Something went wrong.', 'error'));
        socket.on('session:banned', ({ reason }) => {
            $('banned-reason').textContent = reason || 'Session suspended.';
            $('banned-overlay').classList.remove('hidden');
            rtc.shutdown();
            stopTimer();
        });
        socket.on('platform:settings', (s) => {
            if (state.config) state.config.settings = s;
            const b = $('announcement-banner');
            if (s.announcement) { b.textContent = s.announcement; b.classList.remove('hidden'); }
            else b.classList.add('hidden');
        });

        socket.on('match:waiting', ({ mode }) => {
            if (mode === 'voice') {
                setVoiceState('waiting');
                $('ac-sub-status').textContent = 'Waiting for another user to tap Start Voice Chat...';
            } else if (mode === 'text') {
                $('rc-messages').innerHTML = '';
                appendSystemMsg($('rc-messages'), 'Looking for a stranger...');
                setChatControls(false);
            }
        });

        socket.on('match:found', async ({ roomId, mode, partner, isInitiator }) => {
            state.room = { roomId, mode, partner, isInitiator };
            state.roomMode = mode;
            state.lastPartner = partner;
            if (mode === 'voice') {
                navigate('voice');
                setVoiceState('connected', partner);
                startTimer();
                if (!rtc.localStream || rtc.mode !== 'voice') {
                    await rtc.startLocalPreview('voice').catch(() => {});
                }
                if (rtc.localStream) startLocalVoiceLevelMonitor(rtc.localStream);
                try {
                    await rtc.createPeerConnection(roomId, isInitiator);
                } catch (err) {
                    toast('Could not initialize voice connection.', 'error');
                }
            } else {
                navigate('chat');
                $('rc-messages').innerHTML = '';
                $('rc-partner-name').textContent = 'Chatting with a stranger';
                $('rc-partner-sub').textContent = `· ${partner.displayAlias}`;
                setChatControls(true);
                appendSystemMsg($('rc-messages'), 'You are now chatting with a stranger. Say hi!');
            }
        });

        socket.on('match:partner-left', ({ reason }) => {
            const prev = state.room?.partner || state.lastPartner;
            const mode = state.roomMode;
            stopVoiceLevelMonitor();
            resetCallVideoUI();
            rtc.shutdown();
            stopTimer();
            state.room = null;
            if (mode === 'voice') {
                $('ac-remote-audio').srcObject = null;
                $('ac-avatar-ring').classList.remove('speaking');
                toast(reason === 'next' ? 'Partner moved to next stranger.' : 'Partner ended the call.');
                setVoiceState('ended', prev);
            } else {
                appendSystemMsg($('rc-messages'), 'Stranger disconnected.');
                setChatControls(false);
                if ($('rc-auto-rematch')?.checked && reason !== 'left') {
                    appendSystemMsg($('rc-messages'), 'Looking for a new stranger...');
                    socket.emit('match:join', { mode: 'text' });
                }
            }
        });

        socket.on('chat:message', (msg) => {
            const mine = msg.senderId === state.user.userId;
            if (!mine) state.lastExcerpt = msg.body || '[image]';
            appendMsg(state.roomMode === 'voice' ? $('ac-messages') : $('rc-messages'), msg, mine);
        });
        socket.on('chat:typing', ({ isTyping }) => $('rc-typing')?.classList.toggle('hidden', !isTyping));

        socket.on('webrtc:media-state', ({ audioEnabled, videoEnabled }) => {
            if (state.roomMode === 'voice') {
                $('ac-sub-status').textContent = audioEnabled
                    ? 'Connected · Relay-assisted clear audio'
                    : 'Partner muted microphone';
            }
        });
        socket.on('webrtc:offer', ({ roomId, sdp }) => rtc.handleOffer(roomId, sdp).catch(() => {}));
        socket.on('webrtc:answer', ({ roomId, sdp }) => rtc.handleAnswer(roomId, sdp).catch(() => {}));
        socket.on('webrtc:ice-candidate', ({ roomId, candidate }) => rtc.handleIceCandidate(roomId, candidate));

        socket.on('pm:receive', ({ message, sender }) => {
            if (state.activePmPeer?.userId === sender.userId && state.activeRoute === 'friends') {
                appendMsg($('pm-messages'), message, false);
            } else {
                toast(`New message from ${sender.displayAlias}`);
            }
            loadConversations();
        });
        socket.on('pm:sent', ({ message }) => {
            if (state.activePmPeer?.userId === message.recipientId) appendMsg($('pm-messages'), message, true);
            loadConversations();
        });
        socket.on('pm:sync', () => loadConversations());
        socket.on('presence:update', ({ userId, isOnline }) => {
            if (state.activePmPeer?.userId === userId) {
                $('pm-peer-sub').textContent = isOnline ? 'Online' : 'Offline';
            }
            if (state.activeRoute === 'friends') loadConversations();
        });
    }

    function resetCallVideoUI() {
        $('ac-cam-btn')?.classList.remove('on');
        const lv = $('ac-local-video');
        if (lv) lv.srcObject = null;
        const rv = $('ac-remote-video');
        if (rv) rv.srcObject = null;
        $('ac-video-stage')?.classList.add('hidden');
        $('ac-avatar-ring')?.classList.remove('hidden');
        if (rtc.localStream) {
            rtc.localStream.getVideoTracks().forEach(t => {
                t.stop();
                rtc.localStream.removeTrack(t);
            });
        }
    }

    function openReportModal(reportedId, context) {
        state.reportContext = { reportedId, context };
        if ($('rp-partner-id')) $('rp-partner-id').value = reportedId || '';
        if ($('rp-details')) $('rp-details').value = '';
        if ($('rp-block')) $('rp-block').checked = true;
        navigate('report');
    }

    // ---------------- Bind Events ----------------
    function bindEvents() {
        // Theme
        applyTheme(localStorage.getItem(THEME_KEY) || 'dark');
        $('theme-toggle-btn').addEventListener('click', () => {
            const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
            applyTheme(next);
        });

        // Mobile menu
        $('mobile-menu-btn').addEventListener('click', () => $('mobile-drawer').classList.toggle('hidden'));

        // Hash routing
        window.addEventListener('hashchange', () => renderRoute(parseRoute()));

        // Start CTAs
        $('home-start-voice-btn').addEventListener('click', () => requireAgeThen(() => startVoiceMatch()));
        $('home-start-text-btn')?.addEventListener('click', () => requireAgeThen(startTextMatch));
        $('guidelines-start-btn').addEventListener('click', () => requireAgeThen(() => startVoiceMatch()));
        $('friends-start-btn').addEventListener('click', () => requireAgeThen(() => startVoiceMatch()));

        // Age Verification Modal (strict validation matching hellostrangers)
        $('age-modal-close').addEventListener('click', () => $('age-modal').classList.add('hidden'));
        $('age-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const errEl = $('age-error');
            errEl.classList.add('hidden');
            const year = parseInt($('age-birth-year').value, 10);
            const currentYear = new Date().getFullYear();
            if (!Number.isInteger(year) || year < 1900 || year > currentYear) {
                errEl.textContent = 'Please enter a valid 4-digit birth year.';
                errEl.classList.remove('hidden');
                return;
            }
            if (currentYear - year < 18) {
                errEl.textContent = 'Sorry, HeyStrangersChat is strictly for adults aged 18 and older.';
                errEl.classList.remove('hidden');
                return;
            }
            if (!$('age-confirm-adult').checked || !$('age-confirm-terms').checked) {
                errEl.textContent = 'Please check both confirmation boxes to continue.';
                errEl.classList.remove('hidden');
                return;
            }
            try {
                const data = await api('/api/verify-age', {
                    method: 'POST',
                    body: JSON.stringify({
                        birthYear: year,
                        confirmedAge: true,
                        confirmedTerms: true
                    })
                });
                state.user = data.user;
                $('age-modal').classList.add('hidden');
                if (typeof state.pendingAction === 'function') {
                    const fn = state.pendingAction;
                    state.pendingAction = null;
                    fn();
                }
            } catch (err) {
                errEl.textContent = err.message;
                errEl.classList.remove('hidden');
            }
        });

        // Video Camera toggle button inside Voice Call controls
        $('ac-cam-btn')?.addEventListener('click', async () => {
            const camBtn = $('ac-cam-btn');
            const existing = rtc.localStream ? rtc.localStream.getVideoTracks()[0] : null;
            if (existing) {
                const nextEnabled = !existing.enabled;
                existing.enabled = nextEnabled;
                camBtn.classList.toggle('on', nextEnabled);
                if (rtc.socket && rtc.roomId) {
                    rtc.socket.emit('webrtc:media-state', {
                        roomId: rtc.roomId,
                        audioEnabled: rtc.audioEnabled,
                        videoEnabled: nextEnabled
                    });
                }
                if (!nextEnabled && !($('ac-remote-video')?.srcObject?.getVideoTracks()?.length)) {
                    $('ac-video-stage')?.classList.add('hidden');
                    $('ac-avatar-ring')?.classList.remove('hidden');
                } else {
                    $('ac-video-stage')?.classList.remove('hidden');
                    $('ac-avatar-ring')?.classList.add('hidden');
                }
                return;
            }
            try {
                const vStream = await navigator.mediaDevices.getUserMedia({
                    video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }
                });
                const vTrack = vStream.getVideoTracks()[0];
                if (!rtc.localStream) rtc.localStream = new MediaStream();
                rtc.localStream.addTrack(vTrack);
                rtc.videoEnabled = true;
                const lv = $('ac-local-video');
                if (lv) lv.srcObject = new MediaStream([vTrack]);
                $('ac-video-stage')?.classList.remove('hidden');
                $('ac-avatar-ring')?.classList.add('hidden');
                camBtn.classList.add('on');

                if (rtc.pc && rtc.roomId) {
                    const sender = rtc.pc.getSenders().find(s => s.track && s.track.kind === 'video');
                    if (sender) {
                        await sender.replaceTrack(vTrack);
                    } else {
                        rtc.pc.addTrack(vTrack, rtc.localStream);
                        const offer = await rtc.pc.createOffer();
                        await rtc.pc.setLocalDescription(offer);
                        rtc.socket.emit('webrtc:offer', { roomId: rtc.roomId, sdp: rtc.pc.localDescription });
                    }
                }
                if (rtc.socket && rtc.roomId) {
                    rtc.socket.emit('webrtc:media-state', {
                        roomId: rtc.roomId,
                        audioEnabled: rtc.audioEnabled,
                        videoEnabled: true
                    });
                }
            } catch (err) {
                toast('Camera permission denied or no camera available.', 'error');
            }
        });

        // Voice Call Controls
        $('ac-mic-btn').addEventListener('click', () => {
            const on = rtc.toggleAudio();
            const btn = $('ac-mic-btn');
            btn.classList.toggle('off', !on);
            if (!on) btn.classList.remove('speaking');
            btn.setAttribute('aria-pressed', String(!on));
            btn.innerHTML = on
                ? '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>'
                : '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="1" y1="1" x2="23" y2="23"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"/><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>';
            toast(on ? 'Microphone unmuted' : 'Microphone muted');
        });
        $('ac-cancel-search-btn')?.addEventListener('click', () => {
            stopWaitTimer();
            state.socket?.emit('match:leave');
            rtc.shutdown();
            navigate('home');
        });
        $('ac-end-btn').addEventListener('click', () => {
            const prev = state.room?.partner || state.lastPartner;
            state.socket.emit('match:leave');
            stopVoiceLevelMonitor();
            resetCallVideoUI();
            rtc.shutdown();
            stopTimer();
            $('ac-remote-audio').srcObject = null;
            $('ac-avatar-ring').classList.remove('speaking');
            if (prev) setVoiceState('ended', prev);
            else navigate('home');
        });
        $('ac-next-btn').addEventListener('click', () => {
            resetCallVideoUI();
            rtc.closePeer();
            stopTimer();
            setVoiceState('waiting');
            emitWhenConnected('match:next', { mode: 'voice' });
        });
        $('ac-toggle-chat-btn').addEventListener('click', () => $('ac-chat-drawer').classList.toggle('hidden'));
        $('ac-add-friend-btn').addEventListener('click', () => {
            if (!state.room?.partner) return;
            const pid = state.room.partner.userId;
            toast(`Added ${state.room.partner.displayAlias} to Friends!`, 'success');
            state.socket.emit('pm:send', { recipientId: pid, body: '👋 Added you as a friend!' }, () => {
                loadConversations();
            });
        });
        $('ac-report-btn').addEventListener('click', () => {
            if (state.room?.partner) openReportModal(state.room.partner.userId, 'voice_chat');
        });

        // Call Ended Screen
        document.querySelectorAll('#ac-rating-stars button').forEach(btn => {
            btn.addEventListener('click', () => {
                const n = parseInt(btn.dataset.star, 10);
                document.querySelectorAll('#ac-rating-stars button').forEach(b => {
                    const active = parseInt(b.dataset.star, 10) <= n;
                    b.classList.toggle('active', active);
                    b.textContent = active ? '★' : '☆';
                });
                toast(`Thanks for rating ${n}/5!`);
            });
        });
        document.querySelectorAll('#ac-feedback-tags .ce-tag').forEach(tag => {
            tag.addEventListener('click', () => tag.classList.toggle('selected'));
        });
        $('ac-ended-next-btn').addEventListener('click', () => startVoiceMatch());
        $('ac-ended-report-btn').addEventListener('click', () => {
            if (state.lastPartner) openReportModal(state.lastPartner.userId, 'voice_chat');
        });
        $('ac-ended-lobby-btn').addEventListener('click', () => navigate('home'));

        // Random Text Chat Controls
        const sendRoomMsg = (inputEl) => {
            const text = inputEl.value.trim();
            if (!text || !state.room) return;
            state.socket.emit('chat:message', { body: text });
            inputEl.value = '';
        };
        $('ac-send-btn').addEventListener('click', () => sendRoomMsg($('ac-input')));
        $('ac-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendRoomMsg($('ac-input')); } });
        $('rc-send-btn').addEventListener('click', () => sendRoomMsg($('rc-input')));
        $('rc-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendRoomMsg($('rc-input')); } });
        $('rc-next-btn').addEventListener('click', () => {
            $('rc-messages').innerHTML = '';
            appendSystemMsg($('rc-messages'), 'Looking for a stranger...');
            setChatControls(false);
            emitWhenConnected('match:next', { mode: 'text' });
        });
        $('rc-voice-call-btn').addEventListener('click', () => {
            requireAgeThen(() => startVoiceMatch(state.room?.partner?.userId || null));
        });
        $('rc-menu-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            $('rc-menu-dropdown').classList.toggle('hidden');
        });
        $('rc-menu-dropdown').querySelectorAll('button.sc-dropdown-item').forEach(btn => {
            btn.addEventListener('click', () => $('rc-menu-dropdown').classList.add('hidden'));
        });
        $('lightbox-close')?.addEventListener('click', () => $('img-lightbox').classList.add('hidden'));
        $('img-lightbox')?.addEventListener('click', (e) => {
            if (e.target.id === 'img-lightbox') $('img-lightbox').classList.add('hidden');
        });
        document.addEventListener('click', (e) => {
            const dd = $('rc-menu-dropdown');
            if (dd && !dd.contains(e.target) && e.target !== $('rc-menu-btn')) dd.classList.add('hidden');
        });
        $('rc-add-friend-btn').addEventListener('click', () => {
            if (!state.room?.partner) return;
            navigate('friends');
            openPmThread(state.room.partner.userId);
        });
        $('rc-disconnect-btn').addEventListener('click', () => {
            state.socket.emit('match:leave');
            appendSystemMsg($('rc-messages'), 'You disconnected.');
            setChatControls(false);
        });
        $('rc-block-btn').addEventListener('click', async () => {
            if (!state.room?.partner) return;
            const pid = state.room.partner.userId;
            const res = await api('/api/blocks', { method: 'POST', body: JSON.stringify({ userId: pid }) });
            state.blockedIds = new Set(res.blockedIds || []);
            toast('User blocked.', 'success');
        });
        $('rc-report-btn').addEventListener('click', () => {
            if (state.room?.partner) openReportModal(state.room.partner.userId, 'random_chat');
        });

        // Emoji popover
        const pop = $('emoji-popover');
        EMOJIS.forEach(em => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = em;
            b.addEventListener('click', () => { $('rc-input').value += em; pop.classList.add('hidden'); });
            pop.appendChild(b);
        });
        $('rc-emoji-btn').addEventListener('click', () => pop.classList.toggle('hidden'));

        // Friends PM
        const sendPm = () => {
            const t = $('pm-input').value.trim();
            if (!t || !state.activePmPeer) return;
            state.socket.emit('pm:send', { recipientId: state.activePmPeer.userId, body: t }, (ack) => {
                if (!ack?.ok) toast(ack?.error || 'Could not send.', 'error');
            });
            $('pm-input').value = '';
        };
        $('pm-send-btn').addEventListener('click', sendPm);
        $('pm-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendPm(); } });
        $('pm-block-btn').addEventListener('click', async () => {
            if (!state.activePmPeer) return;
            const pid = state.activePmPeer.userId;
            try {
                if (state.blockedIds.has(pid)) {
                    const res = await api(`/api/blocks/${encodeURIComponent(pid)}`, { method: 'DELETE' });
                    state.blockedIds = new Set(res.blockedIds || []);
                    toast('User unblocked.', 'success');
                } else {
                    const res = await api('/api/blocks', { method: 'POST', body: JSON.stringify({ userId: pid }) });
                    state.blockedIds = new Set(res.blockedIds || []);
                    toast('User blocked.', 'success');
                }
                openPmThread(pid);
            } catch (err) {
                toast(err.message || 'Could not update block status.', 'error');
            }
        });
        $('pm-report-btn').addEventListener('click', () => {
            if (state.activePmPeer) openReportModal(state.activePmPeer.userId, 'private_message');
        });

        // In-call Report Modal
        $('report-modal-close').addEventListener('click', () => $('report-modal').classList.add('hidden'));
        $('report-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!state.reportContext) return;
            try {
                await api('/api/reports', {
                    method: 'POST',
                    body: JSON.stringify({
                        reportedId: state.reportContext.reportedId,
                        context: state.reportContext.context,
                        reason: $('report-reason').value,
                        details: $('report-details').value.trim(),
                        messageExcerpt: state.lastExcerpt,
                        alsoBlock: $('report-also-block').checked
                    })
                });
                $('report-modal').classList.add('hidden');
                toast('Report submitted to moderation.', 'success');
            } catch (err) {
                toast(err.message, 'error');
            }
        });

        // Contact / Appeal / Report standalone pages
        $('contact-form').addEventListener('submit', (e) => {
            e.preventDefault();
            toast('Message sent! Support will reply during BDT hours.', 'success');
            e.target.reset();
        });
        $('appeal-form').addEventListener('submit', (e) => {
            e.preventDefault();
            toast('Appeal submitted. Typical human review time: 24–48 hours.', 'success');
            e.target.reset();
        });
        document.querySelectorAll('#rp-categories .ce-tag').forEach(btn => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('#rp-categories .ce-tag').forEach(b => b.classList.remove('selected'));
                btn.classList.add('selected');
            });
        });
        $('report-page-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const pid = $('rp-partner-id').value.trim().toUpperCase();
            const urgency = $('rp-urgency').value || 'Standard';
            const cat = document.querySelector('#rp-categories .ce-tag.selected')?.textContent || 'Other';
            const details = $('rp-details').value.trim();
            const alsoBlock = $('rp-block').checked;
            const ctx = state.reportContext?.context || 'voice_chat';
            if (!/^USER-\d{6}$/.test(pid)) {
                return toast('Please enter a valid Partner ID (e.g. USER-123456).', 'error');
            }
            try {
                await api('/api/reports', {
                    method: 'POST',
                    body: JSON.stringify({
                        reportedId: pid,
                        context: ctx,
                        reason: `[${urgency}] ${cat}`,
                        details,
                        messageExcerpt: state.lastExcerpt || '',
                        alsoBlock
                    })
                });
                if (alsoBlock) state.blockedIds.add(pid);
                toast('Report submitted to Admin Panel!', 'success');
                e.target.reset();
                state.reportContext = null;
                navigate('home');
            } catch (err) {
                toast(err.message || 'Could not submit report.', 'error');
            }
        });
    }

    async function init() {
        bindEvents();
        renderRoute(parseRoute());

        try {
            state.config = await api('/api/config');
            rtc.setIceServers(state.config.iceServers);
            updateOnlineCounts(state.config.onlineUsers || 0);
        } catch {}

        try {
            // Persist anonymous session token so Friends & offline messages are delivered on return
            const session = await api('/api/session', {
                method: 'POST',
                body: JSON.stringify({ sessionToken: state.token || undefined })
            });
            state.token = session.sessionToken;
            state.user = session.user;
            state.blockedIds = new Set(session.blockedIds || []);
            localStorage.setItem(SESSION_KEY, state.token);
        } catch {
            toast('Failed to initialize session.', 'error');
            return;
        }
        loadConversations();
        // Re-sync live stats when tab becomes visible or network comes back
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                if (state.socket && !state.socket.connected) state.socket.connect();
                else if (state.socket?.connected) state.socket.emit('stats:request');
            }
        });
        window.addEventListener('online', () => {
            if (state.socket && !state.socket.connected) state.socket.connect();
        });
        window.addEventListener('beforeunload', () => {
            if (state.socket?.connected) state.socket.emit('match:leave');
            rtc.shutdown();
        });

        connectSocket();

        // If user reloaded directly on #/voice or #/chat, trigger matching automatically
        if (state.activeRoute === 'voice' && !state.room) {
            requireAgeThen(() => startVoiceMatch());
        } else if (state.activeRoute === 'chat' && !state.room) {
            requireAgeThen(startTextMatch);
        }
    }

    state.initPromise = init();
})();
