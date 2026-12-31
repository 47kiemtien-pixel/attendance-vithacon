const { STANDARD_WORK_MINUTES, DEFAULT_LUNCH_BREAK_MINUTES } = require('./attendance-normalizer');
const { DEFAULT_GEMINI_MODEL, DEFAULT_OPENROUTER_MODEL, detectAiProvider, getGeminiKeyMeta } = require('../lib/ai-image-auditor');

const HALF_WORK_MINUTES = STANDARD_WORK_MINUTES / 2;
const WORK_START_MINUTES = 7 * 60 + 30;      // 07:30 bắt đầu làm việc
const MAX_LATE_GRACE_MINUTES = 15;           // Đi trễ tối đa 15p (<= 07:45 vẫn tính 07:30)
const MORNING_END_MINUTES = 11 * 60 + 30;    // 11:30 nghỉ trưa
const AFTERNOON_START_MINUTES = 13 * 60;     // 13:00 vào ca chiều (nghỉ trưa 1h30)
const WORK_END_MINUTES = 17 * 60;            // 17:00 hết ca chuẩn (đủ 8g)
const VIETNAM_TIMEZONE = 'Asia/Ho_Chi_Minh';

const DEFAULT_ZALO_ATTENDANCE_CONFIG = Object.freeze({
    enabled: true,
    mode: 'test', // 'test' | 'production'
    testGroupName: '',
    prodGroupName: '',
    targetGroupName: '',
    autoReplyInGroup: false,
    replyOnUnmatched: false,
    dailySummary19hEnabled: true,
    minWorkHour: 7,
    morningCutoffHour: 12,
    scanIntervalSeconds: 20,
    maxLookbackMessages: 40,
    maxSendDelayMinutes: 45,
    requireReviewOnDelay: false,
    aiAuditEnabled: true,
    aiProvider: 'auto',
    aiAuditModel: DEFAULT_GEMINI_MODEL,
    geminiApiKey: ''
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
    // Passive read-only safety lock: never allow automatic replies into the real construction group.
    next.autoReplyInGroup = next.mode === 'production' ? false : Boolean(next.autoReplyInGroup);
    next.replyOnUnmatched = next.mode === 'production' ? false : Boolean(next.replyOnUnmatched);
    next.dailySummary19hEnabled = next.dailySummary19hEnabled !== false;
    next.minWorkHour = Math.min(10, Math.max(5, Math.round(Number(next.minWorkHour ?? 7))));
    next.morningCutoffHour = Math.min(16, Math.max(8, Math.round(Number(next.morningCutoffHour || 12))));
    next.scanIntervalSeconds = Math.min(300, Math.max(5, Math.round(Number(next.scanIntervalSeconds || 20))));
    next.maxLookbackMessages = Math.min(100, Math.max(10, Math.round(Number(next.maxLookbackMessages || 40))));
    next.maxSendDelayMinutes = Math.min(240, Math.max(5, Math.round(Number(next.maxSendDelayMinutes || 45))));
    next.requireReviewOnDelay = Boolean(next.requireReviewOnDelay);
    next.aiAuditEnabled = next.aiAuditEnabled !== false;
    next.aiProvider = ['auto', 'gemini', 'openrouter'].includes(next.aiProvider) ? next.aiProvider : 'auto';

    if (incoming?.clearGeminiApiKey === true) {
        next.geminiApiKey = '';
    } else if (typeof incoming?.geminiApiKey === 'string' && incoming.geminiApiKey.trim()) {
        next.geminiApiKey = incoming.geminiApiKey.trim();
    } else if (typeof incoming?.aiApiKey === 'string' && incoming.aiApiKey.trim()) {
        next.geminiApiKey = incoming.aiApiKey.trim();
    } else {
        next.geminiApiKey = String(existing?.geminiApiKey || '').trim();
    }

    const detectedProv = detectAiProvider(next.geminiApiKey, next.aiProvider);
    const rawModel = String(next.aiAuditModel || '').trim();
    if (detectedProv === 'openrouter') {
        next.aiAuditModel = (rawModel && rawModel.includes('/')) ? rawModel : DEFAULT_OPENROUTER_MODEL;
    } else {
        next.aiAuditModel = (rawModel && !rawModel.includes('/')) ? rawModel : DEFAULT_GEMINI_MODEL;
    }
    delete next.aiApiKey;
    delete next.clearGeminiApiKey;
    delete next.hasGeminiApiKey;
    delete next.geminiApiKeyMasked;
    delete next.geminiKeySource;
    delete next.aiProviderResolved;

    return next;
}

function sanitizeZaloConfigForClient(config = {}) {
    const merged = mergeZaloAttendanceConfig(config);
    const keyMeta = getGeminiKeyMeta(merged);
    const { geminiApiKey: _removed, ...safe } = merged;
    return {
        ...safe,
        ...keyMeta
    };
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

function minutesToClock(totalMinutes) {
    const mins = Math.max(0, Math.min(24 * 60 - 1, Math.round(Number(totalMinutes || 0))));
    return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

function getEffectivePhotoClockStr(photo) {
    return String(photo?.effectiveTimeLabel || photo?.watermarkTimeLabel || photo?.timeLabel || '').trim();
}

function calculateWorkFromZaloPhotos(photos = []) {
    const morningPhotos = photos.filter((p) => p.session === 'morning');
    const afternoonPhotos = photos.filter((p) => p.session === 'afternoon');
    const hasMorning = morningPhotos.length > 0;
    const hasAfternoon = afternoonPhotos.length > 0;

    const morningClocks = morningPhotos
        .map((p) => clockToMinutes(getEffectivePhotoClockStr(p)))
        .filter((m) => m !== null)
        .sort((a, b) => a - b);
    const afternoonClocks = afternoonPhotos
        .map((p) => clockToMinutes(getEffectivePhotoClockStr(p)))
        .filter((m) => m !== null)
        .sort((a, b) => a - b);

    const snapMorningIn = (m) => (m <= WORK_START_MINUTES + MAX_LATE_GRACE_MINUTES ? WORK_START_MINUTES : m);
    const snapAfternoonIn = (m) => (m <= AFTERNOON_START_MINUTES + MAX_LATE_GRACE_MINUTES ? AFTERNOON_START_MINUTES : m);
    const snapAfternoonOut = (m) => Math.min(WORK_END_MINUTES, m);

    if (hasMorning && hasAfternoon) {
        const rawIn = morningClocks.length > 0 ? morningClocks[0] : WORK_START_MINUTES;
        const rawOut = afternoonClocks.length > 0 ? afternoonClocks[afternoonClocks.length - 1] : WORK_END_MINUTES;
        const inM = snapMorningIn(rawIn);

        let checkIn = minutesToClock(Math.min(inM, MORNING_END_MINUTES));
        let checkOut = minutesToClock(WORK_END_MINUTES);
        let breakMinutes = DEFAULT_LUNCH_BREAK_MINUTES;
        let workMinutes = STANDARD_WORK_MINUTES;

        if (rawOut <= AFTERNOON_START_MINUTES + 30) {
            // Ảnh chiều gửi đầu giờ (<= 13:30, điểm danh vào ca chiều) -> tính ca chiều tới 17:00
            const pmInM = snapAfternoonIn(rawOut);
            const amWork = Math.max(0, MORNING_END_MINUTES - inM);
            const pmWork = Math.max(0, WORK_END_MINUTES - pmInM);
            workMinutes = Math.min(STANDARD_WORK_MINUTES, amWork + pmWork);
            checkOut = minutesToClock(WORK_END_MINUTES);
            breakMinutes = Math.max(0, (WORK_END_MINUTES - Math.min(inM, MORNING_END_MINUTES)) - workMinutes);
        } else {
            const outM = Math.max(inM + 15, snapAfternoonOut(rawOut));
            const lunchDeduct = Math.max(0, Math.min(outM, AFTERNOON_START_MINUTES) - Math.max(inM, MORNING_END_MINUTES));
            workMinutes = Math.min(STANDARD_WORK_MINUTES, Math.max(15, (outM - inM) - lunchDeduct));
            checkIn = minutesToClock(inM);
            checkOut = minutesToClock(outM);
            breakMinutes = lunchDeduct;
        }

        if (workMinutes >= STANDARD_WORK_MINUTES) {
            return {
                status: 'Full',
                workMinutes: STANDARD_WORK_MINUTES,
                checkIn,
                checkOut,
                breakMinutes,
                ruleApplied: 'full_morning_and_afternoon'
            };
        }
        if (workMinutes === HALF_WORK_MINUTES) {
            return {
                status: 'Half',
                workMinutes: HALF_WORK_MINUTES,
                checkIn,
                checkOut,
                breakMinutes,
                ruleApplied: 'half_actual_worked'
            };
        }
        return {
            status: 'Hourly',
            workMinutes,
            checkIn,
            checkOut,
            breakMinutes,
            ruleApplied: 'hourly_actual_worked'
        };
    }

    if (hasMorning) {
        const rawIn = morningClocks.length > 0 ? morningClocks[0] : WORK_START_MINUTES;
        const inM = Math.min(MORNING_END_MINUTES - 15, snapMorningIn(rawIn));
        const workMinutes = Math.min(HALF_WORK_MINUTES, Math.max(15, MORNING_END_MINUTES - inM));
        const isExactHalf = workMinutes >= HALF_WORK_MINUTES;
        return {
            status: isExactHalf ? 'Half' : 'Hourly',
            workMinutes,
            checkIn: minutesToClock(inM),
            checkOut: minutesToClock(MORNING_END_MINUTES),
            breakMinutes: 0,
            ruleApplied: isExactHalf ? 'half_morning_only' : 'hourly_morning_only'
        };
    }

    const firstPm = afternoonClocks.length > 0 ? afternoonClocks[0] : AFTERNOON_START_MINUTES;
    const lastPm = afternoonClocks.length > 0 ? afternoonClocks[afternoonClocks.length - 1] : WORK_END_MINUTES;
    let pmInM = AFTERNOON_START_MINUTES;
    let outM = WORK_END_MINUTES;
    if (afternoonClocks.length === 1 && firstPm >= 15 * 60 + 30) {
        pmInM = AFTERNOON_START_MINUTES;
        outM = Math.max(pmInM + 15, snapAfternoonOut(lastPm));
    } else {
        pmInM = Math.min(WORK_END_MINUTES - 15, snapAfternoonIn(firstPm));
        outM = (afternoonClocks.length >= 2 && lastPm > AFTERNOON_START_MINUTES + 30)
            ? Math.max(pmInM + 15, snapAfternoonOut(lastPm))
            : WORK_END_MINUTES;
    }
    const lunchDeduct = Math.max(0, Math.min(outM, AFTERNOON_START_MINUTES) - Math.max(pmInM, MORNING_END_MINUTES));
    const workMinutes = Math.min(HALF_WORK_MINUTES, Math.max(15, (outM - pmInM) - lunchDeduct));
    const isExactHalf = workMinutes >= HALF_WORK_MINUTES;
    return {
        status: isExactHalf ? 'Half' : 'Hourly',
        workMinutes,
        checkIn: minutesToClock(pmInM),
        checkOut: minutesToClock(outM),
        breakMinutes: lunchDeduct,
        ruleApplied: isExactHalf ? 'half_afternoon_only' : 'hourly_afternoon_only'
    };
}

function clockToMinutes(clockStr) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(clockStr || '').trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
}

function isBeforeMinWorkHour(timeLabel, minWorkHour = 7) {
    const cutoffHour = Number.isFinite(Number(minWorkHour)) ? Number(minWorkHour) : 7;
    if (cutoffHour <= 0) return false;
    const mins = clockToMinutes(timeLabel);
    if (mins === null) return false;
    return mins < cutoffHour * 60;
}

function cleanZaloTextSnippet(text) {
    return String(text || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
}

function formatZaloNoteSegment(text, noteTimeLabel = '', anchorPhotoTimeLabel = '') {
    const clean = cleanZaloTextSnippet(text);
    if (!clean) return '';
    const noteTime = String(noteTimeLabel || '').trim();
    const anchorTime = String(anchorPhotoTimeLabel || '').trim();
    const noteMins = clockToMinutes(noteTime);
    const anchorMins = clockToMinutes(anchorTime);
    if (noteTime && (noteMins === null || anchorMins === null || Math.abs(noteMins - anchorMins) > 5)) {
        return `${noteTime}: ${clean}`;
    }
    return clean;
}

function splitCaptionSegments(captionText) {
    return String(captionText || '')
        .split(/\s*[·;]\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
}

function stripSegmentClockPrefix(segment) {
    return String(segment || '').replace(/^\d{1,2}:\d{2}\s*:\s*/, '').trim();
}

function appendCaptionSegment(existingCaption, newText, noteTimeLabel = '', anchorPhotoTimeLabel = '') {
    const cleanText = cleanZaloTextSnippet(newText);
    if (!cleanText) return String(existingCaption || '').trim();
    const segment = formatZaloNoteSegment(cleanText, noteTimeLabel, anchorPhotoTimeLabel);
    if (!segment) return String(existingCaption || '').trim();

    const segments = splitCaptionSegments(existingCaption);
    const newNorm = normalizeViSearchText(cleanText);
    const segNorm = normalizeViSearchText(segment);
    const alreadyPresent = segments.some((s) => {
        const sNorm = normalizeViSearchText(s);
        const bodyNorm = normalizeViSearchText(stripSegmentClockPrefix(s));
        return sNorm === segNorm || bodyNorm === newNorm;
    });
    if (alreadyPresent) return segments.join(' · ');

    return [...segments, segment].join(' · ').slice(0, 420);
}

function collectUniquePhotoNoteSegments(photos = []) {
    const seen = new Set();
    const out = [];
    for (const p of Array.isArray(photos) ? photos : []) {
        for (const seg of splitCaptionSegments(p?.caption || '')) {
            const key = normalizeViSearchText(seg);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            out.push(seg);
        }
    }
    return out;
}

function buildAutoNote(existingNote, photos, calcMeta = null) {
    const cleanExisting = String(existingNote || '').trim();
    if (cleanExisting && !cleanExisting.startsWith('Ảnh Zalo')) {
        return cleanExisting;
    }
    const labels = photos
        .map((p) => p.timeLabel || '')
        .filter(Boolean)
        .slice(-4);
    const hasMorning = photos.some((p) => p.session === 'morning');
    const hasAfternoon = photos.some((p) => p.session === 'afternoon');
    let summaryTag = hasMorning && hasAfternoon ? 'Đủ công' : hasMorning ? 'Sáng' : 'Chiều';
    if (calcMeta?.status === 'Full') {
        summaryTag = 'Đủ công';
    } else if (calcMeta?.status === 'Hourly' && Number(calcMeta.workMinutes || 0) > 0) {
        summaryTag = formatDiffDurationVi(calcMeta.workMinutes);
    }
    const base = labels.length > 0 ? `Ảnh Zalo: ${labels.join(', ')} (${summaryTag})` : `Ảnh Zalo (${summaryTag})`;
    const noteSegments = collectUniquePhotoNoteSegments(photos);
    return noteSegments.length > 0 ? `${base} · Nhắn: ${noteSegments.join(' · ')}`.slice(0, 480) : base;
}

function attachWorkerNoteToAttendanceRecord({
    existingRecord = null,
    text = '',
    timeLabel = '',
    messageKey = ''
}) {
    const cleanText = cleanZaloTextSnippet(text);
    if (!existingRecord || !cleanText) {
        return { updated: false, reason: 'missing_record_or_text', nextRecord: existingRecord };
    }
    const existingPhotos = Array.isArray(existingRecord.photos) ? existingRecord.photos : [];
    const cleanKey = String(messageKey || '').trim();
    const newNorm = normalizeViSearchText(cleanText);

    if (cleanKey && existingPhotos.some((p) => Array.isArray(p?.noteKeys) && p.noteKeys.includes(cleanKey))) {
        return { updated: false, reason: 'duplicate_note_key', nextRecord: existingRecord };
    }

    if (existingPhotos.length > 0) {
        const noteMins = clockToMinutes(timeLabel);
        let targetIdx = existingPhotos.length - 1;
        if (noteMins !== null) {
            let bestDist = Infinity;
            existingPhotos.forEach((p, idx) => {
                const refClock = p.sendTimeLabel || p.timeLabel || '';
                const refMins = clockToMinutes(refClock);
                if (refMins === null) return;
                const dist = Math.abs(noteMins - refMins);
                if (dist <= bestDist) {
                    bestDist = dist;
                    targetIdx = idx;
                }
            });
        }

        const targetPhoto = existingPhotos[targetIdx];
        const anchorClock = targetPhoto.sendTimeLabel || targetPhoto.timeLabel || '';
        const nextCaption = appendCaptionSegment(targetPhoto.caption, cleanText, timeLabel, anchorClock);
        const existingKeys = Array.isArray(targetPhoto.noteKeys) ? targetPhoto.noteKeys : [];
        const nextKeys = cleanKey ? Array.from(new Set([...existingKeys, cleanKey])).slice(-20) : existingKeys;

        if (nextCaption === String(targetPhoto.caption || '').trim() && nextKeys.length === existingKeys.length) {
            return { updated: false, reason: 'duplicate_note_text', nextRecord: existingRecord };
        }

        const nextPhotos = existingPhotos.map((p, idx) => (idx === targetIdx
            ? { ...p, caption: nextCaption, ...(nextKeys.length > 0 ? { noteKeys: nextKeys } : {}) }
            : p));
        const nextNote = buildAutoNote(existingRecord.note, nextPhotos, {
            status: existingRecord.status,
            workMinutes: existingRecord.workMinutes
        });
        return {
            updated: true,
            reason: 'attached_to_photo',
            photoIndex: targetIdx,
            caption: nextCaption,
            nextRecord: {
                ...existingRecord,
                photos: nextPhotos,
                note: nextNote
            }
        };
    }

    const cleanNote = String(existingRecord.note || '').trim();
    if (cleanNote && !cleanNote.startsWith('Ảnh Zalo') && !cleanNote.startsWith('Nhắn:')) {
        if (normalizeViSearchText(cleanNote).includes(newNorm)) {
            return { updated: false, reason: 'duplicate_note_text', nextRecord: existingRecord };
        }
        return {
            updated: true,
            reason: 'appended_to_note',
            nextRecord: {
                ...existingRecord,
                note: `${cleanNote} · ${formatZaloNoteSegment(cleanText, timeLabel, '')}`.slice(0, 480)
            }
        };
    }

    const segment = formatZaloNoteSegment(cleanText, timeLabel, '');
    const prefix = cleanNote || 'Nhắn:';
    if (normalizeViSearchText(cleanNote).includes(newNorm)) {
        return { updated: false, reason: 'duplicate_note_text', nextRecord: existingRecord };
    }
    const nextNote = cleanNote
        ? `${cleanNote} · ${segment}`.slice(0, 480)
        : `Nhắn: ${segment}`.slice(0, 480);
    return {
        updated: true,
        reason: 'attached_to_record_note',
        nextRecord: {
            ...existingRecord,
            note: nextNote
        }
    };
}

function classifyZaloNoteException({ text = '', timeLabel = '', existingRecord = null } = {}) {
    const cleanText = cleanZaloTextSnippet(text);
    const norm = normalizeViSearchText(cleanText).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleanText || norm.length < 3) {
        return { isException: false };
    }

    const padded = ` ${norm} `;
    const hasNegatedLeave = /\b(khong|ko|dung|chua|dau co)\s+nghi\b/.test(padded);
    const existingPhotos = Array.isArray(existingRecord?.photos) ? existingRecord.photos : [];
    const hasWorkPhotos = existingPhotos.length > 0;
    const noteMins = clockToMinutes(timeLabel);

    let exceptionType = '';
    let shortLabel = '';

    // 1. Mất mạng / lỗi gửi chậm / quên chụp (có thể làm thực tế sớm hơn giờ ảnh)
    if (
        /\b(mat mang|loi mang|khong co mang|ko co mang|mang yeu|yeu mang|mang lag|mat song|khong co song|ko co song|khong gui duoc|ko gui duoc|chua gui duoc|gio moi gui|moi gui duoc|gui bu|quen chup|quen gui|khong chup duoc|ko chup duoc|may het pin|het pin|hu may|hu dien thoai|loi may)\b/.test(padded)
    ) {
        exceptionType = 'network_delay';
        shortLabel = 'Mất mạng / gửi muộn';
    } else if (
        !hasNegatedLeave
        && /\b(chieu nghi|chieu nay nghi|nghi chieu|xin nghi chieu|ve som|nghi som|xin ve)\b/.test(padded)
    ) {
        // 2a. Báo nghỉ chiều / về sớm
        exceptionType = 'afternoon_off';
        shortLabel = 'Báo nghỉ chiều / về sớm';
    } else if (
        !hasNegatedLeave
        && (
            /\b(xin nghi|bao nghi|nghi phep|hom nay nghi|nay nghi|sang nghi|sang nay nghi|nghi sang|xin phep|ban viec|ve que|bi om|om roi|di kham|nhap vien|off)\b/.test(padded)
            || /\b(em|anh|toi|minh|chau|con)\s+nghi\b/.test(padded)
            || /^(nghi|nghi roi|xin phep|bi om|ban viec)$/.test(norm)
        )
    ) {
        // 2b. Báo nghỉ nguyên ngày hoặc buổi sáng
        exceptionType = !hasWorkPhotos || (noteMins !== null && noteMins < 12 * 60) ? 'absence_note' : 'afternoon_off';
        shortLabel = exceptionType === 'absence_note' ? 'Báo xin nghỉ' : 'Báo nghỉ / thay đổi ca';
    } else if (
        /\b(sua may|sua do|di mua|mua vat tu|lay vat tu|di lay hang|giao hang|di cong trinh khac)\b/.test(padded)
    ) {
        // 3. Đi sửa máy / lấy vật tư ngoài công trình
        exceptionType = 'field_errand';
        shortLabel = 'Đi sửa máy / vật tư';
    } else if (
        /\b(di tre|den tre|den muon|tre gio|ket xe|troi mua|hu xe|thung lop)\b/.test(padded)
    ) {
        // 4. Báo đi trễ
        exceptionType = 'late_arrival';
        shortLabel = 'Báo đi trễ';
    } else if (
        /\b(tang ca|lam them|lam bu|o lai lam|lam dem|lam ban dem|lam ca toi|tang gio)\b/.test(padded)
        || /(^|\s)(làm\s+tối|tối\s+(nay\s+)?làm)(\s|$)/.test(cleanText.toLowerCase())
    ) {
        // 5. Báo tăng ca / làm bù
        exceptionType = 'overtime_note';
        shortLabel = 'Báo tăng ca / làm bù';
    }

    if (!exceptionType) {
        return { isException: false };
    }

    const workMins = Number(existingRecord?.workMinutes || 0);
    let currentStateText = 'Chưa có ảnh chấm công hôm nay';
    if (existingRecord) {
        if (existingRecord.status === 'Full') {
            currentStateText = 'Hiện đang chấm Đủ công (8g)';
        } else if (existingRecord.status === 'Half') {
            currentStateText = `Hiện đang chấm Nửa công (${formatDiffDurationVi(workMins || HALF_WORK_MINUTES)})`;
        } else if (existingRecord.status === 'Hourly' && workMins > 0) {
            currentStateText = `Hiện tạm tính ${formatDiffDurationVi(workMins)} (${existingRecord.checkIn || '--:--'}–${existingRecord.checkOut || '--:--'})`;
        } else if (existingRecord.status === 'Leave' || existingRecord.status === 'Absent') {
            currentStateText = 'Hiện đang ghi nhận Nghỉ';
        }
        const photoClocks = existingPhotos.map((p) => p.timeLabel).filter(Boolean);
        if (photoClocks.length > 0) {
            currentStateText += ` · ảnh ${photoClocks.join(', ')}`;
        }
    }

    const verificationNote = `Nhắn: "${cleanText}" · ${currentStateText}.`;

    return {
        isException: true,
        exceptionType,
        shortLabel,
        cleanText,
        timeLabel,
        currentStateText,
        verificationNote
    };
}

function escapeXmlText(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function buildExceptionPlaceholderPhotoUrl(shortLabel = 'Phát sinh', timeLabel = '') {
    const label = escapeXmlText(String(shortLabel || 'Phát sinh').slice(0, 22));
    const clock = escapeXmlText(String(timeLabel || '--:--'));
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180" viewBox="0 0 180 180"><rect width="180" height="180" rx="18" fill="#fff7ed"/><rect x="8" y="8" width="164" height="164" rx="14" fill="none" stroke="#fb923c" stroke-width="3"/><text x="90" y="64" text-anchor="middle" font-family="Arial,sans-serif" font-size="16" font-weight="700" fill="#c2410c">PHAT SINH</text><text x="90" y="98" text-anchor="middle" font-family="Arial,sans-serif" font-size="22" font-weight="700" fill="#9a3412">${clock}</text><text x="90" y="130" text-anchor="middle" font-family="Arial,sans-serif" font-size="12" font-weight="600" fill="#7c2d12">${label}</text></svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function buildZaloExceptionQueueItem({
    worker,
    senderName = '',
    dateStr,
    timeLabel = '',
    capturedAt = '',
    messageKey = '',
    groupName = '',
    existingRecord = null,
    classification
}) {
    const photos = Array.isArray(existingRecord?.photos) ? existingRecord.photos : [];
    const latestPhoto = photos.length > 0 ? photos[photos.length - 1] : null;
    const photoUrl = (latestPhoto && latestPhoto.url)
        ? latestPhoto.url
        : buildExceptionPlaceholderPhotoUrl(classification.shortLabel, timeLabel);
    const clockMins = clockToMinutes(timeLabel);
    const session = clockMins !== null && clockMins >= 12 * 60 ? 'afternoon' : 'morning';
    const noteKey = String(messageKey || '').trim() || `note:${dateStr}:${worker.id}:${cryptoFallbackHash(classification.cleanText)}`;

    return {
        senderName: worker.name,
        dateStr,
        session,
        timeLabel,
        capturedAt,
        caption: formatZaloNoteSegment(classification.cleanText, timeLabel, ''),
        photoUrl,
        hash: '',
        messageKey: noteKey,
        groupName,
        candidates: [{ id: worker.id, name: worker.name, score: 100 }],
        reason: 'note_exception',
        meta: {
            matchedWorkerId: worker.id,
            matchedWorkerName: worker.name,
            rawSenderName: senderName || worker.name,
            exceptionType: classification.exceptionType,
            shortLabel: classification.shortLabel,
            verificationNote: classification.verificationNote,
            sendDateStr: dateStr,
            sendTimeLabel: timeLabel,
            noteKeys: [noteKey],
            usesPlaceholderPhoto: !latestPhoto?.url
        }
    };
}

function cryptoFallbackHash(text) {
    let h = 0;
    const s = String(text || '');
    for (let i = 0; i < s.length; i += 1) {
        h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    }
    return Math.abs(h).toString(36);
}

function resolveZaloExceptionApproval({ unmatched, existingRecord = null, worker }) {
    const meta = unmatched?.meta || {};
    const exceptionType = String(meta.exceptionType || '').trim();
    const noteSnippet = cleanZaloTextSnippet(unmatched?.caption || meta.shortLabel || 'Phát sinh');
    const resolvedDailyRate = Number(existingRecord?.dailyRate || 0) > 0
        ? Number(existingRecord.dailyRate)
        : Number(worker?.dailyRate || 0);

    // Mất mạng / gửi muộn: khôi phục mốc giờ chuẩn cho buổi có ảnh muộn (nhưng vẫn giữ zalo_auto để nâng 8g nếu chiều có ảnh)
    if (exceptionType === 'network_delay' && existingRecord && Array.isArray(existingRecord.photos) && existingRecord.photos.length > 0) {
        let adjusted = false;
        const nextPhotos = existingRecord.photos.map((p) => {
            const curClockMins = clockToMinutes(getEffectivePhotoClockStr(p));
            const isMorningLate = p.session === 'morning' && (curClockMins === null || curClockMins > WORK_START_MINUTES + MAX_LATE_GRACE_MINUTES);
            const isAfternoonLate = p.session === 'afternoon' && (curClockMins === null || curClockMins > AFTERNOON_START_MINUTES + MAX_LATE_GRACE_MINUTES) && existingRecord.photos.length === 1;
            if (!adjusted && (isMorningLate || isAfternoonLate)) {
                adjusted = true;
                return {
                    ...p,
                    effectiveTimeLabel: p.session === 'morning' ? '07:30' : '13:00',
                    approvedException: 'network_delay',
                    lateReminder: true,
                    verificationStatus: 'matched',
                    verificationNote: `Đã duyệt phát sinh (${noteSnippet}) — 19h vẫn báo chấm công muộn`
                };
            }
            return p;
        });

        if (adjusted) {
            const rebuilt = buildAutoRecordFromPhotos(nextPhotos, existingRecord, worker);
            if (!String(rebuilt.nextRecord.note || '').includes('Đã duyệt phát sinh')) {
                rebuilt.nextRecord.note = `${rebuilt.nextRecord.note} · Đã duyệt phát sinh`.slice(0, 480);
            }
            return {
                updated: true,
                action: 'approved_network_delay',
                ruleApplied: `exception_${exceptionType}`,
                nextRecord: rebuilt.nextRecord
            };
        }
    }

    // Xin nghỉ nguyên ngày khi chưa có ảnh -> ghi nhận Nghỉ phép (Leave)
    if ((!existingRecord || !(existingRecord.photos || []).length) && (exceptionType === 'absence_note' || exceptionType === 'afternoon_off')) {
        return {
            updated: true,
            action: 'recorded_leave_exception',
            ruleApplied: `exception_${exceptionType}`,
            nextRecord: {
                workerId: worker.id,
                status: 'Leave',
                dailyRate: resolvedDailyRate,
                workMinutes: 0,
                checkIn: '',
                checkOut: '',
                breakMinutes: 0,
                position: existingRecord?.position || '',
                location: existingRecord?.location || '',
                note: `Phát sinh (đã duyệt): ${noteSnippet}`.slice(0, 480),
                travelCost: Number(existingRecord?.travelCost || 0),
                source: 'manual',
                photos: Array.isArray(existingRecord?.photos) ? existingRecord.photos : []
            }
        };
    }

    // Chiều nghỉ / về sớm / đi trễ / sửa máy / tăng ca khi đã có chấm công -> xác nhận giữ ghi chú & đánh dấu đã duyệt
    if (existingRecord) {
        const cleanExisting = String(existingRecord.note || '').trim();
        const nextNote = cleanExisting.includes('Đã duyệt phát sinh')
            ? cleanExisting
            : `${cleanExisting ? `${cleanExisting} · ` : ''}Đã duyệt phát sinh (${meta.shortLabel || noteSnippet})`.slice(0, 480);
        return {
            updated: nextNote !== cleanExisting,
            action: 'confirmed_note_exception',
            ruleApplied: `exception_${exceptionType || 'note'}`,
            nextRecord: {
                ...existingRecord,
                note: nextNote
            }
        };
    }

    return {
        updated: false,
        action: 'dismissed_exception',
        ruleApplied: 'exception_no_record_change',
        nextRecord: existingRecord
    };
}

function buildAutoRecordFromPhotos(photos, existingRecord = null, worker = {}) {
    const calc = calculateWorkFromZaloPhotos(photos);

    const resolvedDailyRate = Number(existingRecord?.dailyRate || 0) > 0
        ? Number(existingRecord.dailyRate)
        : Number(worker?.dailyRate || 0);

    return {
        ruleApplied: calc.ruleApplied,
        nextRecord: {
            workerId: worker.id || existingRecord?.workerId,
            status: calc.status,
            dailyRate: resolvedDailyRate,
            workMinutes: calc.workMinutes,
            checkIn: calc.checkIn,
            checkOut: calc.checkOut,
            breakMinutes: calc.breakMinutes,
            position: existingRecord?.position || '',
            location: existingRecord?.location || '',
            note: buildAutoNote(existingRecord?.note, photos, calc),
            travelCost: Number(existingRecord?.travelCost || 0),
            source: 'zalo_auto',
            photos
        }
    };
}

function removePhotoFromAttendanceRecord({ existingRecord = null, worker = {}, photoHash = '', messageKey = '' }) {
    if (!existingRecord) {
        return { removed: false, deleteRecord: false, nextRecord: null };
    }
    const existingPhotos = Array.isArray(existingRecord.photos) ? existingRecord.photos : [];
    const remaining = existingPhotos.filter((item) => {
        if (messageKey && item.messageKey === messageKey) return false;
        if (photoHash && item.hash === photoHash) return false;
        return true;
    });

    if (remaining.length === existingPhotos.length) {
        return { removed: false, deleteRecord: false, nextRecord: existingRecord };
    }

    if (existingRecord.source !== 'zalo_auto') {
        return {
            removed: true,
            deleteRecord: false,
            nextRecord: {
                ...existingRecord,
                source: 'manual',
                photos: remaining
            }
        };
    }

    if (remaining.length === 0) {
        return { removed: true, deleteRecord: true, nextRecord: null };
    }

    const { nextRecord } = buildAutoRecordFromPhotos(remaining, { ...existingRecord, note: '' }, worker);
    return { removed: true, deleteRecord: false, nextRecord };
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
        ...(photo.effectiveTimeLabel ? { effectiveTimeLabel: photo.effectiveTimeLabel } : {}),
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
        appHint: photo.appHint || '',
        ...(photo.approvedException ? { approvedException: String(photo.approvedException) } : {}),
        ...(photo.lateReminder === true ? { lateReminder: true } : {}),
        ...(Array.isArray(photo.noteKeys) && photo.noteKeys.length > 0 ? { noteKeys: photo.noteKeys } : {})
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

    const { ruleApplied, nextRecord } = buildAutoRecordFromPhotos(nextPhotos, existingRecord, worker);

    const action = !existingRecord
        ? 'created'
        : existingRecord.status !== 'Full' && nextRecord.status === 'Full'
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
            return `🌗 Đã chấm NỬA CÔNG SÁNG (4g) cho ${workerName} ngày ${vnDate} (ảnh${timePart}). Gửi tiếp ảnh buổi chiều sẽ tự tính đủ ngày.`;
        }
        return `📸 Đã lưu thêm ảnh sáng${timePart} cho ${workerName} ngày ${vnDate} (Nửa công 4g).`;
    }
    if (result.ruleApplied === 'hourly_actual_worked' || result.ruleApplied === 'hourly_morning_only' || result.ruleApplied === 'hourly_afternoon_only') {
        const hrsText = formatDiffDurationVi(result.nextRecord?.workMinutes || 0);
        return `🕒 Đã chấm ${hrsText} cho ${workerName} ngày ${vnDate} (theo giờ thực tế ${result.nextRecord?.checkIn || ''}–${result.nextRecord?.checkOut || ''}, ảnh${timePart}).`;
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

function compareWatermarkAndSendTime({
    sendClockInfo,
    watermark = {},
    morningCutoffHour = 12,
    delayedThresholdMinutes = 45,
    requireReviewOnDelay = false
}) {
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
        const mustReview = Boolean(requireReviewOnDelay);
        return {
            effectiveDateStr: resolvedWmDate,
            effectiveTimeLabel: resolvedWmTime,
            effectiveSession: wmSession,
            watermarkDateStr: resolvedWmDate,
            watermarkTimeLabel: resolvedWmTime,
            sendDateStr,
            sendTimeLabel,
            diffMinutes,
            verificationStatus: mustReview ? 'delayed_review' : 'delayed_send',
            verificationNote: mustReview
                ? `Chụp ${resolvedWmTime} · Gửi sau ${formatDiffDurationVi(diffMinutes)} (${sendTimeLabel}) — cần duyệt`
                : `Chụp ${resolvedWmTime} · Gửi ${sendTimeLabel} (sau ${formatDiffDurationVi(diffMinutes)})`,
            requiresReview: mustReview,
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

function formatZaloHashtag(rawName) {
    const clean = String(rawName || '')
        .trim()
        .replace(/\s+/g, ' ');
    return clean ? `@${clean}` : '';
}

function resolveWorkerZaloTagName(worker, photos = []) {
    for (let i = photos.length - 1; i >= 0; i -= 1) {
        const sender = String(photos[i]?.senderName || '').trim();
        if (sender && sender !== 'Không rõ tên') return sender;
    }
    const aliases = parseZaloAliases(worker?.zaloNames);
    if (aliases.length > 0) return aliases[0];
    return String(worker?.name || '').trim();
}

function formatHoursDecimalVi(minutes) {
    const hrs = Math.round((Number(minutes || 0) / 60) * 10) / 10;
    return `${String(hrs).replace('.', ',')}g`;
}

function getVietnamWeekdayMeta(dateStr) {
    const [yyyy, mm, dd] = String(dateStr || '').split('-').map(Number);
    if (!yyyy || !mm || !dd) return { dayOfWeek: 1, upper: '', isSaturday: false, isSunday: false };
    const dt = new Date(Date.UTC(yyyy, mm - 1, dd, 12, 0, 0));
    const dayOfWeek = dt.getUTCDay(); // 0=CN, 1=T2 ... 6=T7
    const mapUpper = ['CHỦ NHẬT', 'THỨ HAI', 'THỨ BA', 'THỨ TƯ', 'THỨ NĂM', 'THỨ SÁU', 'THỨ BẢY'];
    return {
        dayOfWeek,
        upper: mapUpper[dayOfWeek] || '',
        isSaturday: dayOfWeek === 6,
        isSunday: dayOfWeek === 0
    };
}

function pickVariantItem(pool, seed) {
    if (!Array.isArray(pool) || pool.length === 0) return '';
    const idx = Math.abs(Math.floor(Number(seed || 0))) % pool.length;
    return pool[idx];
}

function extractWorkerPartialReason(rec, photos = []) {
    const caps = photos
        .map((p) => cleanZaloTextSnippet(p?.caption || '').replace(/^\d{1,2}:\d{2}\s*:\s*/, '').trim())
        .filter(Boolean);
    if (caps.length > 0) return caps[caps.length - 1].slice(0, 70);
    const cleanNote = cleanZaloTextSnippet(rec?.note || '');
    if (cleanNote && !cleanNote.startsWith('Ảnh Zalo')) return cleanNote.slice(0, 70);
    return '';
}

function getWorkerLateCheckInInfo(rec) {
    const photos = Array.isArray(rec?.photos) ? rec.photos : [];
    const flaggedPhoto = photos.find((p) => p?.lateReminder === true || p?.approvedException === 'network_delay');
    if (flaggedPhoto) {
        return {
            isLate: true,
            approvedLate: true,
            actualClock: String(flaggedPhoto.watermarkTimeLabel || flaggedPhoto.timeLabel || flaggedPhoto.sendTimeLabel || '').trim(),
            reason: 'network_delay_approved'
        };
    }

    if (rec?.status === 'Hourly') {
        const recCheckInMins = clockToMinutes(rec?.checkIn || '');
        const getPhotoActualClock = (p) => String(p?.watermarkTimeLabel || p?.timeLabel || p?.sendTimeLabel || '').trim();
        const morningClocks = photos
            .filter((p) => p.session === 'morning')
            .map((p) => ({ clock: getPhotoActualClock(p), mins: clockToMinutes(getPhotoActualClock(p)) }))
            .filter((x) => x.mins !== null)
            .sort((a, b) => a.mins - b.mins);

        if (morningClocks.length > 0) {
            const firstAm = morningClocks[0];
            if (
                firstAm.mins > WORK_START_MINUTES + MAX_LATE_GRACE_MINUTES
                && (recCheckInMins === null || recCheckInMins > WORK_START_MINUTES + MAX_LATE_GRACE_MINUTES)
            ) {
                return {
                    isLate: true,
                    approvedLate: false,
                    actualClock: firstAm.clock,
                    reason: 'late_morning'
                };
            }
        } else {
            const afternoonClocks = photos
                .filter((p) => p.session === 'afternoon')
                .map((p) => ({ clock: getPhotoActualClock(p), mins: clockToMinutes(getPhotoActualClock(p)) }))
                .filter((x) => x.mins !== null)
                .sort((a, b) => a.mins - b.mins);
            if (afternoonClocks.length > 0) {
                const firstPm = afternoonClocks[0];
                if (
                    firstPm.mins > AFTERNOON_START_MINUTES + MAX_LATE_GRACE_MINUTES
                    && firstPm.mins < 15 * 60 + 30
                    && (recCheckInMins === null || recCheckInMins > AFTERNOON_START_MINUTES + MAX_LATE_GRACE_MINUTES)
                ) {
                    return {
                        isLate: true,
                        approvedLate: false,
                        actualClock: firstPm.clock,
                        reason: 'late_afternoon'
                    };
                }
            }
        }
    }

    return { isLate: false, approvedLate: false, actualClock: '', reason: '' };
}

function countWorkerLateDaysInMonth(attendanceList, workerId, targetDateStr) {
    const monthPrefix = String(targetDateStr || '').slice(0, 7);
    if (!monthPrefix || !workerId) return 0;
    const lateDates = new Set();
    const wid = String(workerId);

    const checkRecords = (dateKey, records) => {
        const d = String(dateKey || '');
        if (!d.startsWith(monthPrefix) || d > targetDateStr || !Array.isArray(records)) return;
        const rec = records.find((r) => String(r?.workerId) === wid);
        if (rec && getWorkerLateCheckInInfo(rec).isLate) {
            lateDates.add(d);
        }
    };

    if (Array.isArray(attendanceList)) {
        for (const entry of attendanceList) {
            checkRecords(entry?.date, entry?.records);
        }
    } else if (attendanceList && typeof attendanceList === 'object') {
        for (const [dateKey, records] of Object.entries(attendanceList)) {
            checkRecords(dateKey, records);
        }
    }

    return lateDates.size;
}

function buildDailyZaloSummary({
    dateStr = '',
    workers = [],
    attendanceList = [],
    unmatchedList = [],
    config = {},
    variant = null
}) {
    const mergedConfig = mergeZaloAttendanceConfig(config);
    const todayInfo = getVietnamClockInfo(null, mergedConfig.morningCutoffHour);
    const targetDateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))
        ? String(dateStr)
        : todayInfo.dateStr;

    const [yyyy = '2026', mm = '01', dd = '01'] = targetDateStr.split('-');
    const shortDate = `${dd}/${mm}`;
    const weekday = getVietnamWeekdayMeta(targetDateStr);
    const baseSeed = Number(yyyy) * 372 + Number(mm) * 31 + Number(dd);
    const seed = variant !== null && variant !== undefined && Number.isFinite(Number(variant))
        ? Number(variant)
        : baseSeed;

    const activeWorkers = (Array.isArray(workers) ? workers : []).filter(
        (w) => w && w.status !== 'resigned' && w.status !== 'inactive'
    );

    let dayRecords = [];
    if (Array.isArray(attendanceList)) {
        const dayEntry = attendanceList.find((row) => row?.date === targetDateStr);
        dayRecords = Array.isArray(dayEntry?.records) ? dayEntry.records : [];
    } else if (attendanceList && typeof attendanceList === 'object') {
        dayRecords = Array.isArray(attendanceList[targetDateStr]) ? attendanceList[targetDateStr] : [];
    }

    const unmatchedToday = (Array.isArray(unmatchedList) ? unmatchedList : []).filter(
        (u) => u && u.dateStr === targetDateStr
    );
    const exceptionReviewsToday = unmatchedToday.filter((u) => u.reason === 'note_exception');
    const photoReviewsToday = unmatchedToday.filter((u) => u.reason !== 'note_exception');
    const totalPendingReviewsToday = photoReviewsToday.length + exceptionReviewsToday.length;

    const fullWorkers = [];
    const hourlyTwoSessionWorkers = [];
    const partialWorkers = [];
    const missingWorkers = [];
    const lateWorkers = [];
    const hashtagSet = new Set();
    let totalEffectiveMins = 0;

    for (const worker of activeWorkers) {
        const rec = dayRecords.find((r) => String(r.workerId) === String(worker.id)) || null;
        const photos = Array.isArray(rec?.photos) ? rec.photos : [];
        const rawMins = Number(rec?.workMinutes || 0);
        const effectiveMins = rec?.status === 'Full'
            ? (rawMins > 0 ? rawMins : STANDARD_WORK_MINUTES)
            : rec?.status === 'Half'
                ? (rawMins > 0 ? rawMins : HALF_WORK_MINUTES)
                : rec?.status === 'Hourly'
                    ? rawMins
                    : 0;

        const hasWork = Boolean(
            rec && (
                rec.status === 'Full' ||
                rec.status === 'Half' ||
                (rec.status === 'Hourly' && effectiveMins > 0) ||
                photos.length > 0
            )
        );

        if (!hasWork || rec.status === 'Absent' || rec.status === 'Leave') {
            if (!rec) {
                missingWorkers.push(worker.name);
            }
            continue;
        }

        totalEffectiveMins += effectiveMins;

        const tag = formatZaloHashtag(resolveWorkerZaloTagName(worker, photos));
        if (tag) hashtagSet.add(tag);

        const clocks = photos
            .map((p) => String(p.watermarkTimeLabel || p.timeLabel || p.sendTimeLabel || '').trim())
            .filter(Boolean)
            .sort();
        const lateInfo = getWorkerLateCheckInInfo(rec);
        if (lateInfo.isLate) {
            const reminderCount = Math.max(1, countWorkerLateDaysInMonth(attendanceList, worker.id, targetDateStr));
            lateWorkers.push({
                id: worker.id,
                name: worker.name,
                actualClock: lateInfo.actualClock || clocks[0] || rec.checkIn || '',
                approvedLate: lateInfo.approvedLate,
                reminderCount
            });
        }
        const hasMorning = photos.some((p) => p.session === 'morning');
        const hasAfternoon = photos.some((p) => p.session === 'afternoon');

        const isFull =
            rec.status === 'Full' ||
            (rec.status === 'Hourly' && effectiveMins >= STANDARD_WORK_MINUTES);

        const lastClock = clocks[clocks.length - 1] || rec?.checkOut || '';
        const calcMins = effectiveMins > 0 ? effectiveMins : (isFull ? STANDARD_WORK_MINUTES : HALF_WORK_MINUTES);
        const hoursLabel = calcMins % 60 === 0
            ? formatHoursDecimalVi(calcMins)
            : formatDiffDurationVi(calcMins);
        const isOt = Boolean((lastClock && lastClock >= '17:45') || effectiveMins > STANDARD_WORK_MINUTES);

        if (isFull) {
            const label = clocks.length >= 2
                ? `${clocks[0]} -> ${clocks[clocks.length - 1]}`
                : clocks[0]
                    ? clocks[0]
                    : hoursLabel;
            fullWorkers.push({ id: worker.id, name: worker.name, label, hoursLabel, isOt, lateInfo });
        } else if (hasMorning && hasAfternoon) {
            const label = clocks.length >= 2
                ? `${clocks[0]} -> ${clocks[clocks.length - 1]}`
                : hoursLabel;
            const reason = extractWorkerPartialReason(rec, photos);
            hourlyTwoSessionWorkers.push({ id: worker.id, name: worker.name, label, hoursLabel, reason, lateInfo });
        } else {
            let label = '';
            if (hasMorning && !hasAfternoon) {
                label = clocks[0] ? `Sáng ${clocks[0]} (${hoursLabel})` : `Sáng (${hoursLabel})`;
            } else if (hasAfternoon && !hasMorning) {
                const pmClock = clocks[clocks.length - 1] || clocks[0] || '';
                label = pmClock ? `Chiều ${pmClock} (${hoursLabel})` : `Chiều (${hoursLabel})`;
            } else if (effectiveMins > 0) {
                label = hoursLabel;
            } else {
                label = 'Đã chấm';
            }
            const reason = extractWorkerPartialReason(rec, photos);
            partialWorkers.push({ id: worker.id, name: worker.name, label, hoursLabel, reason, lateInfo });
        }
    }

    for (const u of photoReviewsToday) {
        const sender = String(u.senderName || '').trim();
        if (sender && sender !== 'Không rõ tên') {
            const tag = formatZaloHashtag(sender);
            if (tag) hashtagSet.add(tag);
        }
    }

    const hashtags = Array.from(hashtagSet);
    const unmatchedExceptionCount = exceptionReviewsToday.filter((e) => {
        const wid = String(e.meta?.matchedWorkerId || '');
        return !wid || !dayRecords.some((r) => String(r.workerId) === wid);
    }).length;
    const workedCount = fullWorkers.length + hourlyTwoSessionWorkers.length + partialWorkers.length + photoReviewsToday.length + unmatchedExceptionCount;
    const enabled = mergedConfig.dailySummary19hEnabled !== false;
    const shouldSend = enabled && workedCount > 0;
    const reason = !enabled ? 'disabled' : (workedCount === 0 ? 'no_workers_today' : 'ready');

    const totalCongValue = Math.round((totalEffectiveMins / STANDARD_WORK_MINUTES) * 100) / 100;
    const totalCongStr = (Math.round(totalCongValue * 10) / 10 === totalCongValue
        ? totalCongValue.toFixed(1)
        : totalCongValue.toFixed(2)
    ).replace('.', ',');
    const verifiedHeadcount = fullWorkers.length + hourlyTwoSessionWorkers.length + partialWorkers.length;

    const headerPoolFull = [
        `CHỐT CÔNG NGÀY ${shortDate} · ${fullWorkers.length}/${Math.max(1, verifiedHeadcount)} ĐỦ CÔNG`,
        `TỔNG KẾT ${weekday.upper} ${shortDate} · ${fullWorkers.length}/${Math.max(1, verifiedHeadcount)} ĐỦ CÔNG`,
        `CHỐT CA CÔNG TRÌNH ${shortDate} · ĐỦ ${fullWorkers.length}/${Math.max(1, verifiedHeadcount)} CA`,
        `ĐIỂM DANH CUỐI NGÀY ${shortDate} · ${fullWorkers.length} ANH EM ĐỦ CÔNG`,
        `BẢNG CÔNG ${weekday.upper} ${shortDate} · ${fullWorkers.length}/${Math.max(1, verifiedHeadcount)} ĐỦ 8G`
    ];
    const partialSummaryParts = [];
    if (fullWorkers.length > 0) partialSummaryParts.push(`${fullWorkers.length} ĐỦ CÔNG`);
    if (hourlyTwoSessionWorkers.length > 0) partialSummaryParts.push(`${hourlyTwoSessionWorkers.length} THEO GIỜ`);
    if (partialWorkers.length > 0) partialSummaryParts.push(`${partialWorkers.length} NỬA CÔNG`);
    if (totalPendingReviewsToday > 0) partialSummaryParts.push(`${totalPendingReviewsToday} CHỜ DUYỆT`);

    const headerPoolMixed = [
        `CHỐT CÔNG NGÀY ${shortDate} · ${partialSummaryParts.join(' · ') || `${workedCount} THỢ`}`,
        `TỔNG KẾT ${weekday.upper} ${shortDate} · ${verifiedHeadcount} ANH EM LÊN CA`,
        `ĐIỂM DANH CUỐI NGÀY ${shortDate} (${partialSummaryParts.join(' · ')})`
    ];

    const isAllCleanFull = fullWorkers.length > 0 && hourlyTwoSessionWorkers.length === 0 && partialWorkers.length === 0 && totalPendingReviewsToday === 0;
    const blocks = [
        isAllCleanFull
            ? pickVariantItem(headerPoolFull, seed)
            : pickVariantItem(headerPoolMixed, seed)
    ];

    const formatLateSuffix = (li) => {
        if (!li?.isLate) return '';
        return li.approvedLate ? ' · chấm công muộn, đã duyệt đủ công' : ' · chấm công muộn';
    };

    if (fullWorkers.length > 0) {
        if (partialWorkers.length > 0 || hourlyTwoSessionWorkers.length > 0) {
            blocks.push('Đủ 2 buổi (8g):');
        }
        for (const w of fullWorkers) {
            blocks.push(`• ${w.name}: ${w.label} (${w.hoursLabel})${w.isOt ? ' · Tăng ca' : ''}${formatLateSuffix(w.lateInfo)}`);
        }
    }

    if (hourlyTwoSessionWorkers.length > 0) {
        blocks.push('Chấm theo giờ làm thực tế:');
        for (const w of hourlyTwoSessionWorkers) {
            blocks.push(`• ${w.name}: ${w.label} (${w.hoursLabel})${w.reason ? ` (${w.reason})` : ''}${formatLateSuffix(w.lateInfo)}`);
        }
    }

    if (partialWorkers.length > 0) {
        blocks.push('Mới ghi nhận 1 buổi:');
        for (const w of partialWorkers) {
            blocks.push(`• ${w.name}: ${w.label}${w.reason ? ` (${w.reason})` : ''}${formatLateSuffix(w.lateInfo)}`);
        }
    }

    if (photoReviewsToday.length > 0) {
        blocks.push(`Ảnh chờ kiểm tra lại: ${photoReviewsToday.length} ảnh`);
    }
    if (exceptionReviewsToday.length > 0) {
        blocks.push(`Phát sinh chờ quản lý duyệt: ${exceptionReviewsToday.length} trường hợp`);
    }

    const otWorkers = fullWorkers.filter((w) => w.isOt);
    const closingNotes = [];
    if (isAllCleanFull) {
        if (otWorkers.length > 0) {
            const otNames = otWorkers.map((w) => w.name).join(', ');
            const otPool = [
                `Ghi nhận ${otNames} nay tăng ca muộn — rất nhiệt tình! Chúc cả đội buổi tối nghỉ ngơi thật khỏe nhé.`,
                `Hôm nay ${otNames} bám việc tới tối, cảm ơn tinh thần anh em! Chúc mọi người nghỉ ngơi cho lại sức nhé.`,
                `Cảm ơn anh em giữ nhịp tốt hôm nay, riêng ${otNames} tăng ca thêm giờ — chúc cả nhà tối nay nhiều sức khỏe!`
            ];
            closingNotes.push(pickVariantItem(otPool, seed + 1));
        } else if (weekday.isSunday) {
            closingNotes.push('Cảm ơn anh em Chủ Nhật vẫn đồng lòng bám công trình! Chúc cả đội buổi tối nhiều sức khỏe và bình an.');
        } else if (weekday.isSaturday) {
            closingNotes.push('Nay thứ Bảy chốt ca gọn gàng! Chúc anh em cuối tuần nhiều niềm vui và sức khỏe.');
        } else {
            const cleanFullPool = [
                'Nay anh em làm việc rất năng suất! Tối nghỉ ngơi sớm, chúc cả đội nhiều sức khỏe nhé.',
                'Cả đội phối hợp đều tay và đúng nhịp! Chúc anh em buổi tối vui vẻ bên gia đình.',
                'Xong việc gọn gàng hết rồi, giữ vững tinh thần nhé anh em! Chúc cả đội tối nghỉ ngơi thật khỏe.',
                'Cảm ơn anh em đã cố gắng giữ tiến độ! Chúc mọi người buổi tối ăn ngon, ngủ ngon nhé.',
                'Nay quân số đủ và chốt ca rất gọn! Chúc cả đội luôn dồi dào sức khỏe, làm việc an toàn và suôn sẻ.',
                'Công trường hôm nay chạy rất mượt! Tối nay thư giãn nạp lại năng lượng, chúc cả nhà nhiều sức khỏe.',
                'Một ngày làm việc chuẩn chỉ và nhiệt tình! Chúc anh em buổi tối thoải mái, tràn đầy năng lượng.',
                'Cảm ơn anh em đã đồng lòng hết mình hôm nay! Tối về nghỉ ngơi thật tốt, giữ vững phong độ nhé cả đội!'
            ];
            closingNotes.push(pickVariantItem(cleanFullPool, seed));
        }
    } else {
        const unexplained = partialWorkers.filter((w) => !w.reason);
        const explained = partialWorkers.filter((w) => w.reason);
        if (unexplained.length > 0) {
            const names = unexplained.map((w) => w.name).join(', ');
            closingNotes.push(`Còn ${names} mới có 1 buổi — nếu làm đủ ngày hay bận việc ngoài chưa chụp ảnh thì nhắn lại giúp em nhé.`);
        } else if (explained.length > 0) {
            const names = explained.map((w) => w.name).join(', ');
            closingNotes.push(`Riêng ${names} đã có ghi chú trong ngày; nếu có phát sinh giờ thêm cứ báo lại để cập nhật đúng công nhé.`);
        }
        if (photoReviewsToday.length > 0) {
            closingNotes.push('Có ảnh đang chờ kiểm tra tên/cảnh công trình — anh em rà lại giúp em nhé.');
        }
        if (otWorkers.length > 0) {
            closingNotes.push(`Ghi nhận ${otWorkers.map((w) => w.name).join(', ')} nay tăng ca muộn.`);
        }
        if (unexplained.length === 0 && totalPendingReviewsToday === 0) {
            closingNotes.push('Cảm ơn anh em đã đồng lòng hết mình, chúc cả đội buổi tối nhiều sức khỏe nhé!');
        }
    }

    if (lateWorkers.length > 0) {
        const mmNum = Number(mm);
        const lateItems = lateWorkers.map((lw) => (
            `${lw.name} (${lw.actualClock || '--:--'} · lần ${lw.reminderCount} nhắc nhở${lw.approvedLate ? ', đã duyệt bù giờ' : ''})`
        ));
        blocks.push(`Nhắc nhở chấm công muộn (T${mmNum}): ${lateItems.join('; ')}. Anh em chú ý chụp ảnh đúng giờ 07:30–07:45 nhé.`);
    }

    const totalPrefix = totalCongValue > 0 ? `Tổng: ${totalCongStr} công. ` : '';
    blocks.push(`${totalPrefix}${closingNotes.join(' ')}`);

    if (hashtags.length > 0) {
        blocks.push(hashtags.join('  '));
    }

    return {
        dateStr: targetDateStr,
        shortDate,
        enabled,
        shouldSend,
        reason,
        workedCount,
        fullWorkers,
        hourlyTwoSessionWorkers,
        partialWorkers,
        missingWorkers,
        lateWorkers,
        unmatchedCount: unmatchedToday.length,
        hashtags,
        text: workedCount > 0 ? blocks.join('\n\n') : ''
    };
}

module.exports = {
    DEFAULT_ZALO_ATTENDANCE_CONFIG,
    normalizeViSearchText,
    parseZaloAliases,
    mergeZaloAttendanceConfig,
    sanitizeZaloConfigForClient,
    resolveEffectiveTargetGroup,
    matchWorkerByZaloSender,
    getVietnamClockInfo,
    isBeforeMinWorkHour,
    calculateWorkFromZaloPhotos,
    compareWatermarkAndSendTime,
    computeCachAAttendance,
    removePhotoFromAttendanceRecord,
    appendCaptionSegment,
    attachWorkerNoteToAttendanceRecord,
    classifyZaloNoteException,
    buildZaloExceptionQueueItem,
    resolveZaloExceptionApproval,
    formatZaloBotReplyMessage,
    formatZaloHashtag,
    getWorkerLateCheckInInfo,
    countWorkerLateDaysInMonth,
    buildDailyZaloSummary
};
