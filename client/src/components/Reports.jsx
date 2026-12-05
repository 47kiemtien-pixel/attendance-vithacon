import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dayjs from 'dayjs';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  FileText,
  ImageDown,
  Landmark,
  Minus,
  RotateCw,
  Search,
  X
} from 'lucide-react';
import { downloadWorkersReportDocx, getAttendance, getWorkers } from '../api';
import {
  calculateRecordWage,
  formatDaysFromMinutesVi,
  getRecordWorkMinutes
} from '../utils/attendance';
import { formatVndCurrency } from '../utils/currency';
import { downloadMultipleWorkersPayrollImages } from '../utils/payrollImage';
import DatePickerField from './DatePickerField';
import { useToast } from './Toast';

const AVATAR_TONES = [
  { bg: '#ecfdf5', text: '#047857', ring: '#a4f4cf' },
  { bg: '#f0f9ff', text: '#0069a8', ring: '#b8e6fe' },
  { bg: '#eef2ff', text: '#432dd7', ring: '#c6d2ff' },
  { bg: '#fdf2f8', text: '#c6005c', ring: '#fccee8' },
  { bg: '#fffbeb', text: '#9a3412', ring: '#fee685' },
  { bg: '#f5f3ff', text: '#7008e7', ring: '#ddd6ff' }
];

const PERIOD_PRESETS = [
  { id: 'week', label: 'Tuần này' },
  { id: 'last_week', label: 'Tuần trước' },
  { id: 'month', label: 'Tháng này' },
  { id: 'custom', label: 'Tùy chỉnh' }
];

function getAvatarTone(seed) {
  let hash = 0;
  const str = String(seed ?? '');
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) | 0;
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length];
}

function getInitial(name) {
  return (name || '?').trim().charAt(0).toLocaleUpperCase('vi');
}

function formatDays(value) {
  const rounded = Math.round(Number(value || 0) * 10) / 10;
  return `${String(rounded).replace('.', ',')} công`;
}

function getMondayOfWeek(refDate = dayjs()) {
  const dayOfWeek = refDate.day(); // 0 = Sun, 1 = Mon, ...
  const diffToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  return refDate.subtract(diffToMonday, 'day').startOf('day');
}

function getPeriodDateRange(periodType) {
  const monday = getMondayOfWeek(dayjs());
  if (periodType === 'week') {
    return {
      start: monday.format('YYYY-MM-DD'),
      end: monday.add(6, 'day').format('YYYY-MM-DD')
    };
  }
  if (periodType === 'last_week') {
    const prevMonday = monday.subtract(7, 'day');
    return {
      start: prevMonday.format('YYYY-MM-DD'),
      end: prevMonday.add(6, 'day').format('YYYY-MM-DD')
    };
  }
  if (periodType === 'month') {
    return {
      start: dayjs().startOf('month').format('YYYY-MM-DD'),
      end: dayjs().endOf('month').format('YYYY-MM-DD')
    };
  }
  return null;
}

const RepCheckbox = ({ id, checked, indeterminate = false, onChange, ariaLabel }) => {
  const inputRef = useRef(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = Boolean(indeterminate && !checked);
    }
  }, [indeterminate, checked]);

  return (
    <span className="rep-checkbox-wrap">
      <input
        ref={inputRef}
        id={id}
        type="checkbox"
        checked={checked}
        onChange={onChange}
        aria-label={ariaLabel}
        className="rep-checkbox-input"
      />
      <Check size={13} strokeWidth={3} aria-hidden="true" className="rep-checkbox-icon is-check" />
      <Minus size={13} strokeWidth={3} aria-hidden="true" className="rep-checkbox-icon is-minus" />
    </span>
  );
};

const WorkerAvatar = ({ worker, size = 'md' }) => {
  const tone = getAvatarTone(worker.id ?? worker.name);
  return (
    <span
      aria-hidden="true"
      className={`rep-avatar rep-avatar-${size}`}
      style={{
        backgroundColor: tone.bg,
        color: tone.text,
        boxShadow: `0 0 0 1px ${tone.ring}`
      }}
    >
      {getInitial(worker.name)}
    </span>
  );
};

const Reports = () => {
  const toast = useToast();
  const initialRange = useMemo(() => getPeriodDateRange('week'), []);

  const [workers, setWorkers] = useState([]);
  const [attendance, setAttendance] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [selectedWorkerIds, setSelectedWorkerIds] = useState([]);
  const [startDate, setStartDate] = useState(initialRange.start);
  const [endDate, setEndDate] = useState(initialRange.end);
  const [exportType, setExportType] = useState('week'); // 'week' | 'last_week' | 'month' | 'custom'
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'working' | 'hasBank' | 'noBank' | 'resigned'

  const [generatingImages, setGeneratingImages] = useState(false);
  const [imageProgress, setImageProgress] = useState('');

  const searchInputRef = useRef(null);
  const filterScrollerRef = useRef(null);
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false });

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const [workersList, attendanceList] = await Promise.all([getWorkers(), getAttendance()]);
      setWorkers(Array.isArray(workersList) ? workersList : []);
      setAttendance(Array.isArray(attendanceList) ? attendanceList : []);
    } catch (error) {
      console.error('Error loading report data:', error);
      setLoadError('Không kết nối được tới máy chủ chấm công');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Compute minutes, workdays and estimated wage per worker within [startDate, endDate]
  const periodStatsByWorker = useMemo(() => {
    const map = new Map();
    if (!startDate || !endDate || startDate > endDate) return map;

    const workerMap = new Map(workers.map((w) => [String(w.id), w]));

    for (const dayRec of attendance) {
      if (!dayRec?.date || dayRec.date < startDate || dayRec.date > endDate) continue;
      if (!Array.isArray(dayRec.records)) continue;

      for (const rec of dayRec.records) {
        const wId = String(rec.workerId);
        const worker = workerMap.get(wId);
        if (!worker) continue;

        const addMinutes = getRecordWorkMinutes(rec);
        if (addMinutes <= 0) continue;

        const addWage = calculateRecordWage(rec, worker.dailyRate);
        const prev = map.get(wId) || { totalMinutes: 0, estimatedWage: 0 };
        prev.totalMinutes += addMinutes;
        prev.estimatedWage += addWage;
        map.set(wId, prev);
      }
    }

    return map;
  }, [workers, attendance, startDate, endDate]);

  const counts = useMemo(() => {
    const total = workers.length;
    let working = 0;
    let hasBank = 0;
    let noBank = 0;
    let resigned = 0;

    for (const w of workers) {
      if (w.status === 'resigned') resigned += 1;
      else working += 1;

      if (w.bankAccount && String(w.bankAccount).trim()) hasBank += 1;
      else noBank += 1;
    }

    return { all: total, working, hasBank, noBank, resigned };
  }, [workers]);

  const filteredWorkers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return workers.filter((w) => {
      const hasBank = Boolean(w.bankAccount && String(w.bankAccount).trim());
      if (statusFilter === 'working' && w.status === 'resigned') return false;
      if (statusFilter === 'hasBank' && !hasBank) return false;
      if (statusFilter === 'noBank' && hasBank) return false;
      if (statusFilter === 'resigned' && w.status !== 'resigned') return false;

      if (!q) return true;
      const haystack = `${w.name || ''} ${w.bankShortName || ''} ${w.bankName || ''} ${w.bankAccount || ''}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [workers, statusFilter, searchQuery]);

  const selectedSet = useMemo(() => new Set(selectedWorkerIds.map(String)), [selectedWorkerIds]);

  const selectedSummary = useMemo(() => {
    const selected = workers.filter((w) => selectedSet.has(String(w.id)));
    let totalMinutes = 0;
    let totalWage = 0;
    let missingBankCount = 0;

    for (const w of selected) {
      const st = periodStatsByWorker.get(String(w.id));
      if (st) {
        totalMinutes += st.totalMinutes;
        totalWage += st.estimatedWage;
      }
      if (!w.bankAccount || !String(w.bankAccount).trim()) {
        missingBankCount += 1;
      }
    }

    return {
      selected,
      count: selected.length,
      totalMinutes,
      totalWage,
      missingBankCount
    };
  }, [workers, selectedSet, periodStatsByWorker]);

  const allFilteredSelected =
    filteredWorkers.length > 0 && filteredWorkers.every((w) => selectedSet.has(String(w.id)));
  const someFilteredSelected =
    filteredWorkers.some((w) => selectedSet.has(String(w.id))) && !allFilteredSelected;

  // R10 horizontal scroll edge detection for filter bar
  const syncFilterScroll = useCallback(() => {
    const el = filterScrollerRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setScrollEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    syncFilterScroll();
    window.addEventListener('resize', syncFilterScroll);
    return () => window.removeEventListener('resize', syncFilterScroll);
  }, [syncFilterScroll, counts, statusFilter]);

  const toggleWorkerSelection = (workerId) => {
    const normalizedId = String(workerId);
    setSelectedWorkerIds((current) =>
      current.includes(normalizedId)
        ? current.filter((id) => id !== normalizedId)
        : [...current, normalizedId]
    );
  };

  const toggleFilteredWorkers = () => {
    const filteredIds = filteredWorkers.map((w) => String(w.id));
    setSelectedWorkerIds((current) => {
      const next = new Set(current.map(String));
      if (allFilteredSelected) {
        for (const id of filteredIds) next.delete(id);
      } else {
        for (const id of filteredIds) next.add(id);
      }
      return Array.from(next);
    });
  };

  const handleExportTypeChange = (type) => {
    setExportType(type);
    const range = getPeriodDateRange(type);
    if (range) {
      setStartDate(range.start);
      setEndDate(range.end);
    }
  };

  const handleStartDatePick = (iso) => {
    setExportType('custom');
    setStartDate(iso);
    if (endDate && iso > endDate) {
      setEndDate(iso);
    }
  };

  const handleEndDatePick = (iso) => {
    setExportType('custom');
    setEndDate(iso);
    if (startDate && iso < startDate) {
      setStartDate(iso);
    }
  };

  const handleWorkerExportImage = async () => {
    const workerIds = selectedWorkerIds.filter(Boolean);
    if (!workerIds.length) {
      toast.error('Vui lòng chọn ít nhất một công nhân.');
      return;
    }

    const selectedWorkers = workers.filter((w) => workerIds.includes(String(w.id)));
    if (!selectedWorkers.length) return;

    try {
      setGeneratingImages(true);
      await downloadMultipleWorkersPayrollImages(
        selectedWorkers,
        { start: startDate, end: endDate },
        attendance,
        (current, total) => {
          setImageProgress(`Đang tạo ảnh (${current}/${total})...`);
        }
      );
      toast.success(`Đã tạo và tải ${selectedWorkers.length} ảnh bảng lương thành công!`);
    } catch (error) {
      console.error('Error exporting worker payroll images:', error);
      toast.error('Có lỗi khi tạo ảnh bảng lương: ' + (error?.message || error));
    } finally {
      setGeneratingImages(false);
      setImageProgress('');
    }
  };

  const handleWorkerExportDocx = () => {
    const workerIds = selectedWorkerIds.filter(Boolean);
    if (!workerIds.length) {
      toast.error('Vui lòng chọn ít nhất một công nhân.');
      return;
    }

    let label = '';
    if (exportType === 'week' || exportType === 'last_week') {
      label = `Tuần ${dayjs(startDate).format('DD/MM')} - ${dayjs(endDate).format('DD/MM/YYYY')}`;
    } else if (exportType === 'month') {
      label = `Tháng ${dayjs(startDate).format('MM/YYYY')}`;
    }

    downloadWorkersReportDocx(workerIds, startDate, endDate, label)
      .then(() => toast.success('Đã tải bảng lương Word thành công!'))
      .catch((error) => {
        console.error('Error exporting worker Word report:', error);
        if (error?.response?.status === 404) {
          toast.error('Server chưa cập nhật chức năng xuất Word nhiều người.');
          return;
        }
        toast.error('Không thể tải file Word. Vui lòng thử lại.');
      });
  };

  const filterTabs = [
    { id: 'all', label: 'Tất cả', count: counts.all },
    { id: 'working', label: 'Đang làm', count: counts.working },
    { id: 'hasBank', label: 'Có STK', count: counts.hasBank },
    { id: 'noBank', label: 'Thiếu STK', count: counts.noBank },
    { id: 'resigned', label: 'Đã nghỉ', count: counts.resigned }
  ];

  const scrollerMask =
    scrollEdges.left || scrollEdges.right
      ? `linear-gradient(to right, ${scrollEdges.left ? 'transparent' : '#000'}, #000 ${scrollEdges.left ? '28px' : '0px'}, #000 calc(100% - ${scrollEdges.right ? '28px' : '0px'}), ${scrollEdges.right ? 'transparent' : '#000'})`
      : undefined;

  const countSuffix = selectedSummary.count > 0 ? ` (${selectedSummary.count})` : '';
  const trimmedSearch = searchQuery.trim();
  const shortSearch = trimmedSearch.length > 24 ? `${trimmedSearch.slice(0, 24)}…` : trimmedSearch;

  return (
    <div className="rep-page">
      <header className="rep-page-header">
        <h1 className="rep-page-title">Xuất file báo cáo</h1>
        <span className="rep-page-count tabular-nums">{selectedSummary.count} đã chọn</span>
      </header>

      <div className="rep-layout">
        {/* Left panel: search, filter, selectable worker avatar cards */}
        <div className="rep-main-col">
          <section className="rep-card rep-filter-card" aria-label="Tìm và lọc công nhân">
            <div className="rep-filter-top">
              <div className="rep-search-wrap">
                <Search size={16} aria-hidden="true" className="rep-search-icon" />
                <input
                  ref={searchInputRef}
                  id="worker-search-input"
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  aria-label="Tìm công nhân"
                  placeholder="Tìm tên, STK..."
                  className="rep-search-input"
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="Xoá từ khoá"
                    className="rep-search-clear"
                    onClick={() => {
                      setSearchQuery('');
                      searchInputRef.current?.focus();
                    }}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                )}
              </div>

              <div className="rep-select-meta">
                {filteredWorkers.length > 0 ? (
                  <label htmlFor="select-all-workers" className="rep-select-all-label">
                    <RepCheckbox
                      id="select-all-workers"
                      checked={allFilteredSelected}
                      indeterminate={someFilteredSelected}
                      onChange={toggleFilteredWorkers}
                    />
                    <span>{allFilteredSelected ? 'Bỏ chọn đang lọc' : 'Chọn tất cả'}</span>
                  </label>
                ) : (
                  <span />
                )}
                <span className="rep-shown-count tabular-nums">
                  Hiển thị {filteredWorkers.length}/{workers.length}
                </span>
              </div>
            </div>

            <div className="rep-hscroll-wrap">
              <div
                ref={filterScrollerRef}
                onScroll={syncFilterScroll}
                className="rep-hscroll-scroller"
                style={{
                  maskImage: scrollerMask,
                  WebkitMaskImage: scrollerMask
                }}
              >
                <div role="tablist" aria-label="Lọc trạng thái công nhân" className="rep-filter-tabs">
                  {filterTabs.map((tab) => {
                    const active = statusFilter === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={`rep-filter-tab ${active ? 'is-active' : ''}`}
                        onClick={() => setStatusFilter(tab.id)}
                      >
                        <span>{tab.label}</span>
                        <span className="rep-filter-tab-count tabular-nums">{tab.count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {scrollEdges.left && (
                <div className="rep-hscroll-arrow-wrap is-left">
                  <button
                    type="button"
                    aria-label="Cuộn lọc sang trái"
                    className="rep-hscroll-arrow"
                    onClick={() =>
                      filterScrollerRef.current?.scrollBy({ left: -160, behavior: 'smooth' })
                    }
                  >
                    <ChevronLeft size={16} aria-hidden="true" />
                  </button>
                </div>
              )}

              {scrollEdges.right && (
                <div className="rep-hscroll-arrow-wrap is-right">
                  <button
                    type="button"
                    aria-label="Cuộn lọc sang phải"
                    className="rep-hscroll-arrow"
                    onClick={() =>
                      filterScrollerRef.current?.scrollBy({ left: 160, behavior: 'smooth' })
                    }
                  >
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          </section>

          <section className="rep-workers-zone" aria-label="Danh sách công nhân">
            {loading && (
              <div aria-busy="true" className="rep-worker-grid">
                {Array.from({ length: 6 }).map((_, idx) => (
                  <div key={idx} className="rep-skeleton-card">
                    <div className="rep-skeleton-head">
                      <div className="rep-skeleton-row-left">
                        <div className="rep-skel rep-skel-circle" />
                        <div className="rep-skel-lines">
                          <div className="rep-skel rep-skel-line-lg" />
                          <div className="rep-skel rep-skel-line-sm" />
                        </div>
                      </div>
                      <div className="rep-skel rep-skel-box" />
                    </div>
                    <div className="rep-skel rep-skel-line-mid" />
                    <div className="rep-skeleton-foot">
                      <div className="rep-skel rep-skel-line-xs" />
                      <div className="rep-skel rep-skel-line-val" />
                    </div>
                  </div>
                ))}
                <span className="sr-only" role="status">
                  Đang tải danh sách công nhân
                </span>
              </div>
            )}

            {!loading && loadError && (
              <div role="alert" className="rep-state-box is-error">
                <div>
                  <p className="rep-state-error-title">Không tải được danh sách công nhân</p>
                  <p className="rep-state-subtitle">{loadError}</p>
                </div>
                <button type="button" className="rep-btn-outline" onClick={loadData}>
                  <RotateCw size={16} aria-hidden="true" />
                  <span>Thử lại</span>
                </button>
              </div>
            )}

            {!loading && !loadError && workers.length === 0 && (
              <p className="rep-empty-note">Chưa có công nhân nào để xuất báo cáo.</p>
            )}

            {!loading && !loadError && workers.length > 0 && filteredWorkers.length === 0 && (
              <p className="rep-empty-note">
                {trimmedSearch ? (
                  <>
                    Không có công nhân nào khớp “
                    <span className="rep-empty-query" title={trimmedSearch}>
                      {shortSearch}
                    </span>
                    ”. Thử từ khoá khác.{' '}
                  </>
                ) : (
                  'Không có công nhân nào thuộc mục lọc này. '
                )}
                <button
                  type="button"
                  className="rep-inline-reset"
                  onClick={() => {
                    setSearchQuery('');
                    setStatusFilter('all');
                    searchInputRef.current?.focus();
                  }}
                >
                  {statusFilter !== 'all' ? 'Xoá lọc' : 'Xoá tìm kiếm'}
                </button>
              </p>
            )}

            {!loading && !loadError && filteredWorkers.length > 0 && (
              <div className="rep-worker-grid">
                {filteredWorkers.map((worker) => {
                  const wId = String(worker.id);
                  const isSelected = selectedSet.has(wId);
                  const stats = periodStatsByWorker.get(wId) || { totalMinutes: 0, estimatedWage: 0 };
                  const hasBank = Boolean(worker.bankAccount && String(worker.bankAccount).trim());
                  const bankLabel = worker.bankShortName || worker.bankName || 'Ngân hàng';
                  const hasResigned = worker.status === 'resigned';

                  return (
                    <label
                      key={worker.id}
                      className={`rep-worker-card ${isSelected ? 'is-selected' : ''}`}
                    >
                      <div className="rep-wc-head">
                        <div className="rep-wc-identity">
                          <WorkerAvatar worker={worker} size="md" />
                          <h3 className="rep-wc-name" title={worker.name}>
                            {worker.name}
                          </h3>
                        </div>
                        <RepCheckbox
                          checked={isSelected}
                          onChange={() => toggleWorkerSelection(wId)}
                          ariaLabel={`Chọn ${worker.name}`}
                        />
                      </div>

                      <div className="rep-wc-meta">
                        <div className="rep-wc-bank">
                          {hasBank ? (
                            <div className="rep-bank-line">
                              <Landmark size={14} aria-hidden="true" className="rep-bank-icon" />
                              <span
                                className="rep-bank-text tabular-nums"
                                title={`${bankLabel} ${worker.bankAccount}`}
                              >
                                <span className="rep-bank-short">{bankLabel}</span> · {worker.bankAccount}
                              </span>
                            </div>
                          ) : (
                            <span className="rep-pill rep-pill-warn">
                              <span className="rep-pill-dot" aria-hidden="true" />
                              Chưa có STK
                            </span>
                          )}
                        </div>

                        {hasResigned && (
                          <span className="rep-pill rep-pill-neutral">
                            <span className="rep-pill-dot" aria-hidden="true" />
                            Đã nghỉ
                          </span>
                        )}
                      </div>

                      <div className="rep-wc-foot">
                        <span className="rep-wc-days tabular-nums">
                          <span className="rep-wc-days-strong">{formatDaysFromMinutesVi(stats.totalMinutes)}</span>
                          {' · '}
                          {formatVndCurrency(worker.dailyRate)}/ng
                        </span>
                        <span className="rep-wc-wage tabular-nums">
                          {formatVndCurrency(stats.estimatedWage)}
                        </span>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Right sticky panel: period selector, live summary & 2 export actions */}
        <aside className="rep-card rep-side-panel" aria-label="Chốt kỳ và xuất báo cáo">
          <div className="rep-side-head">
            <h2 className="rep-side-title">Chốt kỳ &amp; xuất báo cáo</h2>
            <p className="rep-side-subtitle">Chọn khoảng ngày rồi tải ảnh VietQR hoặc Word</p>
          </div>

          <div className="rep-period-section">
            <span className="rep-field-label">Kỳ báo cáo</span>
            <div role="tablist" aria-label="Chọn nhanh kỳ báo cáo" className="rep-period-grid">
              {PERIOD_PRESETS.map((preset) => {
                const active = exportType === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`rep-period-btn ${active ? 'is-active' : ''}`}
                    onClick={() => handleExportTypeChange(preset.id)}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <div className="rep-dates-grid">
              <DatePickerField
                id="rep-start-date"
                label="Từ ngày"
                value={startDate}
                onChange={handleStartDatePick}
              />
              <DatePickerField
                id="rep-end-date"
                label="Đến ngày"
                value={endDate}
                onChange={handleEndDatePick}
              />
            </div>
          </div>

          <div className="rep-summary-block">
            <div className="rep-summary-row">
              <span className="rep-summary-label">NLĐ đã chọn</span>
              <span className="rep-summary-val-strong tabular-nums">
                {selectedSummary.count} người
              </span>
            </div>
            <div className="rep-summary-row">
              <span className="rep-summary-label">Tổng ngày công</span>
              <span className="rep-summary-val tabular-nums">
                {formatDaysFromMinutesVi(selectedSummary.totalMinutes)}
              </span>
            </div>
            <div className="rep-summary-row">
              <span className="rep-summary-label">Tổng tạm tính</span>
              <span className="rep-summary-money tabular-nums">
                {formatVndCurrency(selectedSummary.totalWage)}
              </span>
            </div>

            {selectedSummary.count > 0 ? (
              <div className="rep-selected-avatars">
                <div className="rep-avatar-strip">
                  {selectedSummary.selected.slice(0, 4).map((w) => (
                    <WorkerAvatar key={w.id} worker={w} size="sm" />
                  ))}
                  {selectedSummary.count > 4 && (
                    <span className="rep-avatar-more tabular-nums">
                      +{selectedSummary.count - 4}
                    </span>
                  )}
                </div>
                <span className="rep-avatar-caption">
                  {selectedSummary.selected[0].name}
                  {selectedSummary.count > 1 ? ` và ${selectedSummary.count - 1} người` : ''}
                </span>
              </div>
            ) : (
              <p className="rep-no-selection">Chưa chọn công nhân nào từ danh sách.</p>
            )}

            {selectedSummary.missingBankCount > 0 && (
              <p className="rep-bank-warning">
                {selectedSummary.missingBankCount} người đã chọn chưa có STK để tạo VietQR.
              </p>
            )}
          </div>

          <div className="rep-export-actions">
            <button
              type="button"
              className="rep-btn-outline rep-export-btn"
              onClick={handleWorkerExportDocx}
            >
              <FileText size={16} aria-hidden="true" />
              <span>{`Tải Word${countSuffix}`}</span>
            </button>
            <button
              type="button"
              className="rep-btn-primary rep-export-btn"
              onClick={handleWorkerExportImage}
              disabled={generatingImages}
            >
              <ImageDown size={16} aria-hidden="true" />
              <span>
                {generatingImages
                  ? imageProgress || 'Đang tạo ảnh...'
                  : `Tải Ảnh Bảng Lương${countSuffix}`}
              </span>
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
};

export default Reports;
