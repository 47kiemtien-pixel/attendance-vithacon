import React, { useEffect, useRef, useState } from 'react';
import dayjs from 'dayjs';
import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';

const MONTH_NAMES = [
  'Tháng 1', 'Tháng 2', 'Tháng 3', 'Tháng 4',
  'Tháng 5', 'Tháng 6', 'Tháng 7', 'Tháng 8',
  'Tháng 9', 'Tháng 10', 'Tháng 11', 'Tháng 12'
];

function buildCalendarCells(year, month) {
  const firstDay = new Date(year, month, 1);
  const startWeekday = (firstDay.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const prevMonthDays = new Date(year, month, 0).getDate();

  const cells = [];
  for (let i = 0; i < 42; i += 1) {
    const offset = i - startWeekday + 1;
    let y = year;
    let m = month;
    let d = offset;
    let outside = false;

    if (offset <= 0) {
      outside = true;
      m -= 1;
      if (m < 0) {
        m = 11;
        y -= 1;
      }
      d = prevMonthDays + offset;
    } else if (offset > daysInMonth) {
      outside = true;
      m += 1;
      if (m > 11) {
        m = 0;
        y += 1;
      }
      d = offset - daysInMonth;
    }

    const iso = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    cells.push({ iso, day: d, outside });
  }
  return cells;
}

/**
 * Custom interactive calendar popover input matching design system tokens.
 */
const DatePickerField = ({ id, label, value, onChange }) => {
  const [open, setOpen] = useState(false);
  const [viewMode, setViewMode] = useState('days');
  const [viewYear, setViewYear] = useState(() => dayjs(value || undefined).year());
  const [viewMonth, setViewMonth] = useState(() => dayjs(value || undefined).month());
  const [coords, setCoords] = useState({ top: 0, left: 0 });

  const triggerRef = useRef(null);
  const popoverRef = useRef(null);

  const todayIso = dayjs().format('YYYY-MM-DD');
  const displayDate = value && dayjs(value).isValid() ? dayjs(value).format('DD/MM/YYYY') : '--/--/----';

  useEffect(() => {
    if (popoverRef.current) {
      popoverRef.current.inert = !open;
    }
    if (!open) return undefined;

    const updatePosition = () => {
      if (!triggerRef.current) return;
      const rect = triggerRef.current.getBoundingClientRect();
      const popWidth = Math.min(296, window.innerWidth - 24);
      const estHeight = 326;
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - popWidth - 12));
      let top = rect.bottom + 8;
      if (top + estHeight > window.innerHeight - 12) {
        top = Math.max(12, rect.top - estHeight - 8);
      }
      setCoords({ top, left });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);

    const handlePointerDown = (e) => {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target)
      ) {
        setOpen(false);
      }
    };

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const handleToggle = () => {
    if (!open) {
      const base = value && dayjs(value).isValid() ? dayjs(value) : dayjs();
      setViewYear(base.year());
      setViewMonth(base.month());
      setViewMode('days');
    }
    setOpen((prev) => !prev);
  };

  const handlePrev = () => {
    if (viewMode === 'months') {
      setViewYear((y) => y - 1);
      return;
    }
    if (viewMonth === 0) {
      setViewMonth(11);
      setViewYear((y) => y - 1);
    } else {
      setViewMonth((m) => m - 1);
    }
  };

  const handleNext = () => {
    if (viewMode === 'months') {
      setViewYear((y) => y + 1);
      return;
    }
    if (viewMonth === 11) {
      setViewMonth(0);
      setViewYear((y) => y + 1);
    } else {
      setViewMonth((m) => m + 1);
    }
  };

  const cells = buildCalendarCells(viewYear, viewMonth);

  return (
    <div className="rep-date-field">
      <label htmlFor={id} className="rep-field-label">
        {label}
      </label>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`rep-date-trigger ${open ? 'is-open' : ''}`}
        onClick={handleToggle}
      >
        <span className="tabular-nums">{displayDate}</span>
        <Calendar size={16} aria-hidden="true" className="rep-date-icon" />
      </button>

      <div
        ref={popoverRef}
        role="dialog"
        aria-modal="false"
        aria-hidden={!open}
        aria-label={`Chọn ${label.toLowerCase()}`}
        data-open={open ? 'true' : 'false'}
        className="rep-date-popover"
        style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
      >
        <div className="rep-cal-head">
          <button
            type="button"
            className="rep-cal-mode-btn"
            onClick={() => setViewMode((m) => (m === 'days' ? 'months' : 'days'))}
          >
            <span>{viewMode === 'days' ? `${MONTH_NAMES[viewMonth]}, ${viewYear}` : viewYear}</span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
          <div className="rep-cal-nav">
            <button
              type="button"
              aria-label="Trước"
              className="rep-cal-nav-btn"
              onClick={handlePrev}
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Sau"
              className="rep-cal-nav-btn"
              onClick={handleNext}
            >
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="rep-cal-body">
          <div className={viewMode === 'months' ? 'is-hidden' : ''} aria-hidden={viewMode === 'months'}>
            <div className="rep-cal-weekdays">
              <span>T2</span><span>T3</span><span>T4</span><span>T5</span><span>T6</span><span>T7</span><span>CN</span>
            </div>
            <div className="rep-cal-days">
              {cells.map((cell) => {
                const isSelected = cell.iso === value;
                const isToday = cell.iso === todayIso;
                return (
                  <button
                    key={cell.iso}
                    type="button"
                    className={`rep-cal-day ${isSelected ? 'is-selected' : ''} ${cell.outside ? 'is-outside' : ''} ${isToday ? 'is-today' : ''}`}
                    onClick={() => {
                      onChange(cell.iso);
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                  >
                    {cell.day}
                    {isToday && <span className="rep-cal-today-dot" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </div>

          {viewMode === 'months' && (
            <div className="rep-cal-months">
              {MONTH_NAMES.map((mName, idx) => (
                <button
                  key={mName}
                  type="button"
                  className={`rep-cal-month-btn ${idx === viewMonth ? 'is-selected' : ''}`}
                  onClick={() => {
                    setViewMonth(idx);
                    setViewMode('days');
                  }}
                >
                  {mName}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default DatePickerField;
