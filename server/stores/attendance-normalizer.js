const STANDARD_WORK_MINUTES = 480; // 8 hours = 1 standard workday
const MAX_WORK_MINUTES = 1440; // 24 hours max per day
const DEFAULT_LUNCH_BREAK_MINUTES = 90; // 1 hour 30 minutes default lunch break

const WORK_DETAIL_STATUSES = new Set(['Full', 'Half', 'Hourly']);
const NOTE_ONLY_STATUSES = new Set(['Absent', 'Holiday', 'Leave']);
const TRAVEL_STATUS = 'Travel';
const ATTENDANCE_STATUSES = new Set([
    ...WORK_DETAIL_STATUSES,
    ...NOTE_ONLY_STATUSES,
    TRAVEL_STATUS
]);

function normalizeText(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function normalizeAmount(value) {
    const parsed = Number(value || 0);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function normalizePositiveMinutes(value) {
    const parsed = Math.round(Number(value || 0));
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return Math.min(parsed, MAX_WORK_MINUTES);
}

function normalizeBreakMinutes(value) {
    const parsed = Math.round(Number(value || 0));
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return Math.min(parsed, MAX_WORK_MINUTES);
}

function normalizeClockTime(value) {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
    if (!match) return '';
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
        return '';
    }
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function getWorkMinutes(record) {
    if (!record || !WORK_DETAIL_STATUSES.has(record.status)) return 0;
    const explicitMinutes = normalizePositiveMinutes(record.workMinutes);
    if (record.status === 'Full') {
        return explicitMinutes > 0 ? explicitMinutes : STANDARD_WORK_MINUTES;
    }
    if (record.status === 'Half') {
        return explicitMinutes > 0 ? explicitMinutes : STANDARD_WORK_MINUTES / 2;
    }
    return explicitMinutes;
}

function getWorkDayFraction(record) {
    const mins = getWorkMinutes(record);
    return mins > 0 ? mins / STANDARD_WORK_MINUTES : 0;
}

function calculateDailyWage(dailyRate, workMinutes) {
    const rate = normalizeAmount(dailyRate);
    const mins = normalizePositiveMinutes(workMinutes);
    if (rate <= 0 || mins <= 0) return 0;
    return Math.round((rate * mins) / STANDARD_WORK_MINUTES);
}

function formatWorkDuration(workMinutes) {
    const mins = Math.max(0, Math.round(Number(workMinutes || 0)));
    if (!Number.isFinite(mins) || mins <= 0) return '0g';
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h > 0 && m > 0) return `${h}g ${m}p`;
    if (h > 0) return `${h}g`;
    return `${m}p`;
}

function normalizeAttendanceRecord(record) {
    if (!record || typeof record !== 'object') return null;

    const workerId = record.workerId === undefined || record.workerId === null
        ? ''
        : String(record.workerId);
    const status = typeof record.status === 'string' ? record.status : '';

    if (!workerId || !ATTENDANCE_STATUSES.has(status)) return null;

    const rawPhotos = Array.isArray(record.photos) ? record.photos : [];
    const seenPhotoKeys = new Set();
    const photos = [];
    for (const item of rawPhotos) {
        if (!item || typeof item !== 'object') continue;
        const url = normalizeText(item.url);
        if (!url) continue;
        const dedupKey = normalizeText(item.messageKey) || normalizeText(item.hash) || url;
        if (seenPhotoKeys.has(dedupKey)) continue;
        seenPhotoKeys.add(dedupKey);
        photos.push({
            id: normalizeText(item.id) || dedupKey,
            url,
            session: item.session === 'afternoon' ? 'afternoon' : 'morning',
            capturedAt: normalizeText(item.capturedAt),
            timeLabel: normalizeClockTime(item.timeLabel),
            ...(normalizeClockTime(item.effectiveTimeLabel)
                ? { effectiveTimeLabel: normalizeClockTime(item.effectiveTimeLabel) }
                : {}),
            caption: normalizeText(item.caption),
            senderName: normalizeText(item.senderName),
            hash: normalizeText(item.hash),
            messageKey: normalizeText(item.messageKey),
            watermarkDateStr: normalizeText(item.watermarkDateStr),
            watermarkTimeLabel: normalizeClockTime(item.watermarkTimeLabel),
            sendDateStr: normalizeText(item.sendDateStr),
            sendTimeLabel: normalizeClockTime(item.sendTimeLabel),
            diffMinutes: item.diffMinutes !== null && item.diffMinutes !== undefined && Number.isFinite(Number(item.diffMinutes))
                ? Math.round(Number(item.diffMinutes))
                : null,
            verificationStatus: normalizeText(item.verificationStatus),
            verificationNote: normalizeText(item.verificationNote),
            appHint: normalizeText(item.appHint),
            ...(normalizeText(item.approvedException)
                ? { approvedException: normalizeText(item.approvedException) }
                : {}),
            ...(item.lateReminder === true ? { lateReminder: true } : {}),
            ...(Array.isArray(item.noteKeys) && item.noteKeys.length > 0
                ? { noteKeys: item.noteKeys.map((k) => normalizeText(k)).filter(Boolean).slice(-20) }
                : {})
        });
        if (photos.length >= 20) break;
    }

    const normalized = {
        workerId,
        status,
        dailyRate: 0,
        workMinutes: 0,
        checkIn: '',
        checkOut: '',
        breakMinutes: 0,
        position: '',
        location: '',
        note: normalizeText(record.note),
        travelCost: 0,
        source: record.source === 'zalo_auto' ? 'zalo_auto' : 'manual',
        photos
    };

    if (WORK_DETAIL_STATUSES.has(status)) {
        const mins = normalizePositiveMinutes(record.workMinutes);
        if (status === 'Hourly' && mins <= 0) {
            return null;
        }
        const checkIn = normalizeClockTime(record.checkIn);
        const checkOut = normalizeClockTime(record.checkOut);
        const hasClockPair = Boolean(checkIn && checkOut);

        normalized.dailyRate = normalizeAmount(record.dailyRate);
        normalized.workMinutes = status === 'Full'
            ? (mins > 0 ? mins : STANDARD_WORK_MINUTES)
            : status === 'Half'
                ? (mins > 0 ? mins : STANDARD_WORK_MINUTES / 2)
                : mins;
        normalized.checkIn = hasClockPair ? checkIn : '';
        normalized.checkOut = hasClockPair ? checkOut : '';
        normalized.breakMinutes = hasClockPair ? normalizeBreakMinutes(record.breakMinutes) : 0;
        normalized.position = normalizeText(record.position);
        normalized.location = normalizeText(record.location);
        normalized.travelCost = normalizeAmount(record.travelCost);
        return normalized;
    }

    if (status === TRAVEL_STATUS) {
        normalized.travelCost = normalizeAmount(record.travelCost);
    }

    return normalized;
}

function normalizeAttendanceRecords(records) {
    return Array.isArray(records)
        ? records.map(normalizeAttendanceRecord).filter(Boolean)
        : [];
}

function normalizeAttendanceEntries(entries) {
    return Array.isArray(entries)
        ? entries
            .map((entry) => {
                const date = typeof entry?.date === 'string' ? entry.date : '';
                if (!date) return null;

                return {
                    date,
                    records: normalizeAttendanceRecords(entry.records)
                };
            })
            .filter(Boolean)
        : [];
}

module.exports = {
    ATTENDANCE_STATUSES,
    DEFAULT_LUNCH_BREAK_MINUTES,
    MAX_WORK_MINUTES,
    STANDARD_WORK_MINUTES,
    WORK_DETAIL_STATUSES,
    calculateDailyWage,
    formatWorkDuration,
    getWorkDayFraction,
    getWorkMinutes,
    normalizeAttendanceEntries,
    normalizeAttendanceRecord,
    normalizeAttendanceRecords,
    normalizeClockTime
};
