export const STANDARD_WORK_MINUTES = 480; // 8 hours = 1 workday
export const HALF_WORK_MINUTES = 240;     // 4 hours = 0.5 workday
export const MAX_WORK_MINUTES = 1440;     // 24 hours max per day
export const DEFAULT_LUNCH_BREAK_MINUTES = 90; // 1 hour 30 minutes default lunch break

export const WORK_DETAIL_STATUSES = new Set(['Full', 'Half', 'Hourly']);

export const TIME_PRESETS = [
  '06:30', '07:00', '07:30', '08:00', '08:30', '09:00',
  '11:30', '12:00', '13:00', '13:30',
  '15:30', '16:00', '16:30', '17:00', '17:30', '18:00', '19:00'
];

export const SHIFT_PRESETS = [
  {
    id: 'full',
    label: 'Đủ 8g',
    range: '07:30–17:00',
    checkIn: '07:30',
    checkOut: '17:00',
    breakMinutes: DEFAULT_LUNCH_BREAK_MINUTES
  },
  {
    id: 'short',
    label: '6g 30p',
    range: '07:30–15:30',
    checkIn: '07:30',
    checkOut: '15:30',
    breakMinutes: DEFAULT_LUNCH_BREAK_MINUTES
  },
  {
    id: 'half',
    label: 'Nửa 4g',
    range: '07:30–11:30',
    checkIn: '07:30',
    checkOut: '11:30',
    breakMinutes: 0
  }
];

export function normalizeWorkMinutes(value) {
  const parsed = Math.round(Number(value || 0));
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(parsed, MAX_WORK_MINUTES);
}

export function normalizeClockString(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';

  const colonMatch = /^(\d{1,2}):(\d{1,2})$/.exec(trimmed);
  if (colonMatch) {
    const h = Number(colonMatch[1]);
    const m = Number(colonMatch[2]);
    if (Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
    return '';
  }

  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 1 || digits.length === 2) {
    const h = Number(digits);
    return h >= 0 && h <= 23 ? `${String(h).padStart(2, '0')}:00` : '';
  }
  if (digits.length === 3) {
    const h = Number(digits.slice(0, 1));
    const m = Number(digits.slice(1));
    return h >= 0 && h <= 9 && m >= 0 && m <= 59 ? `0${h}:${String(m).padStart(2, '0')}` : '';
  }
  if (digits.length === 4) {
    const h = Number(digits.slice(0, 2));
    const m = Number(digits.slice(2));
    return h >= 0 && h <= 23 && m >= 0 && m <= 59 ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` : '';
  }

  return '';
}

export function parseClockMinutes(clockStr) {
  const normalized = normalizeClockString(clockStr);
  if (!normalized) return null;
  const [hStr, mStr] = normalized.split(':');
  return Number(hStr) * 60 + Number(mStr);
}

export function shouldAutoEnableLunch(checkIn, checkOut) {
  const inM = parseClockMinutes(checkIn);
  const outM = parseClockMinutes(checkOut);
  if (inM === null || outM === null) return false;
  return inM <= 11 * 60 + 30 && outM >= 13 * 60 + 30;
}

export function calculateInOutMinutes(checkIn, checkOut, breakMinutes = DEFAULT_LUNCH_BREAK_MINUTES) {
  const inM = parseClockMinutes(checkIn);
  const outM = parseClockMinutes(checkOut);
  if (inM === null || outM === null) {
    return {
      valid: false,
      grossMinutes: 0,
      breakDeducted: 0,
      netMinutes: 0,
      error: 'Vui lòng nhập giờ vào / giờ ra đúng định dạng HH:mm.'
    };
  }
  if (outM <= inM) {
    return {
      valid: false,
      grossMinutes: 0,
      breakDeducted: 0,
      netMinutes: 0,
      error: 'Giờ ra phải lớn hơn giờ vào.'
    };
  }

  const grossMinutes = outM - inM;
  const safeBreak = Math.max(0, Math.round(Number(breakMinutes || 0)));
  const breakDeducted = Math.min(grossMinutes, safeBreak);
  const netMinutes = Math.max(0, grossMinutes - breakDeducted);

  return {
    valid: netMinutes > 0,
    grossMinutes,
    breakDeducted,
    netMinutes,
    error: netMinutes <= 0 ? 'Thời gian làm sau khi trừ nghỉ trưa phải lớn hơn 0.' : ''
  };
}

export function getRecordWorkMinutes(record) {
  if (!record || !WORK_DETAIL_STATUSES.has(record.status)) return 0;
  const mins = normalizeWorkMinutes(record.workMinutes);
  if (record.status === 'Full') {
    return mins > 0 ? mins : STANDARD_WORK_MINUTES;
  }
  if (record.status === 'Half') {
    return mins > 0 ? mins : HALF_WORK_MINUTES;
  }
  return mins;
}

export function calculateWageFromMinutes(dailyRate, workMinutes) {
  const rate = Number(dailyRate || 0);
  const mins = normalizeWorkMinutes(workMinutes);
  if (!Number.isFinite(rate) || rate <= 0 || mins <= 0) return 0;
  return Math.round((rate * mins) / STANDARD_WORK_MINUTES);
}

export function calculateRecordWage(record, fallbackDailyRate = 0) {
  if (!record || !WORK_DETAIL_STATUSES.has(record.status)) return 0;
  const rate = Number(record.dailyRate || fallbackDailyRate || 0);
  const mins = getRecordWorkMinutes(record);
  return calculateWageFromMinutes(rate, mins);
}

export function formatDurationVi(workMinutes) {
  const mins = Math.max(0, Math.round(Number(workMinutes || 0)));
  if (!Number.isFinite(mins) || mins <= 0) return '0g';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h}g ${m}p`;
  if (h > 0) return `${h}g`;
  return `${m}p`;
}

export function formatDaysValueVi(daysValue) {
  const rounded = Math.round(Number(daysValue || 0) * 100) / 100;
  return String(rounded).replace('.', ',');
}

export function formatDaysFromMinutesVi(totalMinutes) {
  const mins = Number(totalMinutes || 0);
  const days = mins > 0 ? mins / STANDARD_WORK_MINUTES : 0;
  return `${formatDaysValueVi(days)} công`;
}
