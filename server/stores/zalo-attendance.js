const { STANDARD_WORK_MINUTES, DEFAULT_LUNCH_BREAK_MINUTES } = require('./attendance-normalizer');

const HALF_WORK_MINUTES = STANDARD_WORK_MINUTES / 2;
const VIETNAM_TIMEZONE = 'Asia/Ho_Chi_Minh';

const DEFAULT_ZALO_ATTENDANCE_CONFIG = Object.freeze({
    enabled: true,
    mode: 'test', // 'test' | 'production'
    testGroupName: '',
    prodGroupName: '',
    targetGroupName: '',
    autoReplyInGroup: false,
    replyOnUnmatched: false,
    morningCutoffHour: 12,
    scanIntervalSeconds: 20,
    maxLookbackMessages: 40
});

function normalizeViSearchText(value) {
    return String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function parseZaloAliases(zaloNamesText) {
    if (Array.isArray(zaloNamesText)) {
        return zaloNamesText.map((item) => String(item || '').trim()).filter(Boolean);
    }
    return String(zaloNamesText || '')
        .split(/[,;\n|]+/)
        .map((item) => item.trim())
        .filter(Boolean);
}

function mergeZaloAttendanceConfig(incoming = {}, existing = {}) {
    const base = {
        ...DEFAULT_ZALO_ATTENDANCE_CONFIG,
        ...(existing && typeof existing === 'object' ? existing : {})
    };
    const next = {
        ...base,
        ...(incoming && typeof incoming === 'object' ? incoming : {})
    };

    next.enabled = Boolean(next.enabled);
    next.mode = next.mode === 'production' ? 'production' : 'test';
    next.testGroupName = String(next.testGroupName || '').trim();
    next.prodGroupName = String(next.prodGroupName || '').trim();
    next.targetGroupName = String(
        next.targetGroupName !== undefined && incoming?.targetGroupName !== undefined
            ? next.targetGroupName
            : (next.mode === 'production' ? next.prodGroupName : next.testGroupName) || next.targetGroupName
    ).trim();
    next.autoReplyInGroup = Boolean(next.autoReplyInGroup);
    next.replyOnUnmatched = Boolean(next.replyOnUnmatched);
    next.morningCutoffHour = Math.min(16, Math.max(8, Math.round(Number(next.morningCutoffHour || 12))));
    next.scanIntervalSeconds = Math.min(300, Math.max(5, Math.round(Number(next.scanIntervalSeconds || 20))));
    next.maxLookbackMessages = Math.min(100, Math.max(10, Math.round(Number(next.maxLookbackMessages || 40))));

    return next;
}

function resolveEffectiveTargetGroup(config = {}) {
    const merged = mergeZaloAttendanceConfig(config);
    if (merged.mode === 'production') {
        return merged.prodGroupName || merged.targetGroupName || '';
    }
    return merged.testGroupName || merged.targetGroupName || '';
}

function scoreWorkerCandidate(worker, senderNorm, senderTokens) {
    const aliases = parseZaloAliases(worker.zaloNames);
    for (const alias of aliases) {
        const aliasNorm = normalizeViSearchText(alias);
        if (!aliasNorm) continue;
        if (aliasNorm === senderNorm) {
            return { score: 100, matchType: 'zalo_alias_exact', matchedAlias: alias };
        }
        const aliasTokens = aliasNorm.split(' ').filter(Boolean);
        if (aliasTokens.length >= 2 && senderNorm.includes(aliasNorm)) {
            return { score: 88, matchType: 'zalo_alias_phrase', matchedAlias: alias };
        }
    }

    const nameNorm = normalizeViSearchText(worker.name);
    if (nameNorm && nameNorm === senderNorm) {
        return { score: 95, matchType: 'worker_name_exact', matchedAlias: worker.name };
    }

    const holderNorm = normalizeViSearchText(worker.bankAccountHolder);
    if (holderNorm && holderNorm === senderNorm) {
        return { score: 86, matchType: 'bank_holder_exact', matchedAlias: worker.bankAccountHolder };
    }

    if (nameNorm) {
        const nameTokens = nameNorm.split(' ').filter(Boolean);
        const lastSenderToken = senderTokens[senderTokens.length - 1] || '';
        const lastNameToken = nameTokens[nameTokens.length - 1] || '';

        if (nameTokens.length === 1 && lastSenderToken && lastSenderToken === nameTokens[0]) {
            return { score: 78, matchType: 'worker_name_last_token', matchedAlias: worker.name };
        }
        if (nameTokens.length === 1 && senderTokens.includes(nameTokens[0])) {
            return { score: 70, matchType: 'worker_name_token', matchedAlias: worker.name };
        }
        if (nameTokens.length >= 2 && senderNorm.includes(nameNorm)) {
            return { score: 82, matchType: 'worker_name_phrase', matchedAlias: worker.name };
        }
        if (lastSenderToken && lastNameToken && lastSenderToken === lastNameToken && nameTokens.length >= 2) {
            return { score: 62, matchType: 'worker_last_name_token', matchedAlias: worker.name };
        }
    }

    return { score: 0, matchType: '', matchedAlias: '' };
}

function matchWorkerByZaloSender(workers, senderName) {
    const senderNorm = normalizeViSearchText(senderName);
    if (!senderNorm) {
        return { matched: false, reason: 'empty_sender', worker: null, candidates: [] };
    }

    const activeWorkers = (Array.isArray(workers) ? workers : []).filter((w) => w && w.status !== 'resigned');
    const senderTokens = senderNorm.split(' ').filter(Boolean);

    const scored = activeWorkers
        .map((worker) => ({
            worker,
            ...scoreWorkerCandidate(worker, senderNorm, senderTokens)
        }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score);

    if (scored.length === 0) {
        return { matched: false, reason: 'no_match', worker: null, candidates: [] };
    }

    const top = scored[0];
    const tied = scored.filter((entry) => entry.score === top.score);
    if (tied.length > 1) {
        return {
            matched: false,
            reason: 'ambiguous',
            worker: null,
            candidates: tied.map((item) => ({
                id: item.worker.id,
                name: item.worker.name,
                score: item.score,
                matchType: item.matchType
            }))
        };
    }

    return {
        matched: true,
        reason: 'matched',
        worker: top.worker,
        score: top.score,
        matchType: top.matchType,
        matchedAlias: top.matchedAlias,
        candidates: scored.slice(0, 3).map((item) => ({
            id: item.worker.id,
            name: item.worker.name,
            score: item.score,
            matchType: item.matchType
        }))
    };
}

function getVietnamClockInfo(capturedAt, morningCutoffHour = 12) {
    const dateObj = capturedAt ? new Date(capturedAt) : new Date();
    const validDate = Number.isNaN(dateObj.getTime()) ? new Date() : dateObj;

    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: VIETNAM_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).formatToParts(validDate);

    const map = {};
    for (const part of parts) {
        if (part.type !== 'literal') {
            map[part.type] = part.value;
        }
    }

    const hourNum = Number(map.hour || 0) % 24;
    const minNum = Number(map.minute || 0);
    const cutoff = Number.isFinite(Number(morningCutoffHour)) ? Number(morningCutoffHour) : 12;

    return {
        dateStr: `${map.year}-${map.month}-${map.day}`,
        timeLabel: `${String(hourNum).padStart(2, '0')}:${String(minNum).padStart(2, '0')}`,
        minutesOfDay: hourNum * 60 + minNum,
        hour: hourNum,
        minute: minNum,
        session: hourNum < cutoff ? 'morning' : 'afternoon',
        isoUtc: validDate.toISOString()
    };
}

function addMinutesToClock(clockStr, deltaMinutes) {
    const [hStr, mStr] = String(clockStr || '07:30').split(':');
    const total = Number(hStr || 0) * 60 + Number(mStr || 0) + Number(deltaMinutes || 0);
    if (total < 0 || total >= 24 * 60) {
        return null;
    }
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function buildHalfSessionWindow(session, anchorTimeLabel) {
    if (session === 'morning') {
        const start = anchorTimeLabel || '07:30';
        const end = addMinutesToClock(start, HALF_WORK_MINUTES);
        return end ? { checkIn: start, checkOut: end, breakMinutes: 0 } : { checkIn: '07:30', checkOut: '11:30', breakMinutes: 0 };
    }
    const start = anchorTimeLabel || '13:00';
    const end = addMinutesToClock(start, HALF_WORK_MINUTES);
    return end ? { checkIn: start, checkOut: end, breakMinutes: 0 } : { checkIn: '13:00', checkOut: '17:00', breakMinutes: 0 };
}

function buildAutoNote(existingNote, photos) {
    const cleanExisting = String(existingNote || '').trim();
    if (cleanExisting && !cleanExisting.startsWith('Ảnh Zalo:')) {
        return cleanExisting;
    }
    const labels = photos
        .map((p) => p.timeLabel || '')
        .filter(Boolean)
        .slice(-4);
    const hasMorning = photos.some((p) => p.session === 'morning');
    const hasAfternoon = photos.some((p) => p.session === 'afternoon');
    const summaryTag = hasMorning && hasAfternoon ? 'Đủ công' : hasMorning ? 'Sáng' : 'Chiều';
    return labels.length > 0 ? `Ảnh Zalo: ${labels.join(', ')} (${summaryTag})` : `Ảnh Zalo (${summaryTag})`;
}

function computeCachAAttendance({ existingRecord = null, worker, photo }) {
    const existingPhotos = Array.isArray(existingRecord?.photos) ? existingRecord.photos : [];
    const dedupKey = photo.messageKey || photo.hash || photo.url;
    const isDuplicate = existingPhotos.some((item) =>
        (photo.messageKey && item.messageKey === photo.messageKey)
        || (photo.hash && item.hash === photo.hash)
        || (photo.url && item.url === photo.url)
    );

    if (isDuplicate) {
        return {
            action: 'duplicate_photo',
            updated: false,
            skippedOverwrite: false,
            ruleApplied: 'duplicate_ignored',
            nextRecord: existingRecord
        };
    }

    const nextPhotos = [...existingPhotos, {
        id: photo.id || dedupKey,
        url: photo.url,
        session: photo.session === 'afternoon' ? 'afternoon' : 'morning',
        capturedAt: photo.capturedAt || '',
        timeLabel: photo.timeLabel || '',
        caption: photo.caption || '',
        senderName: photo.senderName || '',
        hash: photo.hash || '',
        messageKey: photo.messageKey || '',
        watermarkDateStr: photo.watermarkDateStr || '',
        watermarkTimeLabel: photo.watermarkTimeLabel || '',
        sendDateStr: photo.sendDateStr || '',
        sendTimeLabel: photo.sendTimeLabel || '',
        diffMinutes: photo.diffMinutes !== null && photo.diffMinutes !== undefined && Number.isFinite(Number(photo.diffMinutes))
            ? Math.round(Number(photo.diffMinutes))
            : null,
        verificationStatus: photo.verificationStatus || '',
        verificationNote: photo.verificationNote || '',
        appHint: photo.appHint || ''
    }].slice(-20);

    // Chấm linh hoạt: nếu quản lý đã chỉnh tay bản ghi (source !== 'zalo_auto'), chỉ gắn thêm ảnh làm bằng chứng, KHÔNG ghi đè công/lương.
    if (existingRecord && existingRecord.source !== 'zalo_auto') {
        return {
            action: 'attached_photo_to_manual',
            updated: true,
            skippedOverwrite: true,
            ruleApplied: 'preserve_manual_record',
            nextRecord: {
                ...existingRecord,
                source: 'manual',
                photos: nextPhotos
            }
        };
    }

    const morningPhotos = nextPhotos.filter((p) => p.session === 'morning');
    const afternoonPhotos = nextPhotos.filter((p) => p.session === 'afternoon');
    const hasMorning = morningPhotos.length > 0;
    const hasAfternoon = afternoonPhotos.length > 0;

    let status = 'Half';
    let workMinutes = HALF_WORK_MINUTES;
    let checkIn = '07:30';
    let checkOut = '11:30';
    let breakMinutes = 0;
    let ruleApplied = 'half_morning';

    if (hasMorning && hasAfternoon) {
        status = 'Full';
        workMinutes = STANDARD_WORK_MINUTES;
        checkIn = '07:30';
        checkOut = '17:00';
        breakMinutes = DEFAULT_LUNCH_BREAK_MINUTES;
        ruleApplied = 'full_morning_and_afternoon';
    } else if (hasMorning) {
        status = 'Half';
        workMinutes = HALF_WORK_MINUTES;
        const win = buildHalfSessionWindow('morning', morningPhotos[0]?.timeLabel);
        checkIn = win.checkIn;
        checkOut = win.checkOut;
        breakMinutes = win.breakMinutes;
        ruleApplied = 'half_morning_only';
    } else {
        status = 'Half';
        workMinutes = HALF_WORK_MINUTES;
        const win = buildHalfSessionWindow('afternoon', afternoonPhotos[0]?.timeLabel);
        checkIn = win.checkIn;
        checkOut = win.checkOut;
        breakMinutes = win.breakMinutes;
        ruleApplied = 'half_afternoon_only';
    }

    const resolvedDailyRate = Number(existingRecord?.dailyRate || 0) > 0
        ? Number(existingRecord.dailyRate)
        : Number(worker?.dailyRate || 0);

    const nextRecord = {
        workerId: worker.id,
        status,
        dailyRate: resolvedDailyRate,
        workMinutes,
        checkIn,
        checkOut,
        breakMinutes,
        position: existingRecord?.position || '',
        location: existingRecord?.location || '',
        note: buildAutoNote(existingRecord?.note, nextPhotos),
        travelCost: Number(existingRecord?.travelCost || 0),
        source: 'zalo_auto',
        photos: nextPhotos
    };

    const action = !existingRecord
        ? 'created'
        : existingRecord.status !== 'Full' && status === 'Full'
            ? 'upgraded_to_full'
            : 'attached_photo';

    return {
        action,
        updated: true,
        skippedOverwrite: false,
        ruleApplied,
        nextRecord
    };
}

function formatZaloBotReplyMessage({ worker, dateStr, result, photo }) {
    const [yyyy, mm, dd] = String(dateStr || '').split('-');
    const vnDate = dd && mm ? `${dd}/${mm}/${yyyy}` : dateStr;
    const workerName = worker?.name || 'Công nhân';
    const timePart = photo?.timeLabel ? ` lúc ${photo.timeLabel}` : '';

    if (!result || !result.updated) return '';
    if (result.action === 'attached_photo_to_manual') {
        return `📸 Đã lưu thêm ảnh báo cáo cho ${workerName} ngày ${vnDate}${timePart} (giữ nguyên công đã chỉnh tay).`;
    }
    if (result.ruleApplied === 'full_morning_and_afternoon') {
        if (result.action === 'upgraded_to_full') {
            return `✅ Đã nâng lên ĐỦ CÔNG (8g · 07:30–17:00) cho ${workerName} ngày ${vnDate} (đủ ảnh sáng + chiều${timePart}).`;
        }
        return `📸 Đã lưu thêm ảnh chiều${timePart} cho ${workerName} ngày ${vnDate} (Đủ công 8g).`;
    }
    if (result.ruleApplied === 'half_morning_only') {
        if (result.action === 'created') {
            return `🌗 Đã chấm NỬA CÔNG SÁNG (4g) cho ${workerName} ngày ${vnDate} (ảnh${timePart}). Gửi tiếp ảnh buổi chiều sẽ tự lên Đủ công 8g.`;
        }
        return `📸 Đã lưu thêm ảnh sáng${timePart} cho ${workerName} ngày ${vnDate} (Nửa công 4g).`;
    }
    if (result.action === 'created') {
        return `🌗 Đã chấm NỬA CÔNG CHIỀU (4g) cho ${workerName} ngày ${vnDate} (ảnh${timePart}).`;
    }
    return `📸 Đã lưu thêm ảnh chiều${timePart} cho ${workerName} ngày ${vnDate} (Nửa công 4g).`;
}

function formatVnDateShort(dateStr) {
    const [y, m, d] = String(dateStr || '').split('-');
    return d && m && y ? `${d}/${m}/${y}` : String(dateStr || '');
}

function formatDiffDurationVi(minutesAbs) {
    const m = Math.max(0, Math.round(Number(minutesAbs || 0)));
    const h = Math.floor(m / 60);
    const rem = m % 60;
    if (h > 0 && rem > 0) return `${h}g ${rem}p`;
    if (h > 0) return `${h}g`;
    return `${rem}p`;
}

function parseVietnamEpochMs(dateStr, timeLabel) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return null;
    const [hh, mm] = String(timeLabel || '00:00').split(':').map(Number);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
    const ts = new Date(`${dateStr}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+07:00`).getTime();
    return Number.isNaN(ts) ? null : ts;
}

function compareWatermarkAndSendTime({ sendClockInfo, watermark = {}, morningCutoffHour = 12, delayedThresholdMinutes = 45 }) {
    const sendDateStr = sendClockInfo.dateStr;
    const sendTimeLabel = sendClockInfo.timeLabel;
    const cutoff = Number.isFinite(Number(morningCutoffHour)) ? Number(morningCutoffHour) : 12;

    const wmDateStr = String(watermark?.watermarkDateStr || '').trim();
    const wmTimeLabel = String(watermark?.watermarkTimeLabel || '').trim();
    const appHint = String(watermark?.appHint || '').trim();

    if (!watermark?.detected || (!wmDateStr && !wmTimeLabel)) {
        return {
            effectiveDateStr: sendDateStr,
            effectiveTimeLabel: sendTimeLabel,
            effectiveSession: sendClockInfo.session,
            watermarkDateStr: '',
            watermarkTimeLabel: '',
            sendDateStr,
            sendTimeLabel,
            diffMinutes: null,
            verificationStatus: 'no_watermark',
            verificationNote: 'Không thấy watermark thời gian trên ảnh — dùng giờ gửi Zalo',
            requiresReview: false,
            appHint
        };
    }

    const resolvedWmDate = wmDateStr || sendDateStr;
    const resolvedWmTime = wmTimeLabel || sendTimeLabel;
    const wmHour = Number(resolvedWmTime.split(':')[0] || 0);
    const wmSession = wmHour < cutoff ? 'morning' : 'afternoon';

    const sendMs = parseVietnamEpochMs(sendDateStr, sendTimeLabel);
    const wmMs = parseVietnamEpochMs(resolvedWmDate, resolvedWmTime);
    const diffMinutes = (sendMs !== null && wmMs !== null) ? Math.round((sendMs - wmMs) / 60000) : null;

    if (resolvedWmDate !== sendDateStr) {
        return {
            effectiveDateStr: sendDateStr,
            effectiveTimeLabel: sendTimeLabel,
            effectiveSession: sendClockInfo.session,
            watermarkDateStr: resolvedWmDate,
            watermarkTimeLabel: resolvedWmTime,
            sendDateStr,
            sendTimeLabel,
            diffMinutes,
            verificationStatus: 'date_mismatch',
            verificationNote: `Lệch ngày: Ảnh chụp ${formatVnDateShort(resolvedWmDate)} (${resolvedWmTime}) nhưng gửi Zalo ${formatVnDateShort(sendDateStr)} (${sendTimeLabel})`,
            requiresReview: true,
            appHint
        };
    }

    if (diffMinutes !== null && diffMinutes < -15) {
        return {
            effectiveDateStr: sendDateStr,
            effectiveTimeLabel: sendTimeLabel,
            effectiveSession: sendClockInfo.session,
            watermarkDateStr: resolvedWmDate,
            watermarkTimeLabel: resolvedWmTime,
            sendDateStr,
            sendTimeLabel,
            diffMinutes,
            verificationStatus: 'time_ahead',
            verificationNote: `Giờ trên ảnh (${resolvedWmTime}) lớn hơn giờ gửi Zalo (${sendTimeLabel}) ${formatDiffDurationVi(-diffMinutes)}`,
            requiresReview: true,
            appHint
        };
    }

    if (diffMinutes !== null && diffMinutes > delayedThresholdMinutes) {
        return {
            effectiveDateStr: resolvedWmDate,
            effectiveTimeLabel: resolvedWmTime,
            effectiveSession: wmSession,
            watermarkDateStr: resolvedWmDate,
            watermarkTimeLabel: resolvedWmTime,
            sendDateStr,
            sendTimeLabel,
            diffMinutes,
            verificationStatus: 'delayed_send',
            verificationNote: `Chụp ${resolvedWmTime} · Gửi bù Zalo ${sendTimeLabel} (trễ ${formatDiffDurationVi(diffMinutes)})`,
            requiresReview: false,
            appHint
        };
    }

    return {
        effectiveDateStr: resolvedWmDate,
        effectiveTimeLabel: resolvedWmTime,
        effectiveSession: wmSession,
        watermarkDateStr: resolvedWmDate,
        watermarkTimeLabel: resolvedWmTime,
        sendDateStr,
        sendTimeLabel,
        diffMinutes,
        verificationStatus: 'matched',
        verificationNote: diffMinutes !== null && Math.abs(diffMinutes) > 2
            ? `Chụp ${resolvedWmTime} · Gửi Zalo ${sendTimeLabel} (${diffMinutes > 0 ? '+' : ''}${diffMinutes}p)`
            : `Khớp giờ chụp & gửi (${resolvedWmTime})`,
        requiresReview: false,
        appHint
    };
}

module.exports = {
    DEFAULT_ZALO_ATTENDANCE_CONFIG,
    normalizeViSearchText,
    parseZaloAliases,
    mergeZaloAttendanceConfig,
    resolveEffectiveTargetGroup,
    matchWorkerByZaloSender,
    getVietnamClockInfo,
    compareWatermarkAndSendTime,
    computeCachAAttendance,
    formatZaloBotReplyMessage
};
