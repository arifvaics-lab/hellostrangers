(function () {
    'use strict';

    const TOKEN_KEY = 'hs_admin_jwt';
    let token = sessionStorage.getItem(TOKEN_KEY) || '';
    let activeTab = 'overview';

    const $ = (id) => document.getElementById(id);

    function toast(msg, type = 'info') {
        const c = $('toast-container');
        const el = document.createElement('div');
        el.className = `toast ${type}`;
        el.textContent = msg;
        c.appendChild(el);
        setTimeout(() => el.remove(), 3400);
    }

    function escapeHtml(s) {
        return String(s || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    async function adminApi(url, options = {}) {
        const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(url, { ...options, headers });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401 && url !== '/api/admin/login') {
            logout();
            throw new Error('Session expired. Please sign in again.');
        }
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        return data;
    }

    function logout() {
        token = '';
        sessionStorage.removeItem(TOKEN_KEY);
        $('admin-app').classList.add('hidden');
        $('admin-login-screen').classList.remove('hidden');
    }

    let autoRefreshTimer = null;
    function showApp() {
        $('admin-login-screen').classList.add('hidden');
        $('admin-app').classList.remove('hidden');
        loadActiveTab();
        if (autoRefreshTimer) clearInterval(autoRefreshTimer);
        autoRefreshTimer = setInterval(() => {
            if (activeTab === 'overview' || activeTab === 'sessions' || activeTab === 'health') {
                loadActiveTab();
            }
        }, 4000);
    }

    function switchTab(tab) {
        activeTab = tab;
        document.querySelectorAll('.admin-tab').forEach(s => s.classList.remove('active'));
        $(`tab-${tab}`)?.classList.add('active');
        document.querySelectorAll('.nav-link[data-tab]').forEach(b => {
            b.classList.toggle('active', b.dataset.tab === tab);
        });
        loadActiveTab();
    }

    function loadActiveTab() {
        if (activeTab === 'overview') loadOverview();
        if (activeTab === 'sessions') loadSessions();
        if (activeTab === 'reports') loadReports();
        if (activeTab === 'settings') loadSettings();
        if (activeTab === 'health') loadHealth();
    }

    async function loadOverview() {
        try {
            const d = await adminApi('/api/admin/overview');
            $('kpi-online').textContent = String(d.onlineUsers || 0);
            $('kpi-video').textContent = String(d.activeVideoCalls || 0);
            $('kpi-voice').textContent = String(d.activeVoiceCalls || 0);
            $('kpi-text').textContent = String(d.activeTextChats || 0);
            $('kpi-reports').textContent = String(d.pendingReports || 0);
            $('kpi-matches').textContent = String(d.totalMatches || 0);
            $('kpi-messages').textContent = String(d.totalMessages || 0);
            $('kpi-banned').textContent = String(d.bannedUsers || 0);

            const badge = $('admin-pending-badge');
            badge.textContent = String(d.pendingReports || 0);
            badge.classList.toggle('hidden', !d.pendingReports);
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    async function loadSessions() {
        try {
            const onlineOnly = $('filter-online-only').checked;
            const { sessions } = await adminApi(`/api/admin/sessions?online=${onlineOnly}`);
            const tbody = $('sessions-tbody');
            if (!sessions.length) {
                tbody.innerHTML = '<tr><td colspan="7" class="muted">No anonymous sessions found.</td></tr>';
                return;
            }
            tbody.innerHTML = sessions.map(u => {
                const statusBadge = u.isBanned
                    ? '<span class="status-pill" style="color:#fca5a5;border-color:#ef4444;">Banned</span>'
                    : u.isOnline
                        ? '<span class="status-pill connected">Online</span>'
                        : '<span class="status-pill">Offline</span>';
                const mode = u.activeRoomMode
                    ? `In ${u.activeRoomMode}`
                    : u.activeQueueMode
                        ? `Queue: ${u.activeQueueMode}`
                        : '—';
                const actionBtn = u.isBanned
                    ? `<button class="btn btn-glass btn-sm" data-unban="${escapeHtml(u.userId)}">Unban</button>`
                    : `<button class="btn btn-danger btn-sm" data-ban="${escapeHtml(u.userId)}">Ban</button>`;
                return `
                    <tr>
                        <td class="mono">${escapeHtml(u.userId)}</td>
                        <td>${escapeHtml(u.displayAlias)}</td>
                        <td>${statusBadge}</td>
                        <td>${u.ageVerified ? 'Yes' : 'No'}</td>
                        <td>${escapeHtml(mode)}</td>
                        <td class="small muted">${escapeHtml(new Date(u.lastSeen).toLocaleString())}</td>
                        <td>${actionBtn}</td>
                    </tr>
                `;
            }).join('');

            tbody.querySelectorAll('[data-ban]').forEach(btn => {
                btn.addEventListener('click', () => banUser(btn.dataset.ban));
            });
            tbody.querySelectorAll('[data-unban]').forEach(btn => {
                btn.addEventListener('click', () => unbanUser(btn.dataset.unban));
            });
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    async function banUser(userId) {
        const reason = prompt(`Ban reason for ${userId}:`, 'Violation of community guidelines');
        if (reason === null) return;
        try {
            await adminApi(`/api/admin/users/${encodeURIComponent(userId)}/ban`, {
                method: 'POST',
                body: JSON.stringify({ reason })
            });
            toast(`Banned ${userId}.`, 'success');
            loadActiveTab();
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    async function unbanUser(userId) {
        try {
            await adminApi(`/api/admin/users/${encodeURIComponent(userId)}/ban`, { method: 'DELETE' });
            toast(`Unbanned ${userId}.`, 'success');
            loadActiveTab();
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    async function loadReports() {
        try {
            const status = $('reports-filter').value;
            const { reports } = await adminApi(`/api/admin/reports?status=${encodeURIComponent(status)}`);
            const tbody = $('reports-tbody');
            if (!reports.length) {
                tbody.innerHTML = '<tr><td colspan="7" class="muted">No reports match this filter.</td></tr>';
                return;
            }
            tbody.innerHTML = reports.map(r => `
                <tr>
                    <td class="small muted">${escapeHtml(new Date(r.createdAt).toLocaleString())}</td>
                    <td class="mono">${escapeHtml(r.reporterId)}</td>
                    <td class="mono">${escapeHtml(r.reportedId)}</td>
                    <td>${escapeHtml(r.context)}</td>
                    <td>
                        <strong>${escapeHtml(r.reason)}</strong>
                        ${r.details ? `<div class="small muted">${escapeHtml(r.details)}</div>` : ''}
                        ${r.messageExcerpt ? `<div class="small mono" style="color:#c4b5fd;">"${escapeHtml(r.messageExcerpt)}"</div>` : ''}
                    </td>
                    <td><span class="status-pill ${r.status === 'pending' ? 'waiting' : 'connected'}">${escapeHtml(r.status)}</span></td>
                    <td>
                        <div class="action-btns">
                            <button class="btn btn-glass btn-sm" data-rpt-id="${escapeHtml(r.id)}" data-status="dismissed">Dismiss</button>
                            <button class="btn btn-danger btn-sm" data-rpt-id="${escapeHtml(r.id)}" data-status="action_taken" data-ban-target="${escapeHtml(r.reportedId)}">Ban User</button>
                        </div>
                    </td>
                </tr>
            `).join('');

            tbody.querySelectorAll('[data-rpt-id]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const id = btn.dataset.rptId;
                    const nextStatus = btn.dataset.status;
                    const banTarget = btn.dataset.banTarget;
                    if (banTarget) {
                        await banUser(banTarget);
                    }
                    try {
                        await adminApi(`/api/admin/reports/${encodeURIComponent(id)}`, {
                            method: 'PATCH',
                            body: JSON.stringify({ status: nextStatus })
                        });
                        toast('Report updated.', 'success');
                        loadReports();
                        loadOverview();
                    } catch (err) {
                        toast(err.message, 'error');
                    }
                });
            });
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    async function loadSettings() {
        try {
            const { settings } = await adminApi('/api/admin/settings');
            $('set-maintenance').checked = Boolean(settings.maintenanceMode);
            $('set-text').checked = Boolean(settings.allowTextChat);
            $('set-voice').checked = Boolean(settings.allowVoiceChat);
            $('set-video').checked = Boolean(settings.allowVideoChat);
            $('set-pm').checked = Boolean(settings.allowPrivateMessages);
            $('set-images').checked = Boolean(settings.allowImageUploads);
            $('set-age').checked = Boolean(settings.requireAgeVerification);
            $('set-filter').checked = Boolean(settings.profanityFilterEnabled);
            $('set-announcement').value = settings.announcement || '';
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    async function loadHealth() {
        try {
            const h = await adminApi('/api/admin/health');
            const mins = Math.floor(h.uptimeSeconds / 60);
            const items = [
                ['Status', h.status.toUpperCase()],
                ['Storage', h.storeBackend],
                ['Uptime', `${mins}m ${h.uptimeSeconds % 60}s`],
                ['Node.js', h.nodeVersion],
                ['Memory RSS', `${h.memoryRssMb} MB`],
                ['Heap Used', `${h.memoryHeapUsedMb} / ${h.memoryHeapTotalMb} MB`],
                ['Sockets', h.connectedSockets],
                ['Active Rooms', h.activeRooms],
                ['CPU Cores', h.cpuCount],
                ['Platform', h.platform]
            ];
            $('health-grid').innerHTML = items.map(([k, v]) => `
                <div class="kpi-card glass-card">
                    <span class="kpi-label">${escapeHtml(k)}</span>
                    <span class="kpi-value" style="font-size:1.3rem;">${escapeHtml(v)}</span>
                </div>
            `).join('');
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    // Bind UI events
    $('admin-login-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        $('admin-login-error').classList.add('hidden');
        try {
            const data = await adminApi('/api/admin/login', {
                method: 'POST',
                body: JSON.stringify({
                    username: $('admin-username').value.trim(),
                    password: $('admin-password').value
                })
            });
            token = data.token;
            sessionStorage.setItem(TOKEN_KEY, token);
            showApp();
        } catch (err) {
            $('admin-login-error').textContent = err.message;
            $('admin-login-error').classList.remove('hidden');
        }
    });

    document.querySelectorAll('.nav-link[data-tab]').forEach(btn => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    $('admin-refresh-btn').addEventListener('click', loadActiveTab);
    $('admin-logout-btn').addEventListener('click', logout);
    $('quick-ban-btn')?.addEventListener('click', () => {
        const id = ($('quick-ban-id')?.value || '').trim().toUpperCase();
        if (!/^USER-\d{6}$/.test(id)) return toast('Enter a valid ID (e.g. USER-123456).', 'error');
        banUser(id);
    });
    $('filter-online-only').addEventListener('change', loadSessions);
    $('reports-filter').addEventListener('change', loadReports);

    $('broadcast-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const target = ($('broadcast-target').value || 'ALL').trim().toUpperCase();
        const body = ($('broadcast-body').value || '').trim();
        if (!body) return;
        try {
            const res = await adminApi('/api/admin/broadcast', {
                method: 'POST',
                body: JSON.stringify({ targetUserId: target, body })
            });
            toast(`Verified message delivered to ${res.sentCount} inbox(es)!`, 'success');
            $('broadcast-body').value = '';
        } catch (err) {
            toast(err.message, 'error');
        }
    });

    $('settings-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            await adminApi('/api/admin/settings', {
                method: 'PUT',
                body: JSON.stringify({
                    maintenanceMode: $('set-maintenance').checked,
                    allowTextChat: $('set-text').checked,
                    allowVoiceChat: $('set-voice').checked,
                    allowVideoChat: $('set-video').checked,
                    allowPrivateMessages: $('set-pm').checked,
                    allowImageUploads: $('set-images').checked,
                    requireAgeVerification: $('set-age').checked,
                    profanityFilterEnabled: $('set-filter').checked,
                    announcement: $('set-announcement').value.trim()
                })
            });
            toast('Platform settings saved and broadcast!', 'success');
        } catch (err) {
            toast(err.message, 'error');
        }
    });

    if (token) {
        showApp();
    }
})();
