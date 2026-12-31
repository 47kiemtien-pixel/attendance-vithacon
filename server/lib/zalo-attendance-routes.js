const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const {
    mergeZaloAttendanceConfig,
    sanitizeZaloConfigForClient,
    resolveEffectiveTargetGroup,
    parseZaloAliases,
    normalizeViSearchText,
    matchWorkerByZaloSender,
    getVietnamClockInfo,
    isBeforeMinWorkHour,
    compareWatermarkAndSendTime,
    computeCachAAttendance,
    removePhotoFromAttendanceRecord,
    appendCaptionSegment,
    attachWorkerNoteToAttendanceRecord,
    classifyZaloNoteException,
    buildZaloExceptionQueueItem,
    resolveZaloExceptionApproval,
    formatZaloBotReplyMessage,
    buildDailyZaloSummary
} = require('../stores/zalo-attendance');
const { extractWatermarkFromImage } = require('./watermark-ocr');
const { sendZaloGroupNotification } = require('./zalo-bot-notifier');
const {
    resolveAiCredentials,
    resolveGeminiApiKey,
    inspectImageBinarySignals,
    testGeminiApiKey,
    auditAttendancePhotoWithGemini
} = require('./ai-image-auditor');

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

function registerZaloAttendanceRoutes(app, { store, dataDir, uploadsDir, realtimeHub }) {
    const emitRealtime = (topics, meta = {}) => {
        realtimeHub?.emitChange?.(topics, meta);
    };
    const resolvedUploadsDir = uploadsDir || path.join(dataDir, 'uploads', 'attendance-photos');
    const watcherDir = path.join(dataDir, 'zalo-watcher');
    const statusFile = path.join(watcherDir, 'status.json');
    const commandFile = path.join(watcherDir, 'command.json');
    const qrFile = path.join(watcherDir, 'qr.png');
    const activityFile = path.join(watcherDir, 'activity.json');
    const pendingNotesFile = path.join(watcherDir, 'pending-notes.json');

    fs.mkdirSync(resolvedUploadsDir, { recursive: true });
    fs.mkdirSync(watcherDir, { recursive: true });

    function loadPendingNotesMap(keepDateStr = '') {
        const raw = safeReadJson(pendingNotesFile, {});
        if (!raw || typeof raw !== 'object') return {};
        const next = {};
        for (const [k, list] of Object.entries(raw)) {
            if (!Array.isArray(list) || list.length === 0) continue;
            if (keepDateStr && !k.startsWith(`${keepDateStr}:`)) continue;
            next[k] = list;
        }
        return next;
    }

    function pushPendingWorkerNote(dateStr, workerId, noteEntry) {
        const map = loadPendingNotesMap(dateStr);
        const key = `${dateStr}:${workerId}`;
        const list = Array.isArray(map[key]) ? map[key] : [];
        const normText = normalizeViSearchText(noteEntry.text);
        const dup = list.some((n) => (
            (noteEntry.messageKey && n.messageKey === noteEntry.messageKey)
            || normalizeViSearchText(n.text) === normText
        ));
        if (dup) return false;
        map[key] = [...list, noteEntry].slice(-12);
        safeWriteJson(pendingNotesFile, map);
        return true;
    }

    function popPendingWorkerNotes(dateStr, workerId) {
        const map = loadPendingNotesMap();
        const key = `${dateStr}:${workerId}`;
        const list = Array.isArray(map[key]) ? map[key] : [];
        if (list.length > 0) {
            delete map[key];
            safeWriteJson(pendingNotesFile, map);
        }
        return list;
    }

    async function enqueueWorkerNoteExceptionIfNeeded({
        worker,
        senderName,
        dateStr,
        timeLabel,
        capturedAt,
        text,
        messageKey,
        existingRecord,
        groupName = ''
    }) {
        if (!worker || typeof store.addZaloUnmatched !== 'function') {
            return { flagged: false };
        }
        const classification = classifyZaloNoteException({ text, timeLabel, existingRecord });
        if (!classification.isException) {
            return { flagged: false };
        }

        const unmatchedList = typeof store.getZaloUnmatched === 'function' ? await store.getZaloUnmatched() : [];
        const cleanKey = String(messageKey || '').trim();
        const existingOpen = unmatchedList.find((u) => (
            u.reason === 'note_exception'
            && u.dateStr === dateStr
            && String(u.meta?.matchedWorkerId || '') === String(worker.id)
        ));

        if (existingOpen) {
            const existingKeys = Array.isArray(existingOpen.meta?.noteKeys) ? existingOpen.meta.noteKeys : [];
            if (cleanKey && (existingOpen.messageKey === cleanKey || existingKeys.includes(cleanKey))) {
                return { flagged: true, updated: false, item: existingOpen, classification };
            }
            const nextCaption = appendCaptionSegment(existingOpen.caption, classification.cleanText, timeLabel, existingOpen.timeLabel);
            if (nextCaption === String(existingOpen.caption || '').trim()) {
                return { flagged: true, updated: false, item: existingOpen, classification };
            }
            if (typeof store.updateZaloUnmatchedCaption === 'function') {
                const updated = await store.updateZaloUnmatchedCaption(existingOpen.id, nextCaption, {
                    exceptionType: classification.exceptionType,
                    shortLabel: classification.shortLabel,
                    verificationNote: classification.verificationNote,
                    noteKeys: cleanKey ? Array.from(new Set([...existingKeys, cleanKey])).slice(-20) : existingKeys
                });
                appendActivity({
                    type: 'mismatch',
                    message: `Phát sinh (${worker.name} · ${timeLabel}): "${classification.cleanText}"`
                });
                emitRealtime(['unmatched', 'zalo_status'], { source: 'zalo_note_exception', dateStr, workerId: worker.id });
                return { flagged: true, updated: true, item: updated || existingOpen, classification };
            }
            return { flagged: true, updated: false, item: existingOpen, classification };
        }

        const queueItem = buildZaloExceptionQueueItem({
            worker,
            senderName,
            dateStr,
            timeLabel,
            capturedAt,
            messageKey: cleanKey,
            groupName,
            existingRecord,
            classification
        });
        const queueRes = await store.addZaloUnmatched(queueItem);
        if (queueRes.added) {
            appendActivity({
                type: 'mismatch',
                message: `Phát sinh cần duyệt (${worker.name} · ${timeLabel}): "${classification.cleanText}"`
            });
            emitRealtime(['unmatched', 'zalo_status'], { source: 'zalo_note_exception', dateStr, workerId: worker.id });
        }
        return { flagged: true, updated: queueRes.added, item: queueRes.item, classification };
    }

    async function refreshPlaceholderExceptionWithPhoto({ worker, dateStr, existingRecord, photoUrl, cleanGroup = '' }) {
        if (!worker || typeof store.getZaloUnmatched !== 'function' || typeof store.removeZaloUnmatched !== 'function') {
            return;
        }
        const list = await store.getZaloUnmatched();
        const placeholderItem = list.find((u) => (
            u.reason === 'note_exception'
            && u.dateStr === dateStr
            && String(u.meta?.matchedWorkerId || '') === String(worker.id)
            && String(u.photoUrl || '').startsWith('data:')
        ));
        if (!placeholderItem) return;

        const refreshedClassification = classifyZaloNoteException({
            text: placeholderItem.caption,
            timeLabel: placeholderItem.timeLabel,
            existingRecord
        });
        if (!refreshedClassification.isException) return;

        await store.removeZaloUnmatched(placeholderItem.id);
        const rebuiltItem = buildZaloExceptionQueueItem({
            worker,
            senderName: placeholderItem.meta?.rawSenderName || worker.name,
            dateStr,
            timeLabel: placeholderItem.timeLabel,
            capturedAt: placeholderItem.capturedAt,
            messageKey: placeholderItem.messageKey,
            groupName: cleanGroup || placeholderItem.groupName,
            existingRecord,
            classification: refreshedClassification
        });
        if (photoUrl) rebuiltItem.photoUrl = photoUrl;
        await store.addZaloUnmatched(rebuiltItem);
        emitRealtime(['unmatched', 'zalo_status'], { source: 'zalo_auto', dateStr, workerId: worker.id });
    }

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
                config: sanitizeZaloConfigForClient(config),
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
            emitRealtime(['zalo_status', 'settings']);
            res.json({
                success: true,
                config: sanitizeZaloConfigForClient(nextConfig),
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

            const hadQrBefore = fs.existsSync(qrFile);
            let qrUpdated = false;
            if (payload.qrBase64 && state === 'qr_required') {
                const decoded = decodeBase64Image(payload.qrBase64);
                if (decoded) {
                    fs.writeFileSync(qrFile, decoded.buffer);
                    qrUpdated = !hadQrBefore;
                }
            } else if (state === 'logged_in' && hadQrBefore) {
                try { fs.unlinkSync(qrFile); } catch {}
                qrUpdated = true;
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

            const watcherChanged =
                qrUpdated ||
                prevStatus.state !== nextStatus.state ||
                prevStatus.activeGroup !== nextStatus.activeGroup ||
                Number(prevStatus.processedCount || 0) !== nextStatus.processedCount ||
                String(prevStatus.lastError || '') !== nextStatus.lastError;
            if (watcherChanged) {
                emitRealtime(['zalo_status']);
            }

            let pendingCommand = null;
            if (fs.existsSync(commandFile)) {
                pendingCommand = safeReadJson(commandFile, null);
                try { fs.unlinkSync(commandFile); } catch {}
            }

            const settings = await store.getSettings();
            const config = mergeZaloAttendanceConfig(settings?.zaloAttendance);

            res.json({
                ok: true,
                config: sanitizeZaloConfigForClient(config),
                activeTargetGroup: resolveEffectiveTargetGroup(config),
                pendingCommand
            });
        } catch (err) {
            console.error('Zalo heartbeat error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/zalo-attendance/ai-test-key', async (req, res) => {
        try {
            const settings = await store.getSettings();
            const zaloConfig = mergeZaloAttendanceConfig(settings?.zaloAttendance);
            const creds = resolveAiCredentials(zaloConfig);
            const candidateKey = String(req.body?.apiKey || '').trim() || creds.apiKey;
            const candidateModel = String(req.body?.model || '').trim() || (req.body?.apiKey ? '' : creds.model);
            const result = await testGeminiApiKey({
                apiKey: candidateKey,
                model: candidateModel,
                provider: zaloConfig.aiProvider
            });
            res.status(result.ok ? 200 : 400).json(result);
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    app.post('/api/zalo-attendance/ai-test', async (req, res) => {
        try {
            const { imageBase64 = '', dateStr = '', timeLabel = '', skipAi = false } = req.body || {};
            const decoded = decodeBase64Image(imageBase64);
            if (!decoded) {
                return res.status(400).json({ error: 'Ảnh không hợp lệ hoặc vượt quá 10MB (chỉ hỗ trợ JPG/PNG/WEBP).' });
            }

            const settings = await store.getSettings();
            const zaloConfig = mergeZaloAttendanceConfig(settings?.zaloAttendance);
            const clockInfo = getVietnamClockInfo(null, zaloConfig.morningCutoffHour);
            const testDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '')) ? String(dateStr) : clockInfo.dateStr;
            const testTime = /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(timeLabel || '')) ? String(timeLabel) : clockInfo.timeLabel;

            const binarySignals = inspectImageBinarySignals(decoded.buffer, decoded.ext);
            const tmpFile = path.join(resolvedUploadsDir, `_tmp-audit-${crypto.randomUUID()}.${decoded.ext}`);
            let watermark = { detected: false };
            try {
                fs.writeFileSync(tmpFile, decoded.buffer);
                watermark = await extractWatermarkFromImage(tmpFile);
            } finally {
                try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
            }

            const creds = resolveAiCredentials(zaloConfig);
            const aiAudit = (!skipAi && creds.apiKey)
                ? await auditAttendancePhotoWithGemini({
                    buffer: decoded.buffer,
                    ext: decoded.ext,
                    apiKey: creds.apiKey,
                    provider: creds.provider,
                    model: creds.model,
                    workerName: 'Ảnh kiểm thử',
                    sendDateStr: testDate,
                    sendTimeLabel: testTime,
                    watermark
                })
                : { audited: false, verdict: 'unscanned', reason: creds.apiKey ? 'skipped' : 'missing_api_key', confidence: 0, summaryVi: creds.apiKey ? 'Đã bỏ qua AI.' : 'Chưa cấu hình AI API Key.' };

            if (!watermark.detected && aiAudit.audited && (aiAudit.detectedDate || aiAudit.detectedTime)) {
                watermark = {
                    detected: true,
                    watermarkDateStr: aiAudit.detectedDate || '',
                    watermarkTimeLabel: aiAudit.detectedTime || '',
                    watermarkCapturedAt: (aiAudit.detectedDate && aiAudit.detectedTime) ? `${aiAudit.detectedDate}T${aiAudit.detectedTime}:00+07:00` : '',
                    appHint: aiAudit.detectedApp || watermark.appHint || '',
                    rawText: watermark.rawText || ''
                };
            }

            const comparison = compareWatermarkAndSendTime({
                sendClockInfo: { ...clockInfo, dateStr: testDate, timeLabel: testTime },
                watermark,
                morningCutoffHour: zaloConfig.morningCutoffHour,
                delayedThresholdMinutes: zaloConfig.maxSendDelayMinutes,
                requireReviewOnDelay: zaloConfig.requireReviewOnDelay
            });

            const aiNotConstruction = Boolean(aiAudit.audited && aiAudit.isConstructionScene === false);
            const aiSuspicious = Boolean(aiAudit.audited && (aiNotConstruction || aiAudit.verdict === 'fake' || (aiAudit.verdict === 'suspicious' && aiAudit.confidence >= 50)));
            const beforeMinWorkHour = comparison.verificationStatus !== 'date_mismatch'
                && isBeforeMinWorkHour(comparison.effectiveTimeLabel, zaloConfig.minWorkHour);
            return res.json({
                binarySignals,
                watermark,
                comparison,
                aiAudit,
                beforeMinWorkHour,
                flaggedForReview: Boolean(binarySignals.suspiciousMetadata || aiSuspicious || comparison.requiresReview || beforeMinWorkHour)
            });
        } catch (err) {
            console.error('AI test error:', err);
            return res.status(500).json({ error: err.message });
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
                skipAi = false,
                watermarkOverride = null,
                aiAuditOverride = null,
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

            const binarySignals = inspectImageBinarySignals(decoded.buffer, decoded.ext);

            let watermark = (watermarkOverride && typeof watermarkOverride === 'object')
                ? watermarkOverride
                : (skipOcr ? { detected: false } : await extractWatermarkFromImage(filePath));

            const workers = await store.getWorkers();
            const match = matchWorkerByZaloSender(workers, cleanSender);
            const preComparison = compareWatermarkAndSendTime({
                sendClockInfo: { ...clockInfo, dateStr: sendDateStr },
                watermark,
                morningCutoffHour: zaloConfig.morningCutoffHour,
                delayedThresholdMinutes: zaloConfig.maxSendDelayMinutes,
                requireReviewOnDelay: zaloConfig.requireReviewOnDelay
            });

            if (
                preComparison.verificationStatus !== 'date_mismatch'
                && isBeforeMinWorkHour(preComparison.effectiveTimeLabel, zaloConfig.minWorkHour)
            ) {
                const whoLabel = match.worker?.name || cleanSender || 'Không rõ tên';
                appendActivity({
                    type: 'ignored',
                    message: `Bỏ qua ảnh của ${whoLabel} lúc ${preComparison.effectiveTimeLabel} (trước ${String(zaloConfig.minWorkHour).padStart(2, '0')}:00).`
                });
                emitRealtime(['zalo_status'], { source: 'zalo_auto', dateStr: sendDateStr });
                return res.json({
                    success: true,
                    matched: Boolean(match.matched && match.worker),
                    ignored: true,
                    reason: 'before_work_start',
                    minWorkHour: zaloConfig.minWorkHour,
                    timeLabel: preComparison.effectiveTimeLabel,
                    photoUrl
                });
            }

            const unmatchedExisting = typeof store.getZaloUnmatched === 'function' ? await store.getZaloUnmatched() : [];
            const dedupKey = cleanMessageKey || hash;
            const alreadyInQueue = unmatchedExisting.some(
                (item) => (cleanMessageKey && item.messageKey === cleanMessageKey) || (item.hash === hash && item.dateStr === sendDateStr)
            );
            const existingDayRec = match.matched && match.worker && typeof store.getAttendanceRecord === 'function'
                ? await store.getAttendanceRecord(sendDateStr, match.worker.id)
                : null;
            const alreadyInRecord = Boolean(
                Array.isArray(existingDayRec?.photos) &&
                existingDayRec.photos.some((p) => (p.messageKey || p.hash || p.url) === dedupKey)
            );

            let aiAudit = aiAuditOverride && typeof aiAuditOverride === 'object' ? aiAuditOverride : null;
            const creds = resolveAiCredentials(zaloConfig);
            if (!aiAudit && !skipAi && !alreadyInQueue && !alreadyInRecord && zaloConfig.aiAuditEnabled !== false && creds.apiKey) {
                const previousPhotos = (Array.isArray(existingDayRec?.photos) ? existingDayRec.photos : [])
                    .filter((p) => p.hash !== hash && p.url)
                    .slice(-1)
                    .map((p) => ({
                        filePath: path.join(resolvedUploadsDir, path.basename(String(p.url))),
                        session: p.session,
                        timeLabel: p.timeLabel
                    }));
                aiAudit = await auditAttendancePhotoWithGemini({
                    buffer: decoded.buffer,
                    ext: decoded.ext,
                    apiKey: creds.apiKey,
                    provider: creds.provider,
                    model: creds.model,
                    workerName: match.worker?.name || cleanSender,
                    sendDateStr,
                    sendTimeLabel: clockInfo.timeLabel,
                    watermark,
                    previousPhotos
                });
            }

            if (!watermark.detected && aiAudit?.audited && (aiAudit.detectedDate || aiAudit.detectedTime)) {
                watermark = {
                    detected: true,
                    watermarkDateStr: aiAudit.detectedDate || '',
                    watermarkTimeLabel: aiAudit.detectedTime || '',
                    watermarkCapturedAt: (aiAudit.detectedDate && aiAudit.detectedTime)
                        ? `${aiAudit.detectedDate}T${aiAudit.detectedTime}:00+07:00`
                        : '',
                    appHint: aiAudit.detectedApp || watermark.appHint || '',
                    rawText: watermark.rawText || ''
                };
            }

            const comparison = compareWatermarkAndSendTime({
                sendClockInfo: { ...clockInfo, dateStr: sendDateStr },
                watermark,
                morningCutoffHour: zaloConfig.morningCutoffHour,
                delayedThresholdMinutes: zaloConfig.maxSendDelayMinutes,
                requireReviewOnDelay: zaloConfig.requireReviewOnDelay
            });

            if (
                comparison.verificationStatus !== 'date_mismatch'
                && isBeforeMinWorkHour(comparison.effectiveTimeLabel, zaloConfig.minWorkHour)
            ) {
                const whoLabel = match.worker?.name || cleanSender || 'Không rõ tên';
                appendActivity({
                    type: 'ignored',
                    message: `Bỏ qua ảnh của ${whoLabel} lúc ${comparison.effectiveTimeLabel} (trước ${String(zaloConfig.minWorkHour).padStart(2, '0')}:00).`
                });
                emitRealtime(['zalo_status'], { source: 'zalo_auto', dateStr: comparison.effectiveDateStr });
                return res.json({
                    success: true,
                    matched: Boolean(match.matched && match.worker),
                    ignored: true,
                    reason: 'before_work_start',
                    minWorkHour: zaloConfig.minWorkHour,
                    timeLabel: comparison.effectiveTimeLabel,
                    photoUrl
                });
            }

            const aiNotConstruction = Boolean(aiAudit?.audited && aiAudit.isConstructionScene === false);
            const aiSuspicious = Boolean(
                aiAudit?.audited && (aiNotConstruction || aiAudit.verdict === 'fake' || (aiAudit.verdict === 'suspicious' && aiAudit.confidence >= 50))
            );
            const aiFlagged = Boolean(binarySignals.suspiciousMetadata || aiSuspicious);
            const flagReasons = [];
            if (comparison.requiresReview) flagReasons.push(comparison.verificationNote);
            if (binarySignals.suspiciousMetadata) flagReasons.push(binarySignals.summaryVi);
            if (aiSuspicious) flagReasons.push(`AI (${aiAudit.confidence}%): ${aiAudit.summaryVi}`);
            const combinedVerificationNote = flagReasons.length > 0
                ? flagReasons.join(' · ')
                : comparison.verificationNote;

            const effectiveDateStr = comparison.effectiveDateStr;
            let mergedCaption = cleanCaption;
            const noteKeys = [];
            if (match.matched && match.worker) {
                const preNotes = popPendingWorkerNotes(effectiveDateStr, match.worker.id);
                for (const pn of preNotes) {
                    mergedCaption = appendCaptionSegment(mergedCaption, pn.text, pn.timeLabel, comparison.sendTimeLabel);
                    if (pn.messageKey) noteKeys.push(pn.messageKey);
                }
            }
            const photoItem = {
                id: `${effectiveDateStr}-${hash.slice(0, 12)}`,
                url: photoUrl,
                session: comparison.effectiveSession,
                capturedAt: watermark?.watermarkCapturedAt || clockInfo.isoUtc,
                timeLabel: comparison.effectiveTimeLabel,
                caption: mergedCaption,
                senderName: cleanSender,
                hash,
                messageKey: cleanMessageKey,
                watermarkDateStr: comparison.watermarkDateStr,
                watermarkTimeLabel: comparison.watermarkTimeLabel,
                sendDateStr: comparison.sendDateStr,
                sendTimeLabel: comparison.sendTimeLabel,
                diffMinutes: comparison.diffMinutes,
                verificationStatus: comparison.verificationStatus,
                verificationNote: combinedVerificationNote,
                appHint: comparison.appHint,
                ...(noteKeys.length > 0 ? { noteKeys } : {}),
                ...(aiAudit?.audited ? {
                    aiAudit: {
                        verdict: aiAudit.verdict,
                        confidence: aiAudit.confidence,
                        summaryVi: aiAudit.summaryVi,
                        auditedAt: aiAudit.auditedAt
                    }
                } : {})
            };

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
                    meta: {
                        ...comparison,
                        verificationNote: combinedVerificationNote,
                        binarySignals,
                        ...(aiAudit ? { aiAudit } : {})
                    }
                });
                if (queueRes.added) {
                    appendActivity({
                        type: 'unmatched',
                        message: `Ảnh lúc ${clockInfo.timeLabel} từ "${cleanSender || 'Không rõ tên'}" chưa khớp thợ nào${comparison.watermarkTimeLabel ? ` (ảnh ${comparison.watermarkTimeLabel} ${comparison.watermarkDateStr})` : ''}.`
                    });
                    emitRealtime(['unmatched', 'zalo_status'], { source: 'zalo_auto' });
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
                    aiAudit,
                    binarySignals,
                    photoUrl
                });
            }

            if ((comparison.requiresReview || aiFlagged) && !allowMismatchAuto) {
                const queueReason = aiFlagged && !comparison.requiresReview
                    ? 'ai_suspect'
                    : comparison.verificationStatus;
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
                    reason: queueReason,
                    meta: {
                        ...comparison,
                        verificationNote: combinedVerificationNote,
                        matchedWorkerId: match.worker.id,
                        matchedWorkerName: match.worker.name,
                        binarySignals,
                        ...(aiAudit ? { aiAudit } : {})
                    }
                });
                if (queueRes.added) {
                    appendActivity({
                        type: 'mismatch',
                        message: `${match.worker.name}: ${combinedVerificationNote}`
                    });
                    emitRealtime(['unmatched', 'zalo_status'], { source: 'zalo_auto' });
                }
                return res.json({
                    success: true,
                    matched: true,
                    queuedForReview: true,
                    queued: queueRes.added,
                    worker: { id: match.worker.id, name: match.worker.name },
                    reason: queueReason,
                    unmatched: queueRes.item,
                    watermark,
                    comparison,
                    aiAudit,
                    binarySignals,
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
                await refreshPlaceholderExceptionWithPhoto({
                    worker: match.worker,
                    dateStr: effectiveDateStr,
                    existingRecord: result.nextRecord,
                    photoUrl,
                    cleanGroup
                });
                appendActivity({
                    type: 'attendance',
                    message: `${match.worker.name}: ${result.action} (${result.ruleApplied}) · ${comparison.verificationNote}`
                });
                emitRealtime(['attendance', 'zalo_status'], {
                    source: 'zalo_auto',
                    dateStr: effectiveDateStr,
                    workerId: match.worker.id
                });

                // If AI Vision suffered a transient 429/timeout on ingest, re-audit once asynchronously 22s later
                if (aiAudit?.verdict === 'error' && zaloConfig.aiAuditEnabled !== false && creds.apiKey && !skipAi) {
                    const scheduledDate = effectiveDateStr;
                    const scheduledWorker = { ...match.worker };
                    const scheduledPhoto = { ...photoItem };
                    const scheduledClock = { ...clockInfo, dateStr: sendDateStr };
                    const scheduledWatermark = { ...watermark };
                    setTimeout(async () => {
                        try {
                            if (!fs.existsSync(filePath)) return;
                            const curSettings = await store.getSettings();
                            const curCfg = mergeZaloAttendanceConfig(curSettings?.zaloAttendance);
                            const curCreds = resolveAiCredentials(curCfg);
                            if (curCfg.aiAuditEnabled === false || !curCreds.apiKey) return;

                            const retryAudit = await auditAttendancePhotoWithGemini({
                                buffer: fs.readFileSync(filePath),
                                ext: decoded.ext,
                                apiKey: curCreds.apiKey,
                                provider: curCreds.provider,
                                model: curCreds.model,
                                workerName: scheduledWorker.name,
                                sendDateStr,
                                sendTimeLabel: scheduledClock.timeLabel,
                                watermark: scheduledWatermark
                            });
                            if (!retryAudit?.audited) return;

                            let nextWm = scheduledWatermark;
                            if (!nextWm.detected && (retryAudit.detectedDate || retryAudit.detectedTime)) {
                                nextWm = {
                                    detected: true,
                                    watermarkDateStr: retryAudit.detectedDate || '',
                                    watermarkTimeLabel: retryAudit.detectedTime || '',
                                    watermarkCapturedAt: (retryAudit.detectedDate && retryAudit.detectedTime)
                                        ? `${retryAudit.detectedDate}T${retryAudit.detectedTime}:00+07:00`
                                        : '',
                                    appHint: retryAudit.detectedApp || nextWm.appHint || '',
                                    rawText: nextWm.rawText || ''
                                };
                            }
                            const nextComp = compareWatermarkAndSendTime({
                                sendClockInfo: scheduledClock,
                                watermark: nextWm,
                                morningCutoffHour: curCfg.morningCutoffHour,
                                delayedThresholdMinutes: curCfg.maxSendDelayMinutes,
                                requireReviewOnDelay: curCfg.requireReviewOnDelay
                            });

                            const curRec = await store.getAttendanceRecord(scheduledDate, scheduledWorker.id);
                            if (!curRec) return;

                            const tooEarly = nextComp.verificationStatus !== 'date_mismatch'
                                && isBeforeMinWorkHour(nextComp.effectiveTimeLabel, curCfg.minWorkHour);
                            const retryFlagged = Boolean(
                                retryAudit.isConstructionScene === false
                                || retryAudit.verdict === 'fake'
                                || (retryAudit.verdict === 'suspicious' && retryAudit.confidence >= 50)
                                || nextComp.requiresReview
                            );

                            if (tooEarly || retryFlagged) {
                                const rem = removePhotoFromAttendanceRecord({
                                    existingRecord: curRec,
                                    worker: scheduledWorker,
                                    photoHash: scheduledPhoto.hash,
                                    messageKey: scheduledPhoto.messageKey
                                });
                                if (rem.removed) {
                                    if (rem.deleteRecord && typeof store.deleteAttendanceRecord === 'function') {
                                        await store.deleteAttendanceRecord(scheduledDate, scheduledWorker.id);
                                    } else if (rem.nextRecord) {
                                        await store.upsertAttendanceRecord(scheduledDate, scheduledWorker.id, rem.nextRecord);
                                    }
                                }
                                if (tooEarly) {
                                    appendActivity({
                                        type: 'ignored',
                                        message: `Hậu kiểm: bỏ ảnh ${scheduledWorker.name} (${nextComp.effectiveTimeLabel} trước ${String(curCfg.minWorkHour).padStart(2, '0')}:00).`
                                    });
                                    emitRealtime(['attendance', 'zalo_status'], { dateStr: scheduledDate, workerId: scheduledWorker.id });
                                    return;
                                }
                                const noteText = retryAudit.isConstructionScene === false || retryAudit.verdict === 'fake' || retryAudit.verdict === 'suspicious'
                                    ? `AI (${retryAudit.confidence}%): ${retryAudit.summaryVi}`
                                    : nextComp.verificationNote;
                                if (typeof store.addZaloUnmatched === 'function') {
                                    await store.addZaloUnmatched({
                                        senderName: scheduledPhoto.senderName || scheduledWorker.name,
                                        dateStr: scheduledDate,
                                        session: nextComp.effectiveSession,
                                        timeLabel: nextComp.effectiveTimeLabel,
                                        capturedAt: scheduledPhoto.capturedAt,
                                        caption: scheduledPhoto.caption,
                                        photoUrl: scheduledPhoto.url,
                                        hash: scheduledPhoto.hash,
                                        messageKey: scheduledPhoto.messageKey,
                                        groupName: cleanGroup,
                                        candidates: [{ id: scheduledWorker.id, name: scheduledWorker.name, score: 100 }],
                                        reason: nextComp.requiresReview ? nextComp.verificationStatus : 'ai_suspect',
                                        meta: {
                                            ...nextComp,
                                            verificationNote: noteText,
                                            matchedWorkerId: scheduledWorker.id,
                                            matchedWorkerName: scheduledWorker.name,
                                            binarySignals,
                                            aiAudit: retryAudit
                                        }
                                    });
                                }
                                appendActivity({ type: 'mismatch', message: `${scheduledWorker.name}: ${noteText}` });
                                emitRealtime(['attendance', 'unmatched', 'zalo_status'], { dateStr: scheduledDate, workerId: scheduledWorker.id });
                            } else {
                                const stampedPhotos = (curRec.photos || []).map((p) => (
                                    (p.hash === scheduledPhoto.hash || (scheduledPhoto.messageKey && p.messageKey === scheduledPhoto.messageKey))
                                        ? {
                                            ...p,
                                            aiAudit: {
                                                verdict: retryAudit.verdict,
                                                confidence: retryAudit.confidence,
                                                summaryVi: retryAudit.summaryVi,
                                                auditedAt: retryAudit.auditedAt
                                            }
                                        }
                                        : p
                                ));
                                await store.upsertAttendanceRecord(scheduledDate, scheduledWorker.id, { ...curRec, photos: stampedPhotos });
                            }
                        } catch (err) {
                            console.error('Background AI re-audit error:', err.message);
                        }
                    }, 22000);
                }
            }

            let botReply = { sent: false, reason: zaloConfig.mode === 'production' ? 'blocked_production_read_only' : 'disabled' };
            if (zaloConfig.mode !== 'production' && !skipBotReply && zaloConfig.autoReplyInGroup && result.updated) {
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
                aiAudit,
                binarySignals,
                ...result,
                botReply
            });
        } catch (err) {
            console.error('Zalo ingest error:', err);
            return res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/zalo-attendance/ingest-note', async (req, res) => {
        try {
            const {
                senderName = '',
                capturedAt = '',
                text = '',
                messageKey = '',
                dateStr: requestedDateStr = '',
                forceExceptionQueue = false
            } = req.body || {};

            const cleanSender = String(senderName || '').trim();
            const cleanText = String(text || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
            const cleanMessageKey = String(messageKey || '').trim();
            if (!cleanSender || !cleanText) {
                return res.json({ success: true, matched: false, ignored: true, reason: 'empty_sender_or_text' });
            }

            const settings = await store.getSettings();
            const zaloConfig = mergeZaloAttendanceConfig(settings?.zaloAttendance);
            const clockInfo = getVietnamClockInfo(capturedAt, zaloConfig.morningCutoffHour);
            const targetDateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(requestedDateStr || ''))
                ? String(requestedDateStr)
                : clockInfo.dateStr;

            const workers = await store.getWorkers();
            const match = matchWorkerByZaloSender(workers, cleanSender);
            if (!match.matched || !match.worker) {
                return res.json({
                    success: true,
                    matched: false,
                    ignored: true,
                    reason: 'sender_not_worker'
                });
            }

            const existingRecord = typeof store.getAttendanceRecord === 'function'
                ? await store.getAttendanceRecord(targetDateStr, match.worker.id)
                : null;

            if (existingRecord) {
                const attached = attachWorkerNoteToAttendanceRecord({
                    existingRecord,
                    text: cleanText,
                    timeLabel: clockInfo.timeLabel,
                    messageKey: cleanMessageKey
                });
                const recordForException = attached.updated ? attached.nextRecord : existingRecord;
                if (attached.updated) {
                    await store.upsertAttendanceRecord(targetDateStr, match.worker.id, attached.nextRecord);
                    appendActivity({
                        type: 'note',
                        message: `${match.worker.name} (${clockInfo.timeLabel}): "${cleanText}"`
                    });
                    emitRealtime(['attendance', 'zalo_status'], {
                        source: 'zalo_note',
                        dateStr: targetDateStr,
                        workerId: match.worker.id
                    });
                }
                const exceptionRes = (attached.updated || forceExceptionQueue)
                    ? await enqueueWorkerNoteExceptionIfNeeded({
                        worker: match.worker,
                        senderName: cleanSender,
                        dateStr: targetDateStr,
                        timeLabel: clockInfo.timeLabel,
                        capturedAt: clockInfo.isoUtc,
                        text: cleanText,
                        messageKey: cleanMessageKey,
                        existingRecord: recordForException,
                        groupName: resolveEffectiveTargetGroup(zaloConfig)
                    })
                    : { flagged: false };
                return res.json({
                    success: true,
                    matched: true,
                    action: attached.reason,
                    updated: Boolean(attached.updated || exceptionRes.updated),
                    exceptionFlagged: Boolean(exceptionRes.flagged),
                    exceptionType: exceptionRes.classification?.exceptionType || '',
                    dateStr: targetDateStr,
                    worker: { id: match.worker.id, name: match.worker.name }
                });
            }

            const unmatchedList = typeof store.getZaloUnmatched === 'function' ? await store.getZaloUnmatched() : [];
            const senderNorm = normalizeViSearchText(cleanSender);
            const unmatchedTarget = unmatchedList.find((u) => (
                u.reason !== 'note_exception'
                && u.dateStr === targetDateStr
                && (
                    String(u.meta?.matchedWorkerId || '') === String(match.worker.id)
                    || (senderNorm && normalizeViSearchText(u.senderName) === senderNorm)
                )
            ));
            if (unmatchedTarget && typeof store.updateZaloUnmatchedCaption === 'function') {
                const nextCaption = appendCaptionSegment(unmatchedTarget.caption, cleanText, clockInfo.timeLabel, unmatchedTarget.timeLabel);
                if (nextCaption !== String(unmatchedTarget.caption || '').trim()) {
                    await store.updateZaloUnmatchedCaption(unmatchedTarget.id, nextCaption);
                    emitRealtime(['unmatched', 'zalo_status'], { source: 'zalo_note', dateStr: targetDateStr });
                }
                return res.json({
                    success: true,
                    matched: true,
                    action: 'attached_to_unmatched',
                    updated: true,
                    dateStr: targetDateStr,
                    worker: { id: match.worker.id, name: match.worker.name }
                });
            }

            const buffered = pushPendingWorkerNote(targetDateStr, match.worker.id, {
                text: cleanText,
                timeLabel: clockInfo.timeLabel,
                messageKey: cleanMessageKey
            });
            const exceptionRes = (buffered || forceExceptionQueue)
                ? await enqueueWorkerNoteExceptionIfNeeded({
                    worker: match.worker,
                    senderName: cleanSender,
                    dateStr: targetDateStr,
                    timeLabel: clockInfo.timeLabel,
                    capturedAt: clockInfo.isoUtc,
                    text: cleanText,
                    messageKey: cleanMessageKey,
                    existingRecord: null,
                    groupName: resolveEffectiveTargetGroup(zaloConfig)
                })
                : { flagged: false };
            return res.json({
                success: true,
                matched: true,
                action: buffered ? 'buffered_for_same_day_photo' : 'duplicate_buffered_note',
                updated: Boolean(exceptionRes.updated),
                exceptionFlagged: Boolean(exceptionRes.flagged),
                exceptionType: exceptionRes.classification?.exceptionType || '',
                dateStr: targetDateStr,
                worker: { id: match.worker.id, name: match.worker.name }
            });
        } catch (err) {
            console.error('Zalo ingest-note error:', err);
            return res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/zalo-attendance/daily-summary', async (req, res) => {
        try {
            const [settings, workers, attendanceList, unmatchedList] = await Promise.all([
                store.getSettings(),
                store.getWorkers(),
                store.getAttendance(),
                typeof store.getZaloUnmatched === 'function' ? store.getZaloUnmatched() : []
            ]);
            const config = mergeZaloAttendanceConfig(settings?.zaloAttendance);
            const summary = buildDailyZaloSummary({
                dateStr: String(req.query?.date || '').trim(),
                workers,
                attendanceList,
                unmatchedList,
                config,
                variant: req.query?.variant !== undefined ? Number(req.query.variant) : null
            });
            res.json(summary);
        } catch (err) {
            console.error('Daily Zalo summary error:', err);
            res.status(500).json({ error: err.message });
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

            const isMismatchReview = ['date_mismatch', 'time_ahead', 'delayed_review', 'ai_suspect', 'note_exception'].includes(unmatched.reason);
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

            if (unmatched.reason === 'note_exception') {
                const exceptionResult = resolveZaloExceptionApproval({
                    unmatched,
                    existingRecord,
                    worker: updatedWorker
                });
                if (exceptionResult.updated && exceptionResult.nextRecord) {
                    await store.upsertAttendanceRecord(chosenDateStr, updatedWorker.id, exceptionResult.nextRecord);
                }
                await store.removeZaloUnmatched(unmatched.id);
                appendActivity({
                    type: 'assigned',
                    message: `Đã duyệt phát sinh "${unmatched.caption || meta.shortLabel || ''}" ngày ${chosenDateStr} cho ${updatedWorker.name}.`
                });
                emitRealtime(
                    [
                        'unmatched',
                        'zalo_status',
                        ...(exceptionResult.updated ? ['attendance'] : [])
                    ],
                    { dateStr: chosenDateStr, workerId: updatedWorker.id }
                );
                return res.json({
                    success: true,
                    worker: updatedWorker,
                    dateStr: chosenDateStr,
                    attendanceResult: exceptionResult
                });
            }

            let mergedUnmatchedCaption = unmatched.caption || '';
            const preNotes = popPendingWorkerNotes(chosenDateStr, updatedWorker.id);
            const extraNoteKeys = [];
            for (const pn of preNotes) {
                mergedUnmatchedCaption = appendCaptionSegment(mergedUnmatchedCaption, pn.text, pn.timeLabel, effectiveTimeLabel);
                if (pn.messageKey) extraNoteKeys.push(pn.messageKey);
            }
            const photoItem = {
                id: unmatched.id,
                url: unmatched.photoUrl,
                session: chosenSession,
                capturedAt: unmatched.capturedAt || '',
                timeLabel: effectiveTimeLabel,
                caption: mergedUnmatchedCaption,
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
                appHint: meta.appHint || '',
                ...(extraNoteKeys.length > 0 ? { noteKeys: extraNoteKeys } : {})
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
            emitRealtime(
                [
                    'unmatched',
                    'zalo_status',
                    ...(attendanceResult.updated ? ['attendance'] : []),
                    ...(updatedWorker !== worker ? ['workers'] : [])
                ],
                { dateStr: chosenDateStr, workerId: worker.id }
            );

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
            if (removed) {
                emitRealtime(['unmatched', 'zalo_status']);
            }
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
