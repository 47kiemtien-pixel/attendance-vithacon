const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const {
    mergeZaloAttendanceConfig,
    resolveEffectiveTargetGroup,
    parseZaloAliases,
    normalizeViSearchText,
    matchWorkerByZaloSender,
    getVietnamClockInfo,
    compareWatermarkAndSendTime,
    computeCachAAttendance,
    formatZaloBotReplyMessage
} = require('../stores/zalo-attendance');
const { extractWatermarkFromImage } = require('./watermark-ocr');
const { sendZaloGroupNotification } = require('./zalo-bot-notifier');

const MAX_DECODED_IMAGE_BYTES = 10 * 1024 * 1024;
const HEARTBEAT_ONLINE_WINDOW_MS = 90 * 1000;

function detectImageExtension(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
    if (
        buffer.slice(0, 4).toString('ascii') === 'RIFF'
        && buffer.slice(8, 12).toString('ascii') === 'WEBP'
    ) {
        return 'webp';
    }
    return null;
}

function decodeBase64Image(rawInput) {
    const raw = String(rawInput || '').trim();
    if (!raw) return null;
    const stripped = raw.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/i, '');
    const buffer = Buffer.from(stripped, 'base64');
    if (!buffer.length || buffer.length > MAX_DECODED_IMAGE_BYTES) return null;
    const ext = detectImageExtension(buffer);
    if (!ext) return null;
    return { buffer, ext };
}

function safeReadJson(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return fallback;
    }
}

function safeWriteJson(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function registerZaloAttendanceRoutes(app, { store, dataDir, uploadsDir }) {
    const resolvedUploadsDir = uploadsDir || path.join(dataDir, 'uploads', 'attendance-photos');
    const watcherDir = path.join(dataDir, 'zalo-watcher');
    const statusFile = path.join(watcherDir, 'status.json');
    const commandFile = path.join(watcherDir, 'command.json');
    const qrFile = path.join(watcherDir, 'qr.png');
    const activityFile = path.join(watcherDir, 'activity.json');

    fs.mkdirSync(resolvedUploadsDir, { recursive: true });
    fs.mkdirSync(watcherDir, { recursive: true });

    function appendActivity(entry) {
        const list = safeReadJson(activityFile, []);
        const next = [{
            id: crypto.randomUUID(),
            at: new Date().toISOString(),
            ...entry
        }, ...(Array.isArray(list) ? list : [])].slice(0, 25);
        safeWriteJson(activityFile, next);
        return next;
    }

    function readWatcherStatus() {
        const raw = safeReadJson(statusFile, {
            state: 'offline',
            accountName: '',
            activeGroup: '',
            availableGroups: [],
            lastError: '',
            lastHeartbeatAt: null,
            lastScanAt: null,
            processedCount: 0
        });
        const hbMs = raw.lastHeartbeatAt ? new Date(raw.lastHeartbeatAt).getTime() : 0;
        const isOnline = Boolean(hbMs && Date.now() - hbMs <= HEARTBEAT_ONLINE_WINDOW_MS);
        return {
            ...raw,
            online: isOnline,
            effectiveState: isOnline ? (raw.state || 'starting') : 'offline'
        };
    }

    app.get('/api/zalo-attendance/photos/:filename', (req, res) => {
        const filename = String(req.params.filename || '');
        if (!/^[a-zA-Z0-9._-]+$/.test(filename)) {
            return res.status(400).json({ error: 'Invalid filename' });
        }
        const resolvedPath = path.resolve(resolvedUploadsDir, filename);
        if (!resolvedPath.startsWith(path.resolve(resolvedUploadsDir))) {
            return res.status(403).json({ error: 'Forbidden' });
        }
        if (!fs.existsSync(resolvedPath)) {
            return res.status(404).end();
        }
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        return res.sendFile(resolvedPath);
    });

    app.use('/uploads/attendance-photos', express.static(resolvedUploadsDir, {
        setHeaders: (res) => {
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        }
    }));

    app.get('/api/zalo-attendance/status', async (req, res) => {
        try {
            const settings = await store.getSettings();
            const config = mergeZaloAttendanceConfig(settings?.zaloAttendance);
            const activeTargetGroup = resolveEffectiveTargetGroup(config);
            const watcher = readWatcherStatus();
            const unmatched = typeof store.getZaloUnmatched === 'function' ? await store.getZaloUnmatched() : [];
            const activity = safeReadJson(activityFile, []);

            res.json({
                config,
                activeTargetGroup,
                watcher,
                hasQr: fs.existsSync(qrFile) && watcher.effectiveState === 'qr_required',
                unmatchedCount: unmatched.length,
                activity: Array.isArray(activity) ? activity.slice(0, 12) : []
            });
        } catch (err) {
            console.error('Zalo status error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/zalo-attendance/config', async (req, res) => {
        try {
            const currentSettings = await store.getSettings();
            const nextConfig = mergeZaloAttendanceConfig(req.body, currentSettings?.zaloAttendance);
            await store.saveSettings({
                ...currentSettings,
                zaloAttendance: nextConfig
            });
            appendActivity({
                type: 'config',
                message: `Cập nhật cấu hình Zalo (${nextConfig.mode === 'production' ? 'Nhóm Thật' : 'Nhóm Test'}: "${resolveEffectiveTargetGroup(nextConfig) || 'Chưa đặt'}")`
            });
            res.json({
                success: true,
                config: nextConfig,
                activeTargetGroup: resolveEffectiveTargetGroup(nextConfig)
            });
        } catch (err) {
            console.error('Zalo config save error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/zalo-attendance/qr', (req, res) => {
        if (!fs.existsSync(qrFile)) {
            return res.status(404).json({ error: 'QR not available' });
        }
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        return res.sendFile(qrFile);
    });

    app.post('/api/zalo-attendance/command', (req, res) => {
        const action = String(req.body?.action || '').trim();
        if (!['open-login', 'scan-now', 'logout'].includes(action)) {
            return res.status(400).json({ error: 'Unsupported command action' });
        }
        const command = {
            id: crypto.randomUUID(),
            action,
            requestedAt: new Date().toISOString()
        };
        safeWriteJson(commandFile, command);
        appendActivity({ type: 'command', message: `Đã gửi lệnh "${action}" tới Zalo Watcher.` });
        return res.json({ success: true, command });
    });

    app.post('/api/zalo-attendance/heartbeat', async (req, res) => {
        try {
            const payload = req.body || {};
            const state = String(payload.state || 'starting');
            const prevStatus = safeReadJson(statusFile, {});

            if (payload.qrBase64 && state === 'qr_required') {
                const decoded = decodeBase64Image(payload.qrBase64);
                if (decoded) {
                    fs.writeFileSync(qrFile, decoded.buffer);
                }
            } else if (state === 'logged_in' && fs.existsSync(qrFile)) {
                try { fs.unlinkSync(qrFile); } catch {}
            }

            const nextStatus = {
                state,
                accountName: payload.accountName !== undefined ? String(payload.accountName || '') : (prevStatus.accountName || ''),
                activeGroup: payload.activeGroup !== undefined ? String(payload.activeGroup || '') : (prevStatus.activeGroup || ''),
                availableGroups: Array.isArray(payload.availableGroups)
                    ? payload.availableGroups.map((g) => String(g || '').trim()).filter(Boolean).slice(0, 60)
                    : (prevStatus.availableGroups || []),
                lastError: payload.lastError !== undefined ? String(payload.lastError || '') : '',
                lastScanAt: payload.lastScanAt || prevStatus.lastScanAt || null,
                processedCount: payload.processedCount !== undefined ? Number(payload.processedCount || 0) : Number(prevStatus.processedCount || 0),
                lastHeartbeatAt: new Date().toISOString()
            };
            safeWriteJson(statusFile, nextStatus);

            let pendingCommand = null;
            if (fs.existsSync(commandFile)) {
                pendingCommand = safeReadJson(commandFile, null);
                try { fs.unlinkSync(commandFile); } catch {}
            }

            const settings = await store.getSettings();
            const config = mergeZaloAttendanceConfig(settings?.zaloAttendance);

            res.json({
                ok: true,
                config,
                activeTargetGroup: resolveEffectiveTargetGroup(config),
                pendingCommand
            });
        } catch (err) {
            console.error('Zalo heartbeat error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/zalo-attendance/ingest', async (req, res) => {
        try {
            const {
                senderName = '',
                groupName = '',
                capturedAt = '',
                caption = '',
                messageKey = '',
                imageBase64 = '',
                dateStr: requestedDateStr = '',
                skipBotReply = false,
                skipOcr = false,
                watermarkOverride = null,
                allowMismatchAuto = false
            } = req.body || {};

            const decoded = decodeBase64Image(imageBase64);
            if (!decoded) {
                return res.status(400).json({ error: 'Ảnh không hợp lệ hoặc vượt quá 10MB (chỉ hỗ trợ JPG/PNG/WEBP).' });
            }

            const settings = await store.getSettings();
            const zaloConfig = mergeZaloAttendanceConfig(settings?.zaloAttendance);
            const clockInfo = getVietnamClockInfo(capturedAt, zaloConfig.morningCutoffHour);
            const sendDateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(requestedDateStr || ''))
                ? String(requestedDateStr)
                : clockInfo.dateStr;

            const hash = crypto.createHash('sha256').update(decoded.buffer).digest('hex');
            const filename = `${sendDateStr}-${hash.slice(0, 16)}.${decoded.ext}`;
            const filePath = path.join(resolvedUploadsDir, filename);
            if (!fs.existsSync(filePath)) {
                fs.writeFileSync(filePath, decoded.buffer);
            }
            const photoUrl = `/api/zalo-attendance/photos/${filename}`;
            const cleanSender = String(senderName || '').trim();
            const cleanCaption = String(caption || '').trim();
            const cleanGroup = String(groupName || '').trim();
            const cleanMessageKey = String(messageKey || '').trim();

            const watermark = (watermarkOverride && typeof watermarkOverride === 'object')
                ? watermarkOverride
                : (skipOcr ? { detected: false } : await extractWatermarkFromImage(filePath));

            const comparison = compareWatermarkAndSendTime({
                sendClockInfo: { ...clockInfo, dateStr: sendDateStr },
                watermark,
                morningCutoffHour: zaloConfig.morningCutoffHour
            });

            const effectiveDateStr = comparison.effectiveDateStr;
            const photoItem = {
                id: `${effectiveDateStr}-${hash.slice(0, 12)}`,
                url: photoUrl,
                session: comparison.effectiveSession,
                capturedAt: watermark?.watermarkCapturedAt || clockInfo.isoUtc,
                timeLabel: comparison.effectiveTimeLabel,
                caption: cleanCaption,
                senderName: cleanSender,
                hash,
                messageKey: cleanMessageKey,
                watermarkDateStr: comparison.watermarkDateStr,
                watermarkTimeLabel: comparison.watermarkTimeLabel,
                sendDateStr: comparison.sendDateStr,
                sendTimeLabel: comparison.sendTimeLabel,
                diffMinutes: comparison.diffMinutes,
                verificationStatus: comparison.verificationStatus,
                verificationNote: comparison.verificationNote,
                appHint: comparison.appHint
            };

            const workers = await store.getWorkers();
            const match = matchWorkerByZaloSender(workers, cleanSender);

            if (!match.matched || !match.worker) {
                const queueRes = await store.addZaloUnmatched({
                    senderName: cleanSender || 'Không rõ tên',
                    dateStr: sendDateStr,
                    session: comparison.effectiveSession,
                    timeLabel: comparison.effectiveTimeLabel,
                    capturedAt: photoItem.capturedAt,
                    caption: cleanCaption,
                    photoUrl,
                    hash,
                    messageKey: cleanMessageKey,
                    groupName: cleanGroup,
                    candidates: match.candidates,
                    reason: match.reason,
                    meta: comparison
                });
                if (queueRes.added) {
                    appendActivity({
                        type: 'unmatched',
                        message: `Ảnh lúc ${clockInfo.timeLabel} từ "${cleanSender || 'Không rõ tên'}" chưa khớp thợ nào${comparison.watermarkTimeLabel ? ` (ảnh ${comparison.watermarkTimeLabel} ${comparison.watermarkDateStr})` : ''}.`
                    });
                }
                return res.json({
                    success: true,
                    matched: false,
                    queued: queueRes.added,
                    reason: match.reason,
                    candidates: match.candidates,
                    unmatched: queueRes.item,
                    watermark,
                    comparison,
                    photoUrl
                });
            }

            if (comparison.requiresReview && !allowMismatchAuto) {
                const queueRes = await store.addZaloUnmatched({
                    senderName: cleanSender || match.worker.name,
                    dateStr: sendDateStr,
                    session: comparison.effectiveSession,
                    timeLabel: comparison.effectiveTimeLabel,
                    capturedAt: photoItem.capturedAt,
                    caption: cleanCaption,
                    photoUrl,
                    hash,
                    messageKey: cleanMessageKey,
                    groupName: cleanGroup,
                    candidates: [{ id: match.worker.id, name: match.worker.name, score: match.score || 100 }],
                    reason: comparison.verificationStatus,
                    meta: {
                        ...comparison,
                        matchedWorkerId: match.worker.id,
                        matchedWorkerName: match.worker.name
                    }
                });
                if (queueRes.added) {
                    appendActivity({
                        type: 'mismatch',
                        message: `${match.worker.name}: ${comparison.verificationNote}`
                    });
                }
                return res.json({
                    success: true,
                    matched: true,
                    queuedForReview: true,
                    queued: queueRes.added,
                    worker: { id: match.worker.id, name: match.worker.name },
                    reason: comparison.verificationStatus,
                    unmatched: queueRes.item,
                    watermark,
                    comparison,
                    photoUrl
                });
            }

            const existingRecord = typeof store.getAttendanceRecord === 'function'
                ? await store.getAttendanceRecord(effectiveDateStr, match.worker.id)
                : null;

            const result = computeCachAAttendance({
                existingRecord,
                worker: match.worker,
                photo: photoItem
            });

            if (result.updated) {
                await store.upsertAttendanceRecord(effectiveDateStr, match.worker.id, result.nextRecord);
                appendActivity({
                    type: 'attendance',
                    message: `${match.worker.name}: ${result.action} (${result.ruleApplied}) · ${comparison.verificationNote}`
                });
            }

            let botReply = { sent: false, reason: 'disabled' };
            if (!skipBotReply && zaloConfig.autoReplyInGroup && result.updated) {
                const text = formatZaloBotReplyMessage({
                    worker: match.worker,
                    dateStr: effectiveDateStr,
                    result,
                    photo: photoItem
                });
                botReply = await sendZaloGroupNotification({
                    mode: zaloConfig.mode,
                    text
                });
            }

            return res.json({
                success: true,
                matched: true,
                worker: { id: match.worker.id, name: match.worker.name },
                matchType: match.matchType,
                dateStr: effectiveDateStr,
                photoUrl,
                watermark,
                comparison,
                ...result,
                botReply
            });
        } catch (err) {
            console.error('Zalo ingest error:', err);
            return res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/zalo-attendance/unmatched', async (req, res) => {
        try {
            const list = typeof store.getZaloUnmatched === 'function' ? await store.getZaloUnmatched() : [];
            res.json(list);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/zalo-attendance/unmatched/:id/assign', async (req, res) => {
        try {
            const unmatched = typeof store.getZaloUnmatchedById === 'function'
                ? await store.getZaloUnmatchedById(req.params.id)
                : null;
            if (!unmatched) {
                return res.status(404).json({ error: 'Không tìm thấy ảnh chờ gán.' });
            }

            const workerId = String(req.body?.workerId || '').trim();
            const saveAlias = req.body?.saveAlias !== false;
            const targetDateChoice = String(req.body?.targetDate || '').trim();
            const settings = await store.getSettings();
            const zaloConfig = mergeZaloAttendanceConfig(settings?.zaloAttendance);
            const workers = await store.getWorkers();
            const worker = workers.find((w) => String(w.id) === workerId);
            if (!worker) {
                return res.status(404).json({ error: 'Không tìm thấy công nhân đã chọn.' });
            }

            const isMismatchReview = unmatched.reason === 'date_mismatch' || unmatched.reason === 'time_ahead';
            let updatedWorker = worker;
            if (saveAlias && !isMismatchReview && unmatched.senderName && unmatched.senderName !== 'Không rõ tên') {
                const existingAliases = parseZaloAliases(worker.zaloNames);
                const senderNorm = normalizeViSearchText(unmatched.senderName);
                const hasAlias = existingAliases.some((a) => normalizeViSearchText(a) === senderNorm);
                if (!hasAlias && senderNorm) {
                    const nextZaloNames = [...existingAliases, unmatched.senderName].join(', ');
                    updatedWorker = await store.updateWorker(worker.id, {
                        ...worker,
                        zaloNames: nextZaloNames
                    }) || worker;
                }
            }

            const meta = unmatched.meta || {};
            const useWatermarkDate = targetDateChoice === 'watermark' && /^\d{4}-\d{2}-\d{2}$/.test(String(meta.watermarkDateStr || ''));
            const chosenDateStr = useWatermarkDate
                ? meta.watermarkDateStr
                : (/^\d{4}-\d{2}-\d{2}$/.test(targetDateChoice) ? targetDateChoice : unmatched.dateStr);

            const effectiveTimeLabel = (useWatermarkDate && meta.watermarkTimeLabel) ? meta.watermarkTimeLabel : (unmatched.timeLabel || '');
            const hourNum = effectiveTimeLabel ? Number(effectiveTimeLabel.split(':')[0] || 0) : 8;
            const chosenSession = effectiveTimeLabel
                ? (hourNum < Number(zaloConfig.morningCutoffHour || 12) ? 'morning' : 'afternoon')
                : (unmatched.session === 'afternoon' ? 'afternoon' : 'morning');

            const existingRecord = typeof store.getAttendanceRecord === 'function'
                ? await store.getAttendanceRecord(chosenDateStr, worker.id)
                : null;

            const photoItem = {
                id: unmatched.id,
                url: unmatched.photoUrl,
                session: chosenSession,
                capturedAt: unmatched.capturedAt || '',
                timeLabel: effectiveTimeLabel,
                caption: unmatched.caption || '',
                senderName: unmatched.senderName || '',
                hash: unmatched.hash || '',
                messageKey: unmatched.messageKey || '',
                watermarkDateStr: meta.watermarkDateStr || '',
                watermarkTimeLabel: meta.watermarkTimeLabel || '',
                sendDateStr: meta.sendDateStr || unmatched.dateStr,
                sendTimeLabel: meta.sendTimeLabel || unmatched.timeLabel || '',
                diffMinutes: meta.diffMinutes ?? null,
                verificationStatus: meta.verificationStatus || '',
                verificationNote: meta.verificationNote || '',
                appHint: meta.appHint || ''
            };

            const attendanceResult = computeCachAAttendance({
                existingRecord,
                worker: updatedWorker,
                photo: photoItem
            });

            if (attendanceResult.updated) {
                await store.upsertAttendanceRecord(chosenDateStr, worker.id, attendanceResult.nextRecord);
            }
            await store.removeZaloUnmatched(unmatched.id);
            appendActivity({
                type: 'assigned',
                message: `Đã duyệt ảnh "${unmatched.senderName}" vào ngày ${chosenDateStr} cho ${worker.name}.`
            });

            return res.json({
                success: true,
                worker: updatedWorker,
                dateStr: chosenDateStr,
                attendanceResult
            });
        } catch (err) {
            console.error('Assign unmatched photo error:', err);
            return res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/zalo-attendance/unmatched/:id', async (req, res) => {
        try {
            const removed = typeof store.removeZaloUnmatched === 'function'
                ? await store.removeZaloUnmatched(req.params.id)
                : false;
            res.json({ success: removed });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
}

module.exports = {
    registerZaloAttendanceRoutes,
    detectImageExtension,
    decodeBase64Image
};
