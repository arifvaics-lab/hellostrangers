(function (global) {
    'use strict';

    const QUALITY_PRESETS = {
        high: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, maxBitrate: 1500000 },
        medium: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 }, maxBitrate: 700000 },
        low: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15 }, maxBitrate: 250000 }
    };

    class WebRTCManager {
        constructor({ socket, onStatus, onRemoteStream, onError }) {
            this.socket = socket;
            this.onStatus = onStatus || (() => {});
            this.onRemoteStream = onRemoteStream || (() => {});
            this.onError = onError || (() => {});

            this.iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
            this.pc = null;
            this.localStream = null;
            this.remoteStream = null;
            this.roomId = null;
            this.mode = null; // 'voice' | 'video'
            this.facingMode = 'user';
            this.quality = 'medium';
            this.selectedMicId = '';
            this.audioEnabled = true;
            this.videoEnabled = true;
            this.pendingCandidates = [];
            this.reconnectTimer = null;
            this._previewPromise = null;
        }

        setIceServers(servers) {
            if (Array.isArray(servers) && servers.length > 0) {
                this.iceServers = servers;
            }
        }

        setSocket(socket) {
            this.socket = socket;
        }

        async startLocalPreview(mode, localVideoEl = null) {
            if (this._previewPromise && this.mode === mode) {
                return this._previewPromise;
            }
            this.mode = mode;
            const isVideo = mode === 'video';
            const q = QUALITY_PRESETS[this.quality] || QUALITY_PRESETS.medium;

            const audioConstraint = {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true
            };
            if (this.selectedMicId) {
                audioConstraint.deviceId = { exact: this.selectedMicId };
            }

            const constraints = {
                audio: audioConstraint,
                video: isVideo
                    ? {
                        width: q.width,
                        height: q.height,
                        frameRate: q.frameRate,
                        facingMode: this.facingMode
                    }
                    : false
            };

            this._previewPromise = (async () => {
                try {
                    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                        throw new Error('Your browser does not support WebRTC media access (HTTPS required on remote hosts).');
                    }
                    this.stopLocalStream();
                    this.localStream = await navigator.mediaDevices.getUserMedia(constraints);
                    this.audioEnabled = true;
                    this.videoEnabled = isVideo;
                    if (localVideoEl && isVideo) {
                        localVideoEl.srcObject = this.localStream;
                    }
                    return this.localStream;
                } catch (err) {
                    let msg = 'Could not access microphone/camera.';
                    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
                        msg = isVideo
                            ? 'Camera/microphone permission was denied. Please allow access in browser settings.'
                            : 'Microphone permission was denied. Please allow access in browser settings.';
                    } else if (err.name === 'NotFoundError') {
                        msg = isVideo ? 'No camera or microphone found on this device.' : 'No microphone found on this device.';
                    } else if (err.message) {
                        msg = err.message;
                    }
                    this.onError(msg);
                    throw new Error(msg);
                } finally {
                    this._previewPromise = null;
                }
            })();
            return this._previewPromise;
        }

        async listMicrophones() {
            if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
            const devices = await navigator.mediaDevices.enumerateDevices();
            return devices.filter(d => d.kind === 'audioinput');
        }

        async switchMicrophone(deviceId) {
            this.selectedMicId = deviceId || '';
            if (!this.localStream) return;
            try {
                const newStream = await navigator.mediaDevices.getUserMedia({
                    audio: {
                        deviceId: deviceId ? { exact: deviceId } : undefined,
                        echoCancellation: true,
                        noiseSuppression: true,
                        autoGainControl: true
                    }
                });
                const newTrack = newStream.getAudioTracks()[0];
                newTrack.enabled = this.audioEnabled;
                const oldTrack = this.localStream.getAudioTracks()[0];
                if (oldTrack) {
                    this.localStream.removeTrack(oldTrack);
                    oldTrack.stop();
                }
                this.localStream.addTrack(newTrack);
                if (this.pc) {
                    const sender = this.pc.getSenders().find(s => s.track && s.track.kind === 'audio');
                    if (sender) await sender.replaceTrack(newTrack);
                }
            } catch (err) {
                this.onError('Could not switch microphone device.');
            }
        }

        async switchCamera(localVideoEl = null) {
            if (this.mode !== 'video') return;
            this.facingMode = this.facingMode === 'user' ? 'environment' : 'user';
            const q = QUALITY_PRESETS[this.quality] || QUALITY_PRESETS.medium;
            try {
                const stream = await navigator.mediaDevices.getUserMedia({
                    video: {
                        width: q.width,
                        height: q.height,
                        frameRate: q.frameRate,
                        facingMode: { exact: this.facingMode }
                    }
                }).catch(() => navigator.mediaDevices.getUserMedia({
                    video: { width: q.width, height: q.height, facingMode: this.facingMode }
                }));

                const newVideoTrack = stream.getVideoTracks()[0];
                newVideoTrack.enabled = this.videoEnabled;
                if (this.localStream) {
                    const oldTrack = this.localStream.getVideoTracks()[0];
                    if (oldTrack) {
                        this.localStream.removeTrack(oldTrack);
                        oldTrack.stop();
                    }
                    this.localStream.addTrack(newVideoTrack);
                    if (localVideoEl) localVideoEl.srcObject = this.localStream;
                }
                if (this.pc) {
                    const sender = this.pc.getSenders().find(s => s.track && s.track.kind === 'video');
                    if (sender) await sender.replaceTrack(newVideoTrack);
                }
            } catch {
                this.facingMode = this.facingMode === 'user' ? 'environment' : 'user';
                this.onError('Could not switch camera on this device.');
            }
        }

        async setQuality(quality) {
            if (!QUALITY_PRESETS[quality]) return;
            this.quality = quality;
            const q = QUALITY_PRESETS[quality];
            if (this.localStream) {
                const vt = this.localStream.getVideoTracks()[0];
                if (vt && vt.applyConstraints) {
                    vt.applyConstraints({ width: q.width, height: q.height, frameRate: q.frameRate }).catch(() => {});
                }
            }
            if (this.pc) {
                const sender = this.pc.getSenders().find(s => s.track && s.track.kind === 'video');
                if (sender && sender.getParameters && sender.setParameters) {
                    try {
                        const params = sender.getParameters();
                        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
                        params.encodings[0].maxBitrate = q.maxBitrate;
                        await sender.setParameters(params);
                    } catch {
                        // Browser may ignore dynamic bitrate caps
                    }
                }
            }
        }

        toggleAudio() {
            this.audioEnabled = !this.audioEnabled;
            if (this.localStream) {
                this.localStream.getAudioTracks().forEach(t => { t.enabled = this.audioEnabled; });
            }
            if (this.pc) {
                this.pc.getSenders().forEach(s => {
                    if (s.track && s.track.kind === 'audio') {
                        s.track.enabled = this.audioEnabled;
                    }
                });
            }
            this.emitMediaState();
            return this.audioEnabled;
        }

        toggleVideo() {
            this.videoEnabled = !this.videoEnabled;
            if (this.localStream) {
                this.localStream.getVideoTracks().forEach(t => { t.enabled = this.videoEnabled; });
            }
            this.emitMediaState();
            return this.videoEnabled;
        }

        emitMediaState() {
            if (this.socket && this.roomId) {
                this.socket.emit('webrtc:media-state', {
                    roomId: this.roomId,
                    audioEnabled: this.audioEnabled,
                    videoEnabled: this.videoEnabled
                });
            }
        }

        async createPeerConnection(roomId, isInitiator) {
            this.closePeer();
            this.roomId = roomId;
            this.pendingCandidates = [];
            this.remoteStream = new MediaStream();

            const pc = new RTCPeerConnection({ iceServers: this.iceServers });
            this.pc = pc;

            if (this.localStream) {
                this.localStream.getTracks().forEach(track => {
                    pc.addTrack(track, this.localStream);
                });
            }

            pc.ontrack = (event) => {
                if (event.streams && event.streams[0]) {
                    this.remoteStream = event.streams[0];
                } else {
                    this.remoteStream.addTrack(event.track);
                }
                this.onRemoteStream(this.remoteStream);
            };

            pc.onicecandidate = (event) => {
                if (event.candidate && this.socket && this.roomId) {
                    this.socket.emit('webrtc:ice-candidate', {
                        roomId: this.roomId,
                        candidate: event.candidate
                    });
                }
            };

            pc.onconnectionstatechange = () => {
                const state = pc.connectionState;
                this.onStatus(state);
                if (state === 'disconnected' || state === 'failed') {
                    this.scheduleIceRestart(isInitiator);
                } else if (state === 'connected' && this.reconnectTimer) {
                    clearTimeout(this.reconnectTimer);
                    this.reconnectTimer = null;
                }
            };

            pc.oniceconnectionstatechange = () => {
                if (pc.iceConnectionState === 'failed' && isInitiator) {
                    this.attemptIceRestart();
                }
            };

            if (isInitiator) {
                this.onStatus('connecting');
                const offer = await pc.createOffer({
                    offerToReceiveAudio: true,
                    offerToReceiveVideo: this.mode === 'video'
                });
                await pc.setLocalDescription(offer);
                this.socket.emit('webrtc:offer', {
                    roomId: this.roomId,
                    sdp: pc.localDescription
                });
            }
        }

        scheduleIceRestart(isInitiator) {
            if (!isInitiator || this.reconnectTimer) return;
            this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null;
                this.attemptIceRestart();
            }, 2200);
        }

        async attemptIceRestart() {
            if (!this.pc || !this.roomId) return;
            try {
                const offer = await this.pc.createOffer({ iceRestart: true });
                await this.pc.setLocalDescription(offer);
                this.socket.emit('webrtc:offer', {
                    roomId: this.roomId,
                    sdp: this.pc.localDescription
                });
            } catch {
                // Ignore if peer closed during restart
            }
        }

        async handleOffer(roomId, sdp) {
            // If mic prompt is currently in progress, wait briefly so our audio track is included in the answer
            if (this._previewPromise) {
                await this._previewPromise.catch(() => {});
            }
            if (!this.pc || this.roomId !== roomId) {
                await this.createPeerConnection(roomId, false);
            }
            await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
            await this.flushCandidates();
            const answer = await this.pc.createAnswer();
            await this.pc.setLocalDescription(answer);
            this.socket.emit('webrtc:answer', {
                roomId: this.roomId,
                sdp: this.pc.localDescription
            });
        }

        async handleAnswer(roomId, sdp) {
            if (!this.pc || this.roomId !== roomId) return;
            await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
            await this.flushCandidates();
        }

        async handleIceCandidate(roomId, candidate) {
            if (!this.pc || this.roomId !== roomId || !candidate) return;
            if (this.pc.remoteDescription && this.pc.remoteDescription.type) {
                try {
                    await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
                } catch {
                    // Ignore stale candidates
                }
            } else {
                this.pendingCandidates.push(candidate);
            }
        }

        async flushCandidates() {
            while (this.pendingCandidates.length > 0 && this.pc) {
                const c = this.pendingCandidates.shift();
                try {
                    await this.pc.addIceCandidate(new RTCIceCandidate(c));
                } catch {
                    // Ignore stale candidates
                }
            }
        }

        closePeer() {
            if (this.reconnectTimer) {
                clearTimeout(this.reconnectTimer);
                this.reconnectTimer = null;
            }
            if (this.pc) {
                try {
                    this.pc.ontrack = null;
                    this.pc.onicecandidate = null;
                    this.pc.onconnectionstatechange = null;
                    this.pc.close();
                } catch {
                    // Ignore
                }
                this.pc = null;
            }
            this.roomId = null;
            this.remoteStream = null;
            this.pendingCandidates = [];
        }

        stopLocalStream() {
            if (this.localStream) {
                this.localStream.getTracks().forEach(t => t.stop());
                this.localStream = null;
            }
        }

        shutdown() {
            this.closePeer();
            this.stopLocalStream();
        }
    }

    global.WebRTCManager = WebRTCManager;
})(window);
