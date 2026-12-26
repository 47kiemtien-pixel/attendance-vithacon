import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getWorkers, getAttendance, saveAttendanceRecord, getSettings, resolveServerAssetUrl } from '../api';
import dayjs from 'dayjs';
import { 
  CalendarCheck, ChevronLeft, ChevronRight, ChevronDown, X, User, 
  Briefcase, MapPin, Wallet, Search, Clock, Utensils, RotateCcw, Camera
} from 'lucide-react';
import CurrencyInput from './CurrencyInput';
import { formatVndCurrency, parseVndAmount } from '../utils/currency';
import {
  STANDARD_WORK_MINUTES,
  HALF_WORK_MINUTES,
  MAX_WORK_MINUTES,
  DEFAULT_LUNCH_BREAK_MINUTES,
  WORK_DETAIL_STATUSES,
  TIME_PRESETS,
  SHIFT_PRESETS,
  normalizeWorkMinutes,
  normalizeClockString,
  shouldAutoEnableLunch,
  calculateInOutMinutes,
  getRecordWorkMinutes,
  calculateWageFromMinutes,
  calculateRecordWage,
  formatDurationVi,
  formatDaysValueVi
} from '../utils/attendance';
import { useToast } from './Toast';

const weekdayLabels = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
const getMonday = (date) => {
  const offset = (date.day() + 6) % 7;
  return date.subtract(offset, 'day');
};
const getPresetLabel = (preset) => {
  const base = [preset.position, preset.location].filter(Boolean).join(' - ');
  return base || 'Mẫu chưa đặt';
};

const QUICK_WORK_STATUSES = [
  { value: 'Full', label: 'Công' },
  { value: 'Half', label: '1/2' },
  { value: 'Hourly', label: 'Giờ' }
];
const QUICK_OTHER_STATUSES = [
  { value: 'Absent', label: 'Nghỉ' },
  { value: 'Leave', label: 'Phép' },
  { value: 'Holiday', label: 'Lễ' },
  { value: 'Travel', label: 'Đi' }
];

const splitWorkMinutes = (totalMinutes) => {
  const safe = normalizeWorkMinutes(totalMinutes);
  return {
    hours: String(Math.floor(safe / 60)),
    minutes: String(safe % 60)
  };
};

const buildAttendancePayload = ({
  status,
  dailyRate,
  position,
  location,
  note,
  workMinutes,
  checkIn = '',
  checkOut = '',
  breakMinutes = 0
}) => {
  const normalizedNote = typeof note === 'string' ? note.trim() : '';

  if (WORK_DETAIL_STATUSES.has(status)) {
    const resolvedMinutes = status === 'Full'
      ? STANDARD_WORK_MINUTES
      : status === 'Half'
        ? HALF_WORK_MINUTES
        : normalizeWorkMinutes(workMinutes);
    const cleanIn = normalizeClockString(checkIn);
    const cleanOut = normalizeClockString(checkOut);
    const hasClockPair = Boolean(cleanIn && cleanOut);

    return {
      status,
      dailyRate: parseVndAmount(dailyRate),
      position: typeof position === 'string' ? position.trim() : '',
      location: typeof location === 'string' ? location.trim() : '',
      note: normalizedNote,
      travelCost: 0,
      workMinutes: resolvedMinutes,
      checkIn: hasClockPair ? cleanIn : '',
      checkOut: hasClockPair ? cleanOut : '',
      breakMinutes: hasClockPair ? Math.max(0, Math.round(Number(breakMinutes || 0))) : 0
    };
  }

  return {
    status,
    dailyRate: 0,
    position: '',
    location: '',
    note: normalizedNote,
    travelCost: 0,
    workMinutes: 0,
    checkIn: '',
    checkOut: '',
    breakMinutes: 0
  };
};

const Attendance = () => {
  const toast = useToast();
  const [workers, setWorkers] = useState([]);
  const [attendance, setAttendance] = useState([]);
  const [presets, setPresets] = useState([]);
  const [loading, setLoading] = useState(true);
  const [currentDate, setCurrentDate] = useState(dayjs());
  const [selectedCell, setSelectedCell] = useState(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editStatus, setEditStatus] = useState('Absent');
  const [editInTime, setEditInTime] = useState('07:30');
  const [editOutTime, setEditOutTime] = useState('17:00');
  const [editHasLunch, setEditHasLunch] = useState(true);
  const [editManualMode, setEditManualMode] = useState(false);
  const [openClockField, setOpenClockField] = useState(null);
  const [openPresetMenu, setOpenPresetMenu] = useState(false);
  const [editHours, setEditHours] = useState('0');
  const [editMinutes, setEditMinutes] = useState('0');
  const [timeError, setTimeError] = useState('');
  const [editRate, setEditRate] = useState('');
  const [editPosition, setEditPosition] = useState('');
  const [editLocation, setEditLocation] = useState('');
  const [editNote, setEditNote] = useState('');
  const hoursInputRef = useRef(null);
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [saving, setSaving] = useState(false);
  const [viewMode, setViewMode] = useState('week');
  const [weekStartDate, setWeekStartDate] = useState(() => getMonday(dayjs()));
  const [mobileSearchTerm, setMobileSearchTerm] = useState('');
  const [mobileStatusFilter, setMobileStatusFilter] = useState('all');
  const [quickSavingKey, setQuickSavingKey] = useState('');
  const [lightboxPhoto, setLightboxPhoto] = useState(null);
  const [mobileDisplayMode, setMobileDisplayMode] = useState(() => {
    return localStorage.getItem('attendance_mobile_mode') || 'cards';
  });

  const daysInMonth = currentDate.daysInMonth();
  const year = currentDate.year();
  const month = currentDate.month() + 1;
  const monthText = currentDate.format('MM/YYYY');

  useEffect(() => {
    fetchData();
  }, [currentDate]);

  useEffect(() => {
    const today = dayjs();
    const isCurrentMonth =
      currentDate.month() === today.month() &&
      currentDate.year() === today.year();

    setWeekStartDate(isCurrentMonth ? getMonday(today) : getMonday(currentDate.date(1)));
  }, [currentDate]);

  const fetchData = async () => {
    setLoading(true);
    try {
      // Fetch workers first as priority
      const workersRes = await getWorkers();
      setWorkers(workersRes || []);

      // Then try to fetch others
      try {
        const [attendanceRes, settingsRes] = await Promise.all([
          getAttendance(),
          getSettings()
        ]);
        setAttendance(attendanceRes || []);
        setPresets(settingsRes?.presetJobs || []);
      } catch (innerError) {
        console.error('Error fetching supplementary data:', innerError);
      }
    } catch (error) {
      console.error('Critical error fetching workers:', error);
      toast.error('Không thể tải danh sách công nhân. Vui lòng kiểm tra kết nối máy chủ.');
    } finally {
      setLoading(false);
    }
  };

  const todayIso = dayjs().format('YYYY-MM-DD');

  const getDayRecord = (workerId, dateStr) => {
    const dayData = attendance.find((item) => item.date === dateStr);
    return dayData?.records.find((record) => record.workerId === workerId) || null;
  };

  const activeWorkers = useMemo(() => {
    return workers
      .filter((worker) => worker.status !== 'resigned')
      .sort((firstWorker, secondWorker) => String(firstWorker.name || '').localeCompare(
        String(secondWorker.name || ''),
        'vi',
        { sensitivity: 'base' }
      ));
  }, [workers]);

  const summary = useMemo(() => {
    let full = 0;
    let half = 0;
    let hourly = 0;
    attendance.forEach((entry) => {
      if (!entry.date.startsWith(`${year}-${String(month).padStart(2, '0')}`)) return;
      entry.records.forEach((record) => {
        const isActive = activeWorkers.some((w) => String(w.id) === String(record.workerId));
        if (isActive) {
          if (record.status === 'Full') full += 1;
          else if (record.status === 'Half') half += 1;
          else if (record.status === 'Hourly') hourly += 1;
        }
      });
    });
    return { full, half, hourly };
  }, [attendance, month, year, activeWorkers]);

  const weekLabel = useMemo(() => {
    const endDate = weekStartDate.add(6, 'day');
    return `${weekStartDate.format('DD/MM')}-${endDate.format('DD/MM')}`;
  }, [weekStartDate]);

  const mobileDateIso = currentDate.format('YYYY-MM-DD');

  const mobileDaySummary = useMemo(() => {
    let completed = 0;
    activeWorkers.forEach((worker) => {
      if (getDayRecord(worker.id, mobileDateIso)) completed += 1;
    });
    return { completed, total: activeWorkers.length };
  }, [attendance, mobileDateIso, activeWorkers]);

  const mobileWorkers = useMemo(() => {
    const keyword = mobileSearchTerm.trim().toLowerCase();
    return activeWorkers.filter((worker) => {
      const record = getDayRecord(worker.id, mobileDateIso);
      const status = record?.status || 'empty';
      const matchesSearch = !keyword || String(worker.name || '').toLowerCase().includes(keyword);
      const matchesFilter =
        mobileStatusFilter === 'all' ||
        (mobileStatusFilter === 'empty' && !record) ||
        (mobileStatusFilter === 'done' && Boolean(record)) ||
        status === mobileStatusFilter;

      return matchesSearch && matchesFilter;
    });
  }, [attendance, mobileDateIso, mobileSearchTerm, mobileStatusFilter, activeWorkers]);

  const visibleDateHeaders = useMemo(() => {
    const dates = viewMode === 'month'
      ? Array.from({ length: daysInMonth }, (_, index) =>
          dayjs(`${year}-${String(month).padStart(2, '0')}-${String(index + 1).padStart(2, '0')}`)
        )
      : Array.from({ length: 7 }, (_, index) => weekStartDate.add(index, 'day'));

    return dates.map((date) => {
      return {
        key: date.format('YYYY-MM-DD'),
        iso: date.format('YYYY-MM-DD'),
        weekday: weekdayLabels[date.day()],
        dateLabel: date.format('DD/MM'),
        isOutsideMonth: date.month() !== currentDate.month()
      };
    });
  }, [currentDate, daysInMonth, month, viewMode, weekStartDate, year]);

  useEffect(() => {
    if (!isModalOpen) return undefined;

    const handleDocMouseDown = (event) => {
      if (openClockField && !event.target.closest('[data-clock-wrap]')) {
        setOpenClockField(null);
      }
      if (openPresetMenu && !event.target.closest('[data-preset-wrap]')) {
        setOpenPresetMenu(false);
      }
    };

    const handleDocKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      if (lightboxPhoto) {
        setLightboxPhoto(null);
      } else if (openClockField) {
        setOpenClockField(null);
      } else if (openPresetMenu) {
        setOpenPresetMenu(false);
      } else {
        setIsModalOpen(false);
      }
    };

    document.addEventListener('mousedown', handleDocMouseDown);
    document.addEventListener('keydown', handleDocKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleDocMouseDown);
      document.removeEventListener('keydown', handleDocKeyDown);
    };
  }, [isModalOpen, openClockField, openPresetMenu, lightboxPhoto]);

  const openAttendanceModal = (worker, dayLabel, dateStr, overrideStatus = null) => {
    const record = getDayRecord(worker.id, dateStr);
    const initialStatus = overrideStatus || (record ? record.status : 'Absent');
    const existingMinutes = getRecordWorkMinutes(record);

    setSelectedCell({ worker, dateStr, day: dayLabel });
    setEditStatus(initialStatus);
    setOpenClockField(null);
    setOpenPresetMenu(false);

    if (initialStatus === 'Full') {
      const checkIn = record?.checkIn || '07:30';
      const checkOut = record?.checkOut || '17:00';
      const hasLunch = record?.checkIn ? Number(record.breakMinutes || 0) > 0 : true;
      setEditInTime(checkIn);
      setEditOutTime(checkOut);
      setEditHasLunch(hasLunch);
      setEditManualMode(false);
      setEditHours('8');
      setEditMinutes('0');
    } else if (initialStatus === 'Half') {
      const checkIn = record?.checkIn || '07:30';
      const checkOut = record?.checkOut || '11:30';
      const hasLunch = record?.checkIn ? Number(record.breakMinutes || 0) > 0 : false;
      setEditInTime(checkIn);
      setEditOutTime(checkOut);
      setEditHasLunch(hasLunch);
      setEditManualMode(false);
      setEditHours('4');
      setEditMinutes('0');
    } else if (initialStatus === 'Hourly') {
      const hasSavedClock = Boolean(record?.checkIn && record?.checkOut);
      if (hasSavedClock) {
        const hasLunch = Number(record.breakMinutes || 0) > 0;
        const calc = calculateInOutMinutes(record.checkIn, record.checkOut, hasLunch ? DEFAULT_LUNCH_BREAK_MINUTES : 0);
        const matchesCalc = calc.valid && existingMinutes > 0 && calc.netMinutes === existingMinutes;
        const parts = splitWorkMinutes(existingMinutes || calc.netMinutes);
        setEditInTime(record.checkIn);
        setEditOutTime(record.checkOut);
        setEditHasLunch(hasLunch);
        setEditManualMode(!matchesCalc && existingMinutes > 0);
        setEditHours(parts.hours);
        setEditMinutes(parts.minutes);
      } else if (existingMinutes > 0) {
        const parts = splitWorkMinutes(existingMinutes);
        setEditInTime('07:30');
        setEditOutTime('17:00');
        setEditHasLunch(true);
        setEditManualMode(true);
        setEditHours(parts.hours);
        setEditMinutes(parts.minutes);
      } else {
        setEditInTime('07:30');
        setEditOutTime('15:30');
        setEditHasLunch(true);
        setEditManualMode(false);
        setEditHours('6');
        setEditMinutes('30');
      }
      setTimeout(() => {
        hoursInputRef.current?.focus();
        hoursInputRef.current?.select();
      }, 0);
    } else {
      setEditInTime('07:30');
      setEditOutTime('17:00');
      setEditHasLunch(true);
      setEditManualMode(false);
      setEditHours('0');
      setEditMinutes('0');
    }

    setTimeError('');
    setEditRate(record?.dailyRate || worker.dailyRate || '');
    setEditPosition(record?.position ?? '');
    setEditLocation(record?.location ?? '');
    setEditNote(record?.note ?? '');
    setSelectedPresetId('');
    setIsModalOpen(true);
  };

  const handleCellClick = (worker, dayLabel, dateStr) => {
    openAttendanceModal(worker, dayLabel, dateStr);
  };

  const syncStatusFromMinutes = (totalMinutes, fallbackStatus = 'Hourly') => {
    if (totalMinutes === STANDARD_WORK_MINUTES) {
      setEditStatus('Full');
    } else if (totalMinutes === HALF_WORK_MINUTES) {
      setEditStatus('Half');
    } else {
      setEditStatus(fallbackStatus);
    }
  };

  const applyInOutCalculation = (nextIn, nextOut, nextHasLunch, { keepStatus = false } = {}) => {
    setEditManualMode(false);
    setTimeError('');
    const calc = calculateInOutMinutes(nextIn, nextOut, nextHasLunch ? DEFAULT_LUNCH_BREAK_MINUTES : 0);
    if (calc.valid) {
      const parts = splitWorkMinutes(calc.netMinutes);
      setEditHours(parts.hours);
      setEditMinutes(parts.minutes);
      if (!keepStatus) {
        syncStatusFromMinutes(calc.netMinutes, 'Hourly');
      }
    } else {
      setEditHours('0');
      setEditMinutes('0');
      if (!keepStatus) {
        setEditStatus('Hourly');
      }
    }
  };

  const handleEditStatusChange = (status) => {
    setEditStatus(status);
    setTimeError('');
    setOpenClockField(null);

    if (status === 'Full') {
      setEditInTime('07:30');
      setEditOutTime('17:00');
      setEditHasLunch(true);
      setEditManualMode(false);
      setEditHours('8');
      setEditMinutes('0');
    } else if (status === 'Half') {
      setEditInTime('07:30');
      setEditOutTime('11:30');
      setEditHasLunch(false);
      setEditManualMode(false);
      setEditHours('4');
      setEditMinutes('0');
    } else if (status === 'Hourly') {
      const currentTotal = (parseInt(editHours || '0', 10) || 0) * 60 + (parseInt(editMinutes || '0', 10) || 0);
      if (currentTotal <= 0) {
        setEditInTime('07:30');
        setEditOutTime('15:30');
        setEditHasLunch(true);
        setEditManualMode(false);
        setEditHours('6');
        setEditMinutes('30');
      }
      setTimeout(() => {
        hoursInputRef.current?.focus();
        hoursInputRef.current?.select();
      }, 0);
    }

    if (
      WORK_DETAIL_STATUSES.has(status)
      && parseVndAmount(editRate) <= 0
      && Number(selectedCell?.worker?.dailyRate || 0) > 0
    ) {
      setEditRate(selectedCell.worker.dailyRate);
    }
  };

  const handleShiftPresetSelect = (preset) => {
    const nextLunch = Number(preset.breakMinutes || 0) > 0;
    setEditInTime(preset.checkIn);
    setEditOutTime(preset.checkOut);
    setEditHasLunch(nextLunch);
    setOpenClockField(null);
    applyInOutCalculation(preset.checkIn, preset.checkOut, nextLunch);
  };

  const handlePickClockTime = (field, clockValue) => {
    const nextIn = field === 'in' ? clockValue : editInTime;
    const nextOut = field === 'out' ? clockValue : editOutTime;
    const nextLunch = shouldAutoEnableLunch(nextIn, nextOut);
    setEditInTime(nextIn);
    setEditOutTime(nextOut);
    setEditHasLunch(nextLunch);
    setOpenClockField(null);
    applyInOutCalculation(nextIn, nextOut, nextLunch);
  };

  const handleClockInputChange = (field, raw) => {
    const filtered = raw.replace(/[^\d:]/g, '').slice(0, 5);
    const nextIn = field === 'in' ? filtered : editInTime;
    const nextOut = field === 'out' ? filtered : editOutTime;
    if (field === 'in') setEditInTime(filtered);
    else setEditOutTime(filtered);

    const normIn = normalizeClockString(nextIn);
    const normOut = normalizeClockString(nextOut);
    if (normIn && normOut) {
      applyInOutCalculation(normIn, normOut, editHasLunch);
    } else {
      setEditManualMode(false);
      setTimeError('');
    }
  };

  const handleClockInputBlur = (field) => {
    const raw = field === 'in' ? editInTime : editOutTime;
    const normalized = normalizeClockString(raw);
    if (!normalized) return;
    const nextIn = field === 'in' ? normalized : normalizeClockString(editInTime) || editInTime;
    const nextOut = field === 'out' ? normalized : normalizeClockString(editOutTime) || editOutTime;
    if (field === 'in') setEditInTime(normalized);
    else setEditOutTime(normalized);
    if (normalizeClockString(nextIn) && normalizeClockString(nextOut)) {
      applyInOutCalculation(nextIn, nextOut, editHasLunch);
    }
  };

  const handleToggleLunchBreak = () => {
    const nextLunch = !editHasLunch;
    setEditHasLunch(nextLunch);
    applyInOutCalculation(editInTime, editOutTime, nextLunch);
  };

  const handleResyncFromInOut = () => {
    const nextIn = normalizeClockString(editInTime) || '07:30';
    const nextOut = normalizeClockString(editOutTime) || '17:00';
    setEditInTime(nextIn);
    setEditOutTime(nextOut);
    applyInOutCalculation(nextIn, nextOut, editHasLunch);
  };

  const syncStatusFromTimeStrings = (nextHoursStr, nextMinutesStr) => {
    const h = parseInt(nextHoursStr || '0', 10) || 0;
    const m = h >= 24 ? 0 : (parseInt(nextMinutesStr || '0', 10) || 0);
    const total = Math.min(MAX_WORK_MINUTES, h * 60 + m);
    setEditManualMode(true);
    setTimeError('');
    syncStatusFromMinutes(total, 'Hourly');
  };

  const handleHoursChange = (raw) => {
    const digits = raw.replace(/\D/g, '');
    if (digits === '') {
      setEditHours('');
      syncStatusFromTimeStrings('0', editMinutes);
      return;
    }
    const clamped = Math.min(24, Math.max(0, parseInt(digits, 10)));
    const nextHoursStr = String(clamped);
    const nextMinutesStr = clamped === 24 ? '0' : editMinutes;
    setEditHours(nextHoursStr);
    if (clamped === 24) setEditMinutes('0');
    syncStatusFromTimeStrings(nextHoursStr, nextMinutesStr);
  };

  const handleMinutesChange = (raw) => {
    const digits = raw.replace(/\D/g, '');
    if (digits === '') {
      setEditMinutes('');
      syncStatusFromTimeStrings(editHours, '0');
      return;
    }
    const parsed = parseInt(digits, 10);
    const hoursNum = parseInt(editHours || '0', 10) || 0;
    const clamped = hoursNum >= 24 ? 0 : Math.min(59, Math.max(0, parsed));
    const nextMinutesStr = String(clamped);
    setEditMinutes(nextMinutesStr);
    syncStatusFromTimeStrings(editHours, nextMinutesStr);
  };

  const inOutCalculation = useMemo(() => {
    return calculateInOutMinutes(
      editInTime,
      editOutTime,
      editHasLunch ? DEFAULT_LUNCH_BREAK_MINUTES : 0
    );
  }, [editInTime, editOutTime, editHasLunch]);

  const computedModalMinutes = useMemo(() => {
    if (!WORK_DETAIL_STATUSES.has(editStatus)) return 0;
    if (!editManualMode) {
      return inOutCalculation.valid ? inOutCalculation.netMinutes : 0;
    }
    const h = Math.min(24, Math.max(0, parseInt(editHours || '0', 10) || 0));
    const m = h >= 24 ? 0 : Math.min(59, Math.max(0, parseInt(editMinutes || '0', 10) || 0));
    return Math.min(MAX_WORK_MINUTES, h * 60 + m);
  }, [editStatus, editManualMode, inOutCalculation, editHours, editMinutes]);

  const handleQuickStatus = async (worker, status) => {
    if (status === 'Hourly') {
      openAttendanceModal(worker, currentDate.format('DD/MM'), mobileDateIso, 'Hourly');
      return;
    }

    const key = `${worker.id}-${mobileDateIso}-${status}`;
    setQuickSavingKey(key);
    try {
      const currentRecord = getDayRecord(worker.id, mobileDateIso);
      const timeMeta = status === 'Full'
        ? { checkIn: '07:30', checkOut: '17:00', breakMinutes: DEFAULT_LUNCH_BREAK_MINUTES }
        : status === 'Half'
          ? { checkIn: '07:30', checkOut: '11:30', breakMinutes: 0 }
          : { checkIn: '', checkOut: '', breakMinutes: 0 };

      const recordPayload = buildAttendancePayload({
        status,
        dailyRate: WORK_DETAIL_STATUSES.has(status) ? (currentRecord?.dailyRate || worker.dailyRate || '') : '',
        position: currentRecord?.position || '',
        location: currentRecord?.location || '',
        note: currentRecord?.note || '',
        workMinutes: status === 'Full' ? STANDARD_WORK_MINUTES : status === 'Half' ? HALF_WORK_MINUTES : 0,
        ...timeMeta
      });

      await saveAttendanceRecord(
        mobileDateIso,
        worker.id,
        recordPayload.status,
        recordPayload.dailyRate,
        recordPayload.position,
        recordPayload.location,
        recordPayload.note,
        0,
        recordPayload.workMinutes,
        {
          checkIn: recordPayload.checkIn,
          checkOut: recordPayload.checkOut,
          breakMinutes: recordPayload.breakMinutes,
          source: 'manual',
          ...(currentRecord?.photos !== undefined ? { photos: currentRecord.photos } : {})
        }
      );
      await fetchData();
      toast.success(`Đã cập nhật công cho ${worker.name}`);
    } catch (error) {
      console.error('Error quick saving record', error);
      toast.error('Không thể lưu chấm công nhanh. Vui lòng thử lại.');
    } finally {
      setQuickSavingKey('');
    }
  };

  const handleSaveCell = async () => {
    if (!selectedCell) return;

    if (WORK_DETAIL_STATUSES.has(editStatus)) {
      if (!editManualMode && !inOutCalculation.valid) {
        setTimeError(inOutCalculation.error);
        return;
      }
      if (computedModalMinutes <= 0) {
        setTimeError('Vui lòng nhập số giờ hoặc phút lớn hơn 0.');
        hoursInputRef.current?.focus();
        return;
      }
    }

    setSaving(true);
    try {
      const timeMeta = WORK_DETAIL_STATUSES.has(editStatus) && !editManualMode
        ? {
            checkIn: normalizeClockString(editInTime),
            checkOut: normalizeClockString(editOutTime),
            breakMinutes: editHasLunch ? DEFAULT_LUNCH_BREAK_MINUTES : 0
          }
        : { checkIn: '', checkOut: '', breakMinutes: 0 };

      const recordPayload = buildAttendancePayload({
        status: editStatus,
        dailyRate: WORK_DETAIL_STATUSES.has(editStatus)
          ? (parseVndAmount(editRate) || selectedCell.worker.dailyRate || '')
          : editRate,
        position: editPosition,
        location: editLocation,
        note: editNote,
        workMinutes: computedModalMinutes,
        ...timeMeta
      });

      const existingModalRecord = getDayRecord(selectedCell.worker.id, selectedCell.dateStr);
      await saveAttendanceRecord(
        selectedCell.dateStr,
        selectedCell.worker.id,
        recordPayload.status,
        recordPayload.dailyRate,
        recordPayload.position,
        recordPayload.location,
        recordPayload.note,
        0,
        recordPayload.workMinutes,
        {
          checkIn: recordPayload.checkIn,
          checkOut: recordPayload.checkOut,
          breakMinutes: recordPayload.breakMinutes,
          source: 'manual',
          ...(existingModalRecord?.photos !== undefined ? { photos: existingModalRecord.photos } : {})
        }
      );
      await fetchData();
      setIsModalOpen(false);
      toast.success('Đã lưu chi tiết chấm công thành công!');
    } catch (error) {
      console.error('Error saving record', error);
      toast.error('Có lỗi xảy ra khi lưu chi tiết chấm công.');
    } finally {
      setSaving(false);
    }
  };

  const showWorkDetailForm = WORK_DETAIL_STATUSES.has(editStatus);
  const showSupplementaryForm = !showWorkDetailForm;

  return (
    <div className="screen-page">
      <section className="panel compact-panel">
        <div className="toolbar-row">
          <div>
            <div className="panel-kicker">Bảng chấm công</div>
            <h1 className="page-title compact-title">
              <CalendarCheck size={22} color="var(--primary)" /> Chấm công tháng {monthText}
            </h1>
          </div>

          <div className="toolbar-actions">
            <div className="segmented-control">
              <button className={`segment-btn ${viewMode === 'week' ? 'active' : ''}`} onClick={() => setViewMode('week')}>
                Theo tuần
              </button>
              <button className={`segment-btn ${viewMode === 'month' ? 'active' : ''}`} onClick={() => setViewMode('month')}>
                Cả tháng
              </button>
            </div>
            <button className="btn btn-outline" onClick={() => setCurrentDate((value) => value.subtract(1, 'month'))}>
              <ChevronLeft size={16} /> Tháng trước
            </button>
            <div className="period-pill compact-pill">{monthText}</div>
            <button className="btn btn-outline" onClick={() => setCurrentDate((value) => value.add(1, 'month'))}>
              Tháng sau <ChevronRight size={16} />
            </button>
          </div>
        </div>

        <div className="toolbar-meta">
          <span>{activeWorkers.length} công nhân</span>
          <span>{summary.full} công đủ</span>
          <span>{summary.half} nửa công</span>
          {summary.hourly > 0 && <span>{summary.hourly} theo giờ</span>}
          <span>{viewMode === 'week' ? `Đang xem tuần ${weekLabel}` : 'Đang xem cả tháng'}</span>
        </div>

        <div className="mobile-attendance-controls">
          <div className="mobile-view-toggle-bar">
            <button
              type="button"
              className={`mobile-toggle-pill ${mobileDisplayMode === 'cards' ? 'active' : ''}`}
              onClick={() => {
                setMobileDisplayMode('cards');
                localStorage.setItem('attendance_mobile_mode', 'cards');
              }}
            >
              📋 Thẻ chấm công ngày
            </button>
            <button
              type="button"
              className={`mobile-toggle-pill ${mobileDisplayMode === 'table' ? 'active' : ''}`}
              onClick={() => {
                setMobileDisplayMode('table');
                localStorage.setItem('attendance_mobile_mode', 'table');
              }}
            >
              📊 Bảng cả tháng
            </button>
          </div>

          <div className="mobile-date-nav-bar">
            <button
              className="btn btn-outline mobile-nav-arrow"
              type="button"
              onClick={() => setCurrentDate((value) => value.subtract(1, 'day'))}
              title="Ngày trước"
            >
              <ChevronLeft size={18} />
            </button>
            <div className="mobile-date-picker-wrap">
              <input
                className="mobile-date-picker-input"
                type="date"
                value={mobileDateIso}
                onChange={(event) => setCurrentDate(dayjs(event.target.value))}
              />
              <div className="mobile-date-display-label">
                <span className="mobile-date-weekday">{weekdayLabels[currentDate.day()]}</span>
                <span className="mobile-date-num">{currentDate.format('DD/MM/YYYY')}</span>
              </div>
            </div>
            <button
              className="btn btn-outline mobile-nav-arrow"
              type="button"
              onClick={() => setCurrentDate((value) => value.add(1, 'day'))}
              title="Ngày sau"
            >
              <ChevronRight size={18} />
            </button>
            {mobileDateIso !== todayIso && (
              <button
                className="mobile-today-jump-btn"
                type="button"
                onClick={() => setCurrentDate(dayjs())}
              >
                Hôm nay
              </button>
            )}
          </div>
          <div className="mobile-progress">
            <div className="mobile-progress-copy">
              <strong>{mobileDaySummary.completed}/{mobileDaySummary.total}</strong>
              <span>đã chấm ngày {currentDate.format('DD/MM/YYYY')}</span>
            </div>
            <div className="mobile-progress-track">
              <div
                className="mobile-progress-fill"
                style={{ width: `${mobileDaySummary.total ? (mobileDaySummary.completed / mobileDaySummary.total) * 100 : 0}%` }}
              />
            </div>
          </div>
          <div className="mobile-search-box">
            <Search size={17} />
            <input
              value={mobileSearchTerm}
              onChange={(event) => setMobileSearchTerm(event.target.value)}
              placeholder="Tìm công nhân"
            />
          </div>
          <div className="mobile-filter-scroll">
            {[
              ['all', 'Tất cả'],
              ['empty', 'Chưa chấm'],
              ['done', 'Đã chấm'],
              ['Absent', 'Nghỉ'],
              ['Leave', 'Phép']
            ].map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`mobile-filter-chip ${mobileStatusFilter === value ? 'active' : ''}`}
                onClick={() => setMobileStatusFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="attendance-legend">
          <span><i className="legend-box legend-full" /> Đủ công (8g)</span>
          <span><i className="legend-box legend-half" /> Nửa công (4g)</span>
          <span><i className="legend-box legend-hourly" /> Theo giờ</span>
          <span><i className="legend-box legend-holiday" /> Nghỉ lễ</span>
          <span><i className="legend-box legend-leave" /> Nghỉ phép</span>
          <span><i className="legend-box legend-empty" /> Chưa chấm</span>
        </div>
      </section>

      <section className="panel compact-panel">
        {viewMode === 'week' && (
          <div className="sub-toolbar">
            <button
              className="btn btn-outline"
              onClick={() => setWeekStartDate((current) => current.subtract(7, 'day'))}
            >
              <ChevronLeft size={16} /> Tuần trước
            </button>
            <div className="sub-toolbar-label">Tuần {weekLabel}</div>
            <button
              className="btn btn-outline"
              onClick={() => setWeekStartDate((current) => current.add(7, 'day'))}
            >
              Tuần sau <ChevronRight size={16} />
            </button>
          </div>
        )}

        {loading ? (
          <div className="empty-state">Đang tải dữ liệu chấm công...</div>
        ) : activeWorkers.length === 0 ? (
          <div className="empty-state">Chưa có công nhân. Hãy thêm công nhân trước khi chấm công.</div>
        ) : (
          <>
          <div className={`attendance-content-wrap ${mobileDisplayMode === 'table' ? 'show-table-on-mobile' : 'show-cards-on-mobile'}`}>
            <div className="mobile-attendance-list">
              {mobileWorkers.length === 0 ? (
                <div className="empty-state">Không có công nhân phù hợp bộ lọc.</div>
              ) : mobileWorkers.map((worker) => {
                const record = getDayRecord(worker.id, mobileDateIso);
                const status = record?.status;
                const workMinutes = getRecordWorkMinutes(record);
                const earnedWage = calculateRecordWage(record, worker.dailyRate);
                const statusLabel =
                  status === 'Full' ? 'Đủ công' :
                  status === 'Half' ? '1/2 công' :
                  status === 'Hourly' ? formatDurationVi(workMinutes) :
                  status === 'Absent' ? 'Nghỉ' :
                  status === 'Leave' ? 'Phép' :
                  status === 'Holiday' ? 'Nghỉ lễ' :
                  status === 'Travel' ? 'Di chuyển' :
                  'Chưa chấm';
                const showMobileWorkTime = WORK_DETAIL_STATUSES.has(status) && workMinutes > 0;
                return (
                  <article key={worker.id} className={`mobile-attendance-card ${record ? 'is-done' : ''}`}>
                    <div className="mobile-attendance-card-head">
                      <div className="worker-avatar">{(worker.name || '?').trim().charAt(0).toUpperCase()}</div>
                      <div>
                        <h3>{worker.name}</h3>
                        <p>{worker.dailyRate ? `${Number(worker.dailyRate).toLocaleString('vi-VN')}đ/ngày` : 'Chưa có lương mặc định'}</p>
                      </div>
                      <span className={`mobile-status-pill status-${status ? status.toLowerCase() : 'empty'}`}>{statusLabel}</span>
                    </div>

                    {(showMobileWorkTime || record?.location || record?.position || record?.note || (record?.photos?.length > 0)) && (
                      <div className="mobile-attendance-details">
                        {showMobileWorkTime && (
                          <span className="tabular-nums">
                            <Clock size={13} />
                            {formatDurationVi(workMinutes)}
                            {record?.checkIn && record?.checkOut ? ` (${record.checkIn}–${record.checkOut})` : ''}
                            {earnedWage > 0 ? ` · ${earnedWage.toLocaleString('vi-VN')}đ` : ''}
                          </span>
                        )}
                        {record?.location && <span><MapPin size={13} /> {record.location}</span>}
                        {record?.position && <span><Briefcase size={13} /> {record.position}</span>}
                        {record?.note && <span>{record.note}</span>}
                        {Array.isArray(record?.photos) && record.photos.length > 0 && (
                          <span className="cell-zalo-inline">
                            {record?.source === 'zalo_auto' && <span className="cell-zalo-chip">Zalo</span>}
                            <span className="cell-photo-chip"><Camera size={11} /> {record.photos.length} ảnh</span>
                          </span>
                        )}
                      </div>
                    )}

                    <div className="mobile-quick-status-stack">
                      <div className="mobile-quick-work-row">
                        {QUICK_WORK_STATUSES.map((s) => {
                          const key = `${worker.id}-${mobileDateIso}-${s.value}`;
                          return (
                            <button
                              key={s.value}
                              type="button"
                              className={`quick-status-btn status-${s.value.toLowerCase()} ${record?.status === s.value ? 'active' : ''}`}
                              onClick={() => handleQuickStatus(worker, s.value)}
                              disabled={Boolean(quickSavingKey)}
                            >
                              {quickSavingKey === key ? '...' : s.label}
                            </button>
                          );
                        })}
                      </div>
                      <div className="mobile-quick-leave-row">
                        {QUICK_OTHER_STATUSES.map((s) => {
                          const key = `${worker.id}-${mobileDateIso}-${s.value}`;
                          return (
                            <button
                              key={s.value}
                              type="button"
                              className={`quick-status-btn status-${s.value.toLowerCase()} ${record?.status === s.value ? 'active' : ''}`}
                              onClick={() => handleQuickStatus(worker, s.value)}
                              disabled={Boolean(quickSavingKey)}
                            >
                              {quickSavingKey === key ? '...' : s.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <button
                      className="btn btn-outline mobile-detail-btn"
                      type="button"
                      onClick={() => handleCellClick(worker, currentDate.format('DD/MM'), mobileDateIso)}
                    >
                      Nhập chi tiết
                    </button>
                  </article>
                );
              })}
            </div>

          <div className="attendance-table-wrap desktop-attendance-table">
            <table className="attendance-table">
              <thead>
                <tr>
                  <th className="sticky-col sticky-head worker-col-head">Công nhân</th>
                  {visibleDateHeaders.map((item) => {
                    const isToday = item.iso === todayIso;
                    return (
                      <th
                        key={item.key}
                        className={`date-head-cell ${item.isOutsideMonth ? 'is-muted' : ''} ${isToday ? 'col-today-head' : ''}`}
                      >
                        <span className="date-head-weekday">{item.weekday}</span>
                        <span className="date-head-date">{item.dateLabel}</span>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {activeWorkers.map((worker) => (
                  <tr key={worker.id}>
                    <td className="sticky-col worker-name-cell">
                      <div className="worker-name-inner">
                        <span className="worker-badge"><User size={14} /></span>
                        <div className="worker-cell-copy">
                          <strong>{worker.name}</strong>
                          <small>{worker.dailyRate ? `${Number(worker.dailyRate).toLocaleString('vi-VN')}đ/ngày` : 'Chưa có lương mặc định'}</small>
                        </div>
                      </div>
                    </td>
                    {visibleDateHeaders.map((item) => {
                      const record = getDayRecord(worker.id, item.iso);
                      const status = record?.status;
                      const showWorkDetails = WORK_DETAIL_STATUSES.has(status);
                      const workMinutes = getRecordWorkMinutes(record);
                      const earnedWage = calculateRecordWage(record, worker.dailyRate);
                      const isToday = item.iso === todayIso;
                      const recordPhotos = Array.isArray(record?.photos) ? record.photos : [];
                      const isZaloAuto = record?.source === 'zalo_auto';
                      const tone =
                        status === 'Hourly' ? 'hourly' :
                        status === 'Leave' ? 'leave' :
                        status === 'Absent' ? 'absent' :
                        status === 'Travel' ? 'travel' : '';

                      const label =
                        status === 'Full' ? 'Đủ công' :
                        status === 'Half' ? 'Nửa công' :
                        status === 'Hourly' ? formatDurationVi(workMinutes) :
                        status === 'Holiday' ? 'Nghỉ lễ' :
                        status === 'Leave' ? 'Nghỉ phép' :
                        status === 'Absent' ? 'Nghỉ' :
                        status === 'Travel' ? 'Di chuyển' : '';

                      return (
                        <td
                          key={item.key}
                          className={`${item.isOutsideMonth ? 'date-cell-muted' : ''} ${isToday ? 'col-today-cell' : ''}`}
                        >
                          <button
                            type="button"
                            className={`attendance-cell ${tone}`}
                            onClick={() => handleCellClick(worker, item.dateLabel, item.iso)}
                            title={`Chấm công ngày ${item.dateLabel}`}
                          >
                            {status ? (
                              <div className="cell-info-stack">
                                <div className="cell-status-badge">{label}</div>
                                {status === 'Hourly' && record.checkIn && record.checkOut && (
                                  <div className="cell-detail-line tabular-nums">
                                    <Clock size={10} /> {record.checkIn}–{record.checkOut}
                                  </div>
                                )}
                                {showWorkDetails && record.location && (
                                  <div className="cell-detail-line"><MapPin size={10} /> {record.location}</div>
                                )}
                                {showWorkDetails && record.position && (
                                  <div className="cell-detail-line"><Briefcase size={10} /> {record.position}</div>
                                )}
                                {showWorkDetails && earnedWage > 0 && (
                                  <div className="cell-amount tabular-nums">
                                    {earnedWage.toLocaleString('vi-VN')}đ
                                  </div>
                                )}
                                {(isZaloAuto || recordPhotos.length > 0) && (
                                  <div className="cell-zalo-chips">
                                    {isZaloAuto && <span className="cell-zalo-chip">Zalo</span>}
                                    {recordPhotos.length > 0 && (
                                      <span className="cell-photo-chip"><Camera size={10} /> {recordPhotos.length}</span>
                                    )}
                                    {recordPhotos.some((p) => p.verificationStatus === 'delayed_send') && (
                                      <span className="cell-verify-chip is-delayed">Gửi bù</span>
                                    )}
                                  </div>
                                )}
                                {record.note && (
                                  <div className="cell-note" title={record.note}>
                                    {record.note}
                                  </div>
                                )}
                              </div>
                            ) : null}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </div>
          </>
        )}
      </section>

      {isModalOpen && selectedCell && (
        <div className="modal-overlay">
          <div className={`modal-content attendance-modal ${showWorkDetailForm ? 'attendance-modal-wide' : ''}`}>
            <div className="modal-header">
              <div>
                <div className="panel-kicker">Chấm công ngày {selectedCell.day}/{year}</div>
                <h3 className="att-modal-worker-title">
                  <span>{selectedCell.worker.name}</span>
                  {Number(parseVndAmount(editRate) || selectedCell.worker.dailyRate || 0) > 0 && (
                    <span className="att-modal-worker-rate tabular-nums">
                      · {formatVndCurrency(parseVndAmount(editRate) || selectedCell.worker.dailyRate)}/8g
                    </span>
                  )}
                </h3>
              </div>
              <button type="button" className="close-btn" onClick={() => setIsModalOpen(false)} aria-label="Đóng">
                <X size={20} />
              </button>
            </div>

            <div className="modal-body">
              <div className={showWorkDetailForm ? 'att-modal-two-col' : ''}>
                <div className="att-modal-col-left">
                  <div className="form-group att-card-section">
                    <label className="form-label">Trạng thái</label>
                    <div className="attendance-status-rows">
                      <div className="attendance-group attendance-group-primary">
                        <button
                          type="button"
                          className={`attendance-btn attendance-btn-stacked ${editStatus === 'Full' ? 'active-full' : ''}`}
                          onClick={() => handleEditStatusChange('Full')}
                        >
                          <span>Đủ công</span>
                          <small>8 tiếng</small>
                        </button>
                        <button
                          type="button"
                          className={`attendance-btn attendance-btn-stacked ${editStatus === 'Half' ? 'active-half' : ''}`}
                          onClick={() => handleEditStatusChange('Half')}
                        >
                          <span>Nửa công</span>
                          <small>4 tiếng</small>
                        </button>
                        <button
                          type="button"
                          className={`attendance-btn attendance-btn-stacked ${editStatus === 'Hourly' ? 'active-hourly' : ''}`}
                          onClick={() => handleEditStatusChange('Hourly')}
                        >
                          <span>Theo giờ</span>
                          <small>In/Out · Tổng</small>
                        </button>
                      </div>
                      <div className="attendance-group attendance-group-secondary">
                        <button type="button" className={`attendance-btn ${editStatus === 'Absent' ? 'active-absent' : ''}`} onClick={() => handleEditStatusChange('Absent')}>
                          Nghỉ
                        </button>
                        <button type="button" className={`attendance-btn ${editStatus === 'Holiday' ? 'active-holiday' : ''}`} onClick={() => handleEditStatusChange('Holiday')}>
                          Nghỉ lễ
                        </button>
                        <button type="button" className={`attendance-btn ${editStatus === 'Leave' ? 'active-leave' : ''}`} onClick={() => handleEditStatusChange('Leave')}>
                          Phép
                        </button>
                        <button type="button" className={`attendance-btn ${editStatus === 'Travel' ? 'active-travel' : ''}`} onClick={() => handleEditStatusChange('Travel')}>
                          Di chuyển
                        </button>
                      </div>
                    </div>
                  </div>

                  {showWorkDetailForm && (
                    <div className="att-card-section att-time-card">
                      <div className="att-time-card-head">
                        <label className="form-label" htmlFor="att-hours-input">Vào / Ra ⇄ Tổng tiếng</label>
                        <span className={`att-mode-pill ${editManualMode ? 'is-manual' : 'is-inout'}`}>
                          {editManualMode ? 'Đang nhập tay' : 'Tự tính In/Out'}
                        </span>
                      </div>

                      <div className="att-shift-presets">
                        {SHIFT_PRESETS.map((preset) => {
                          const isSelected = !editManualMode
                            && normalizeClockString(editInTime) === preset.checkIn
                            && normalizeClockString(editOutTime) === preset.checkOut
                            && (preset.breakMinutes > 0) === editHasLunch;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              className={`att-shift-btn ${isSelected ? 'is-active' : ''}`}
                              onClick={() => handleShiftPresetSelect(preset)}
                            >
                              <span className="att-shift-label">{preset.label}</span>
                              <span className="att-shift-range tabular-nums">{preset.range}</span>
                            </button>
                          );
                        })}
                      </div>

                      <div className="att-clock-grid">
                        <div className="att-clock-wrap" data-clock-wrap>
                          <label className="att-sub-label" htmlFor="att-in-input">Giờ vào (In)</label>
                          <div className={`att-clock-field ${openClockField === 'in' ? 'is-open' : ''}`}>
                            <Clock size={15} className="att-clock-icon" aria-hidden="true" />
                            <input
                              id="att-in-input"
                              type="text"
                              inputMode="numeric"
                              maxLength={5}
                              className="att-clock-input tabular-nums"
                              value={editInTime}
                              onChange={(e) => handleClockInputChange('in', e.target.value)}
                              onBlur={() => handleClockInputBlur('in')}
                              placeholder="07:30"
                            />
                            <button
                              type="button"
                              className="att-clock-trigger"
                              aria-label="Chọn nhanh giờ vào"
                              aria-expanded={openClockField === 'in'}
                              onClick={() => setOpenClockField((cur) => (cur === 'in' ? null : 'in'))}
                            >
                              <ChevronDown size={15} />
                            </button>
                          </div>
                          {openClockField === 'in' && (
                            <div className="att-clock-popover" role="listbox" aria-label="Chọn giờ vào">
                              {TIME_PRESETS.map((t) => (
                                <button
                                  key={t}
                                  type="button"
                                  className={`att-clock-option tabular-nums ${normalizeClockString(editInTime) === t ? 'is-selected' : ''}`}
                                  onClick={() => handlePickClockTime('in', t)}
                                >
                                  {t}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="att-clock-wrap" data-clock-wrap>
                          <label className="att-sub-label" htmlFor="att-out-input">Giờ ra (Out)</label>
                          <div className={`att-clock-field ${openClockField === 'out' ? 'is-open' : ''}`}>
                            <Clock size={15} className="att-clock-icon" aria-hidden="true" />
                            <input
                              id="att-out-input"
                              type="text"
                              inputMode="numeric"
                              maxLength={5}
                              className="att-clock-input tabular-nums"
                              value={editOutTime}
                              onChange={(e) => handleClockInputChange('out', e.target.value)}
                              onBlur={() => handleClockInputBlur('out')}
                              placeholder="17:00"
                            />
                            <button
                              type="button"
                              className="att-clock-trigger"
                              aria-label="Chọn nhanh giờ ra"
                              aria-expanded={openClockField === 'out'}
                              onClick={() => setOpenClockField((cur) => (cur === 'out' ? null : 'out'))}
                            >
                              <ChevronDown size={15} />
                            </button>
                          </div>
                          {openClockField === 'out' && (
                            <div className="att-clock-popover" role="listbox" aria-label="Chọn giờ ra">
                              {TIME_PRESETS.map((t) => (
                                <button
                                  key={t}
                                  type="button"
                                  className={`att-clock-option tabular-nums ${normalizeClockString(editOutTime) === t ? 'is-selected' : ''}`}
                                  onClick={() => handlePickClockTime('out', t)}
                                >
                                  {t}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={editHasLunch}
                        className={`att-lunch-switch ${editHasLunch ? 'is-on' : ''}`}
                        onClick={handleToggleLunchBreak}
                      >
                        <span className="att-lunch-left">
                          <span className="att-lunch-icon" aria-hidden="true">
                            <Utensils size={14} />
                          </span>
                          <span className="att-lunch-text">
                            <strong>Trừ nghỉ trưa 1g 30p</strong>
                            <small>{editHasLunch ? 'Tự trừ 90 phút nghỉ trưa khi tính công' : 'Không trừ trưa (ca sáng / chiều riêng)'}</small>
                          </span>
                        </span>
                        <span className="att-switch-track" aria-hidden="true">
                          <span className="att-switch-thumb" />
                        </span>
                      </button>

                      <div className="att-manual-divider">
                        <div className="att-manual-head">
                          <span className="att-manual-title">Tổng giờ thực tế quy ra</span>
                          {editManualMode ? (
                            <button type="button" className="att-resync-btn" onClick={handleResyncFromInOut}>
                              <RotateCcw size={12} /> Tính lại theo In/Out
                            </button>
                          ) : (
                            <span className="att-manual-hint">Sửa ô dưới nếu muốn gõ tay</span>
                          )}
                        </div>
                        <div className="att-time-grid">
                          <div className={`att-time-field ${timeError ? 'is-invalid' : ''}`}>
                            <input
                              ref={hoursInputRef}
                              id="att-hours-input"
                              type="text"
                              inputMode="numeric"
                              maxLength={3}
                              className="att-time-input tabular-nums"
                              value={editHours}
                              onChange={(e) => handleHoursChange(e.target.value)}
                              onBlur={() => {
                                if (editHours === '') setEditHours('0');
                              }}
                              placeholder="0"
                              aria-label="Số giờ làm"
                            />
                            <span className="att-time-unit">giờ</span>
                          </div>
                          <div className={`att-time-field ${timeError ? 'is-invalid' : ''}`}>
                            <input
                              id="att-minutes-input"
                              type="text"
                              inputMode="numeric"
                              maxLength={3}
                              className="att-time-input tabular-nums"
                              value={editMinutes}
                              onChange={(e) => handleMinutesChange(e.target.value)}
                              onBlur={() => {
                                if (editMinutes === '') setEditMinutes('0');
                              }}
                              placeholder="0"
                              aria-label="Số phút làm"
                            />
                            <span className="att-time-unit">phút</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {showWorkDetailForm && (
                  <div className="att-modal-col-right">
                    <div className="att-summary-card tabular-nums">
                      {!editManualMode && (
                        <div className="att-formula-row">
                          {inOutCalculation.valid ? (
                            <span>
                              Ca: <strong>{formatDurationVi(inOutCalculation.grossMinutes)}</strong>
                              {inOutCalculation.breakDeducted > 0
                                ? <> − Nghỉ trưa: <strong>{formatDurationVi(inOutCalculation.breakDeducted)}</strong></>
                                : ' (không trừ trưa)'}
                              {' = '}
                              <strong className="att-formula-net">{formatDurationVi(inOutCalculation.netMinutes)}</strong>
                            </span>
                          ) : (
                            <span className="att-formula-error">{inOutCalculation.error}</span>
                          )}
                        </div>
                      )}
                      <div className="att-summary-metrics">
                        <div className="att-summary-metric">
                          <span>Quy đổi</span>
                          <strong>
                            {formatDaysValueVi(computedModalMinutes / STANDARD_WORK_MINUTES)} công
                            {computedModalMinutes > 0 ? ` (${formatDurationVi(computedModalMinutes)})` : ''}
                          </strong>
                        </div>
                        <div className="att-summary-metric att-summary-wage">
                          <span>Tạm tính</span>
                          <strong>
                            {formatVndCurrency(
                              calculateWageFromMinutes(
                                parseVndAmount(editRate) || Number(selectedCell?.worker?.dailyRate || 0),
                                computedModalMinutes
                              )
                            )}
                          </strong>
                        </div>
                      </div>
                      {timeError && (
                        <p className="att-time-error" role="alert">
                          {timeError}
                        </p>
                      )}
                    </div>

                    <div className="att-card-section attendance-form-stack">
                      {presets.length > 0 && (
                        <div className="form-group att-preset-wrap" data-preset-wrap>
                          <label className="form-label">Mẫu công việc</label>
                          <button
                            type="button"
                            className="att-custom-select-btn"
                            aria-expanded={openPresetMenu}
                            onClick={() => setOpenPresetMenu((v) => !v)}
                          >
                            <span>
                              {selectedPresetId
                                ? getPresetLabel(presets.find((item) => item.id === selectedPresetId) || {})
                                : '-- Chọn mẫu đã lưu --'}
                            </span>
                            <ChevronDown size={16} />
                          </button>
                          {openPresetMenu && (
                            <div className="att-custom-select-popover" role="listbox">
                              <button
                                type="button"
                                className={`att-custom-select-opt ${selectedPresetId === '' ? 'is-selected' : ''}`}
                                onClick={() => {
                                  setSelectedPresetId('');
                                  setOpenPresetMenu(false);
                                }}
                              >
                                -- Không dùng mẫu --
                              </button>
                              {presets.map((preset) => (
                                <button
                                  key={preset.id}
                                  type="button"
                                  className={`att-custom-select-opt ${selectedPresetId === preset.id ? 'is-selected' : ''}`}
                                  onClick={() => {
                                    setSelectedPresetId(preset.id);
                                    setEditPosition(preset.position);
                                    setEditLocation(preset.location);
                                    setEditRate(preset.rate);
                                    setOpenPresetMenu(false);
                                  }}
                                >
                                  <span>{getPresetLabel(preset)}</span>
                                  {preset.rate ? <small className="tabular-nums">{Number(preset.rate).toLocaleString('vi-VN')}đ</small> : null}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      <div className="attendance-form-two-col">
                        <div className="form-group">
                          <label className="form-label">Vị trí công việc</label>
                          <div className="input-with-icon">
                            <Briefcase size={16} />
                            <input className="form-input embedded-input" value={editPosition} onChange={(e) => setEditPosition(e.target.value)} placeholder="Thợ hàn" />
                          </div>
                        </div>

                        <div className="form-group">
                          <label className="form-label">Địa điểm</label>
                          <div className="input-with-icon">
                            <MapPin size={16} />
                            <input className="form-input embedded-input" value={editLocation} onChange={(e) => setEditLocation(e.target.value)} placeholder="Đắk Lắk" />
                          </div>
                        </div>
                      </div>

                      <div className="form-group">
                        <label className="form-label">Mức lương / ngày (8g)</label>
                        <CurrencyInput
                          value={editRate}
                          onValueChange={setEditRate}
                          icon={Wallet}
                          wrapperClassName="input-with-icon"
                          inputClassName="form-input embedded-input"
                          placeholder="650.000"
                        />
                      </div>

                      <div className="form-group">
                        <label className="form-label">Ghi chú</label>
                        <textarea
                          className="form-input"
                          value={editNote}
                          onChange={(e) => setEditNote(e.target.value)}
                          placeholder="Ví dụ: Tăng ca hoặc về sớm..."
                          rows={2}
                        />
                      </div>
                    </div>

                    {(() => {
                      const rec = getDayRecord(selectedCell.worker.id, selectedCell.dateStr);
                      const recPhotos = Array.isArray(rec?.photos) ? rec.photos : [];
                      if (!rec && recPhotos.length === 0) return null;
                      if (recPhotos.length === 0 && rec?.source !== 'zalo_auto') return null;
                      return (
                        <div className="att-card-section att-evidence-card">
                          <div className="att-evidence-head">
                            <strong><Camera size={15} /> Ảnh báo cáo Zalo ({recPhotos.length})</strong>
                            <span className={`att-source-pill ${rec?.source === 'zalo_auto' ? 'is-auto' : 'is-manual'}`}>
                              {rec?.source === 'zalo_auto' ? 'Tự động chấm' : 'Đã chỉnh tay'}
                            </span>
                          </div>
                          {recPhotos.length > 0 && (
                            <>
                              <div className="att-evidence-grid">
                                {recPhotos.map((photo, idx) => (
                                  <button
                                    key={photo.id || idx}
                                    type="button"
                                    className="att-evidence-thumb"
                                    onClick={() => setLightboxPhoto({ ...photo, workerName: selectedCell.worker.name, dateStr: selectedCell.dateStr })}
                                  >
                                    <img src={resolveServerAssetUrl(photo.url)} alt={`Ảnh ${idx + 1}`} />
                                    <span className="att-evidence-tag tabular-nums">
                                      {photo.session === 'morning' ? 'Sáng' : 'Chiều'} {photo.timeLabel || ''}
                                    </span>
                                  </button>
                                ))}
                              </div>
                              <div className="att-evidence-log">
                                {recPhotos.map((photo, idx) => {
                                  const st = photo.verificationStatus || '';
                                  const pillClass =
                                    st === 'matched' ? 'is-matched' :
                                    st === 'delayed_send' ? 'is-delayed' :
                                    st === 'date_mismatch' || st === 'time_ahead' ? 'is-mismatch' :
                                    'is-missing';
                                  const pillText =
                                    st === 'matched' ? 'Khớp giờ' :
                                    st === 'delayed_send' ? 'Gửi bù' :
                                    st === 'date_mismatch' || st === 'time_ahead' ? 'Lệch giờ' :
                                    st === 'no_watermark' ? 'Không watermark' : 'Ảnh Zalo';
                                  return (
                                    <div key={`meta-${photo.id || idx}`} className="att-evidence-meta-row">
                                      <span className={`att-verify-pill ${pillClass}`}>{pillText}</span>
                                      <span className="att-evidence-meta-copy tabular-nums">
                                        {photo.watermarkTimeLabel ? `Ảnh: ${photo.watermarkTimeLabel}` : 'Không đọc thấy giờ ảnh'}
                                        {photo.sendTimeLabel ? ` · Gửi Zalo: ${photo.sendTimeLabel}` : ''}
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            </>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>

              {showSupplementaryForm && (
                <div className="attendance-form-stack">
                  <div className="form-group">
                    <label className="form-label">Ghi chú</label>
                    <textarea
                      className="form-input"
                      value={editNote}
                      onChange={(e) => setEditNote(e.target.value)}
                      placeholder="Lý do nghỉ, tên ngày lễ..."
                      rows={2}
                    />
                  </div>
                  {(() => {
                    const rec = getDayRecord(selectedCell.worker.id, selectedCell.dateStr);
                    const recPhotos = Array.isArray(rec?.photos) ? rec.photos : [];
                    if (recPhotos.length === 0) return null;
                    return (
                      <div className="att-card-section att-evidence-card">
                        <div className="att-evidence-head">
                          <strong><Camera size={15} /> Ảnh báo cáo Zalo ({recPhotos.length})</strong>
                          <span className="att-source-pill is-manual">Đã chỉnh tay</span>
                        </div>
                        <div className="att-evidence-grid">
                          {recPhotos.map((photo, idx) => (
                            <button
                              key={photo.id || idx}
                              type="button"
                              className="att-evidence-thumb"
                              onClick={() => setLightboxPhoto({ ...photo, workerName: selectedCell.worker.name, dateStr: selectedCell.dateStr })}
                            >
                              <img src={resolveServerAssetUrl(photo.url)} alt={`Ảnh ${idx + 1}`} />
                              <span className="att-evidence-tag tabular-nums">
                                {photo.session === 'morning' ? 'Sáng' : 'Chiều'} {photo.timeLabel || ''}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>

            <div className="modal-footer">
              <button type="button" className="btn btn-outline" onClick={() => setIsModalOpen(false)}>Hủy</button>
              <button type="button" className="btn btn-primary" onClick={handleSaveCell} disabled={saving}>
                {saving
                  ? 'Đang lưu...'
                  : showWorkDetailForm
                    ? `Lưu (${formatDaysValueVi(computedModalMinutes / STANDARD_WORK_MINUTES)} công)`
                    : 'Lưu lại'}
              </button>
            </div>
          </div>
        </div>
      )}
      {lightboxPhoto && (
        <div className="zalo-lightbox-overlay" onClick={() => setLightboxPhoto(null)} role="dialog" aria-modal="true">
          <div className="zalo-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="zalo-lightbox-close"
              onClick={() => setLightboxPhoto(null)}
              aria-label="Đóng ảnh"
            >
              <X size={20} />
            </button>
            <img
              src={resolveServerAssetUrl(lightboxPhoto.url)}
              alt={`Ảnh chấm công ${lightboxPhoto.workerName || ''}`}
              className="zalo-lightbox-img"
            />
            <div className="zalo-lightbox-meta">
              <strong>{lightboxPhoto.workerName}</strong> · {lightboxPhoto.dateStr}{' '}
              {lightboxPhoto.session === 'morning' ? 'Sáng' : 'Chiều'} {lightboxPhoto.timeLabel || ''}
              {lightboxPhoto.senderName ? ` (Nick Zalo: ${lightboxPhoto.senderName})` : ''}
              {lightboxPhoto.verificationNote ? ` — ${lightboxPhoto.verificationNote}` : ''}
              {lightboxPhoto.caption ? ` (${lightboxPhoto.caption})` : ''}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Attendance;
