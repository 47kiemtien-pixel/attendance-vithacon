import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  Camera,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  QrCode,
  MonitorPlay,
  LogOut,
  Save,
  ChevronDown,
  Trash2,
  UserCheck,
  X,
  ShieldCheck,
  Bot
} from 'lucide-react';
import {
  getWorkers,
  getZaloAttendanceStatus,
  saveZaloAttendanceConfig,
  sendZaloWatcherCommand,
  getZaloUnmatchedPhotos,
  assignZaloUnmatchedPhoto,
  deleteZaloUnmatchedPhoto,
  resolveServerAssetUrl
} from '../api';
import { useToast } from './Toast';

const STATE_LABELS = {
  logged_in: { text: 'Đang trực & đọc nhóm', tone: 'online' },
  qr_required: { text: 'Chờ quét mã QR', tone: 'warning' },
  starting: { text: 'Đang khởi động trình duyệt', tone: 'neutral' },
  error: { text: 'Có lỗi kết nối', tone: 'danger' },
  offline: { text: 'Watcher chưa chạy', tone: 'neutral' }
};

function formatShortTime(isoStr) {
  if (!isoStr) return 'Chưa có';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr);
  return d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

const ZaloAttendanceSettings = () => {
  const toast = useToast();
  const [statusData, setStatusData] = useState(null);
  const [workers, setWorkers] = useState([]);
  const [unmatched, setUnmatched] = useState([]);
  const [loading, setLoading] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [qrBust, setQrBust] = useState(() => Date.now());

  const [mode, setMode] = useState('test');
  const [testGroupName, setTestGroupName] = useState('');
  const [prodGroupName, setProdGroupName] = useState('');
  const [morningCutoffHour, setMorningCutoffHour] = useState(12);
  const [enabled, setEnabled] = useState(true);
  const [autoReplyInGroup, setAutoReplyInGroup] = useState(false);

  const [selectedWorkers, setSelectedWorkers] = useState({});
  const [saveAliasMap, setSaveAliasMap] = useState({});
  const [targetDateMap, setTargetDateMap] = useState({});
  const [openPickerId, setOpenPickerId] = useState(null);
  const [previewPhoto, setPreviewPhoto] = useState(null);
  const initializedRef = useRef(false);

  const loadAll = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const [st, unm, wrk] = await Promise.all([
        getZaloAttendanceStatus(),
        getZaloUnmatchedPhotos(),
        getWorkers()
      ]);
      setStatusData(st);
      setUnmatched(Array.isArray(unm) ? unm : []);
      setWorkers((Array.isArray(wrk) ? wrk : []).filter((w) => w.status !== 'resigned'));
      if (st?.hasQr) setQrBust(Date.now());

      if (st?.config) {
        setEnabled(Boolean(st.config.enabled));
        setAutoReplyInGroup(Boolean(st.config.autoReplyInGroup));
        setMode(st.config.mode === 'production' ? 'production' : 'test');
        if (!initializedRef.current) {
          setTestGroupName(st.config.testGroupName || '');
          setProdGroupName(st.config.prodGroupName || '');
          setMorningCutoffHour(Number(st.config.morningCutoffHour || 12));
          initializedRef.current = true;
        }
      }
    } catch (err) {
      if (!silent) {
        console.error('Failed loading Zalo status:', err);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    const intervalMs = statusData?.watcher?.effectiveState === 'qr_required' ? 4000 : 12000;
    const timer = setInterval(() => {
      loadAll({ silent: true });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [loadAll, statusData?.watcher?.effectiveState]);

  useEffect(() => {
    const handleOutside = (event) => {
      if (openPickerId && !event.target.closest('[data-zalo-worker-picker]')) {
        setOpenPickerId(null);
      }
    };
    const handleEsc = (event) => {
      if (event.key !== 'Escape') return;
      if (previewPhoto) {
        setPreviewPhoto(null);
      } else if (openPickerId) {
        setOpenPickerId(null);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [openPickerId, previewPhoto]);

  const effectiveState = statusData?.watcher?.effectiveState || 'offline';
  const badgeInfo = STATE_LABELS[effectiveState] || STATE_LABELS.offline;
  const activeGroupInput = mode === 'production' ? prodGroupName : testGroupName;
  const availableGroups = Array.isArray(statusData?.watcher?.availableGroups)
    ? statusData.watcher.availableGroups
    : [];

  const handleToggleImmediate = async (field, nextValue) => {
    if (field === 'enabled') setEnabled(nextValue);
    if (field === 'autoReplyInGroup') setAutoReplyInGroup(nextValue);
    if (field === 'mode') setMode(nextValue);

    try {
      const payload = {
        enabled: field === 'enabled' ? nextValue : enabled,
        autoReplyInGroup: field === 'autoReplyInGroup' ? nextValue : autoReplyInGroup,
        mode: field === 'mode' ? nextValue : mode,
        testGroupName,
        prodGroupName,
        targetGroupName: (field === 'mode' ? nextValue : mode) === 'production' ? prodGroupName : testGroupName
      };
      await saveZaloAttendanceConfig(payload);
      await loadAll({ silent: true });
      toast.success('Đã cập nhật trạng thái Zalo.');
    } catch (err) {
      toast.error('Không lưu được thay đổi.');
    }
  };

  const handleSaveTextConfig = async () => {
    setSavingConfig(true);
    try {
      await saveZaloAttendanceConfig({
        enabled,
        autoReplyInGroup,
        mode,
        testGroupName: testGroupName.trim(),
        prodGroupName: prodGroupName.trim(),
        targetGroupName: (mode === 'production' ? prodGroupName : testGroupName).trim(),
        morningCutoffHour: Number(morningCutoffHour || 12)
      });
      await loadAll({ silent: true });
      toast.success('Đã lưu nhóm Zalo & cấu hình chấm công tự động.');
    } catch (err) {
      toast.error('Không thể lưu cấu hình Zalo.');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleCommand = async (action, label) => {
    setBusyAction(action);
    try {
      await sendZaloWatcherCommand(action);
      toast.success(`Đã gửi yêu cầu "${label}". Chờ vài giây để Zalo Watcher phản hồi.`);
      setTimeout(() => loadAll({ silent: true }), 1800);
    } catch (err) {
      toast.error('Không gửi được lệnh tới Zalo Watcher.');
    } finally {
      setBusyAction('');
    }
  };

  const handleAssignUnmatched = async (item) => {
    const workerId = selectedWorkers[item.id] || item.candidates?.[0]?.id || '';
    if (!workerId) {
      toast.error('Vui lòng chọn tên công nhân trước khi chấm công.');
      return;
    }
    setBusyAction(`assign-${item.id}`);
    try {
      const saveAlias = item.reason === 'no_match' ? saveAliasMap[item.id] !== false : false;
      const targetDate = targetDateMap[item.id] || (item.meta?.watermarkDateStr ? 'watermark' : 'send');
      const res = await assignZaloUnmatchedPhoto(item.id, { workerId, saveAlias, targetDate });
      const act = res?.attendanceResult?.action;
      if (item.reason === 'note_exception') {
        if (act === 'approved_network_delay') {
          toast.success(`Đã duyệt đủ nửa công (4g) cho ${res?.worker?.name || 'thợ'} (báo cáo 19h vẫn nhắc chấm công muộn).`);
        } else if (act === 'recorded_leave_exception') {
          toast.success(`Đã ghi nhận nghỉ phép ngày ${res?.dateStr || item.dateStr} cho ${res?.worker?.name || 'thợ'}.`);
        } else {
          toast.success(`Đã xác nhận phát sinh ngày ${res?.dateStr || item.dateStr} cho ${res?.worker?.name || 'thợ'}.`);
        }
      } else {
        toast.success(`Đã chấm công ngày ${res?.dateStr || item.dateStr} cho ${res?.worker?.name || 'thợ'}.`);
      }
      await loadAll({ silent: true });
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Không duyệt được mục này.');
    } finally {
      setBusyAction('');
    }
  };

  const handleDismissUnmatched = async (item) => {
    const id = typeof item === 'object' ? item.id : item;
    setBusyAction(`dismiss-${id}`);
    try {
      await deleteZaloUnmatchedPhoto(id);
      setUnmatched((list) => list.filter((x) => x.id !== id));
      toast.success(item?.reason === 'note_exception' ? 'Đã bỏ qua và giữ nguyên bảng công hiện tại.' : 'Đã bỏ qua ảnh này.');
    } catch {
      toast.error('Không xóa được mục này.');
    } finally {
      setBusyAction('');
    }
  };

  return (
    <section className="panel compact-panel zalo-settings-panel" style={{ marginTop: '20px' }}>
      <div className="toolbar-row">
        <div>
          <div className="panel-kicker">Chấm công tự động</div>
          <h2 className="page-title compact-title" style={{ fontSize: '18px', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Camera size={20} color="var(--primary)" /> Đọc ảnh công trình từ nhóm Zalo Web
          </h2>
        </div>

        <div className="toolbar-actions">
          <span className={`zalo-status-badge is-${badgeInfo.tone}`}>
            <span className="zalo-status-dot" />
            {badgeInfo.text}
          </span>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => loadAll()}
            disabled={loading}
          >
            <RefreshCw size={15} /> Làm mới
          </button>
        </div>
      </div>

      <div className="zalo-meta-banner">
        <span>
          <strong>Nguyên tắc:</strong> Mở ngầm Zalo Web bằng <strong>tài khoản phụ</strong> (chỉ đọc thụ động, không tự nhắn tin từ nick cá nhân). Sáng &lt;{morningCutoffHour}:00 = Nửa công (4g); có thêm ảnh chiều = Đủ công (8g); chỉnh tay sẽ không bị ghi đè.
        </span>
      </div>

      {/* Live Watcher Actions & QR Box */}
      <div className="zalo-watcher-box">
        <div className="zalo-watcher-info-grid">
          <div>
            <small className="zalo-kv-label">Tài khoản Zalo Web</small>
            <div className="zalo-kv-val">{statusData?.watcher?.accountName || 'Chưa đăng nhập'}</div>
          </div>
          <div>
            <small className="zalo-kv-label">Nhóm đang theo dõi</small>
            <div className="zalo-kv-val">
              {statusData?.watcher?.activeGroup || statusData?.activeTargetGroup || 'Chưa chọn nhóm'}
            </div>
          </div>
          <div>
            <small className="zalo-kv-label">Lần quét gần nhất</small>
            <div className="zalo-kv-val tabular-nums">
              {formatShortTime(statusData?.watcher?.lastScanAt || statusData?.watcher?.lastHeartbeatAt)}
            </div>
          </div>
        </div>

        <div className="zalo-watcher-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => handleCommand('open-login', 'Mở trình duyệt quét QR')}
            disabled={Boolean(busyAction)}
          >
            <MonitorPlay size={16} /> Mở trình duyệt quét QR
          </button>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => handleCommand('scan-now', 'Quét ảnh ngay')}
            disabled={Boolean(busyAction)}
          >
            <RefreshCw size={16} /> Quét ảnh ngay
          </button>
          {effectiveState === 'logged_in' && (
            <button
              type="button"
              className="btn btn-outline"
              onClick={() => handleCommand('logout', 'Đăng xuất phiên Zalo Web')}
              disabled={Boolean(busyAction)}
            >
              <LogOut size={16} /> Đổi tài khoản
            </button>
          )}
        </div>

        {statusData?.watcher?.lastError && (
          <div className="zalo-error-inline" role="alert">
            <AlertTriangle size={16} />
            <span>{statusData.watcher.lastError}</span>
          </div>
        )}

        {statusData?.hasQr && (
          <div className="zalo-qr-card">
            <img
              src={resolveServerAssetUrl(`/api/zalo-attendance/qr?v=${qrBust}`)}
              alt="Mã QR đăng nhập Zalo Web"
              className="zalo-qr-image"
            />
            <div className="zalo-qr-copy">
              <strong>
                <QrCode size={16} /> Quét mã QR bằng tài khoản Zalo phụ
              </strong>
              <p>
                Mở Zalo trên điện thoại của tài khoản phụ (tài khoản đã ở trong nhóm) và quét mã này. Trạng thái sẽ tự chuyển sang Đang trực trong vài giây.
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Mode Selection Cards (Test vs Production) */}
      <fieldset className="zalo-mode-fieldset">
        <legend className="form-label" style={{ fontWeight: 600, marginBottom: '8px' }}>
          Môi trường nhóm theo dõi & phản hồi Bot
        </legend>
        <div className="zalo-mode-grid">
          <label className={`zalo-mode-card ${mode === 'test' ? 'is-selected' : ''}`}>
            <input
              type="radio"
              name="zaloMode"
              value="test"
              checked={mode === 'test'}
              onChange={() => handleToggleImmediate('mode', 'test')}
              className="zalo-radio-input"
            />
            <div className="zalo-mode-card-body">
              <div className="zalo-mode-card-title">
                <ShieldCheck size={16} /> Nhóm Test (An toàn)
              </div>
              <p>Chỉ đọc nhóm Test và nếu bật Bot trả lời thì chỉ gửi vào nhóm Test mới.</p>
            </div>
          </label>

          <label className={`zalo-mode-card ${mode === 'production' ? 'is-selected' : ''}`}>
            <input
              type="radio"
              name="zaloMode"
              value="production"
              checked={mode === 'production'}
              onChange={() => handleToggleImmediate('mode', 'production')}
              className="zalo-radio-input"
            />
            <div className="zalo-mode-card-body">
              <div className="zalo-mode-card-title">
                <Bot size={16} /> Nhóm Thật công trình
              </div>
              <p>Đọc nhóm chấm công thợ thật và gửi xác nhận (khi bật) vào nhóm chính.</p>
            </div>
          </label>
        </div>
      </fieldset>

      {/* Group Name & Cutoff Hour */}
      <div className="zalo-group-form">
        <div className="zalo-group-input-col">
          <label className="form-label" style={{ fontWeight: 600, marginBottom: '6px' }}>
            {mode === 'production' ? 'Tên nhóm Zalo công trình (Nhóm Thật)' : 'Tên nhóm Zalo dùng để Test'}
          </label>
          <input
            type="text"
            className="form-input"
            value={activeGroupInput}
            onChange={(e) =>
              mode === 'production'
                ? setProdGroupName(e.target.value)
                : setTestGroupName(e.target.value)
            }
            placeholder={mode === 'production' ? 'Nhập chính xác tên nhóm thợ trên Zalo...' : 'Nhập tên nhóm Test bot...'}
          />
          {availableGroups.length > 0 && (
            <div className="zalo-group-chips">
              <span className="zalo-chips-caption">Chọn nhanh từ Zalo Web:</span>
              {availableGroups.slice(0, 8).map((groupName) => (
                <button
                  key={groupName}
                  type="button"
                  className={`zalo-group-chip ${activeGroupInput === groupName ? 'is-active' : ''}`}
                  onClick={() =>
                    mode === 'production'
                      ? setProdGroupName(groupName)
                      : setTestGroupName(groupName)
                  }
                >
                  {groupName}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="zalo-cutoff-col">
          <label className="form-label" style={{ fontWeight: 600, marginBottom: '6px' }}>
            Mốc chuyển Sáng / Chiều (giờ)
          </label>
          <input
            type="number"
            min={8}
            max={16}
            className="form-input tabular-nums"
            value={morningCutoffHour}
            onChange={(e) => setMorningCutoffHour(e.target.value)}
          />
        </div>

        <div className="zalo-save-group-col">
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleSaveTextConfig}
            disabled={savingConfig}
            style={{ width: '100%' }}
          >
            <Save size={16} /> {savingConfig ? 'Đang lưu...' : 'Lưu tên nhóm'}
          </button>
        </div>
      </div>

      {/* Immediate Switches */}
      <div className="zalo-switch-list">
        <div className="zalo-switch-row">
          <div className="zalo-switch-copy">
            <p id="zalo-enable-label" className="zalo-switch-title">Bật chấm công tự động từ ảnh Zalo Web</p>
            <p className="zalo-switch-desc">Nhận ảnh mới trong nhóm đã chọn và cập nhật nửa công / đủ công theo Cách A.</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-labelledby="zalo-enable-label"
            className={`zalo-switch ${enabled ? 'is-on' : ''}`}
            onClick={() => handleToggleImmediate('enabled', !enabled)}
          >
            <span className="zalo-switch-thumb" />
          </button>
        </div>

        <div className="zalo-switch-row">
          <div className="zalo-switch-copy">
            <p id="zalo-reply-label" className="zalo-switch-title">Cho Bot Vithacons nhắn xác nhận vào nhóm</p>
            <p className="zalo-switch-desc">
              {mode === 'test'
                ? 'Khi bật, Bot Vithacons nhắn kết quả chấm công vào nhóm Test (nên bật sau khi kiểm tra khớp tên ổn định).'
                : 'Khi bật, Bot Vithacons nhắn xác nhận ngay sau khi chấm ảnh trong nhóm thật.'}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoReplyInGroup}
            aria-labelledby="zalo-reply-label"
            className={`zalo-switch ${autoReplyInGroup ? 'is-on' : ''}`}
            onClick={() => handleToggleImmediate('autoReplyInGroup', !autoReplyInGroup)}
          >
            <span className="zalo-switch-thumb" />
          </button>
        </div>
      </div>

      {/* Unmatched, Time Verification & Exception Queue */}
      <div className="zalo-unmatched-section">
        <div className="zalo-unmatched-head">
          <h3>
            <UserCheck size={17} color="var(--primary)" /> Cần duyệt & xử lý phát sinh ({unmatched.length})
          </h3>
          <span>Khi thợ nhắn báo phát sinh (nghỉ chiều, mất mạng, tăng ca...), ảnh lệch giờ hoặc nick Zalo chưa khớp tên sẽ hiện ở đây để quản lý bấm duyệt.</span>
        </div>

        {unmatched.length === 0 ? (
          <div className="zalo-unmatched-empty">
            <CheckCircle2 size={16} color="#16a34a" /> Hiện không có ảnh hoặc ca phát sinh nào chờ duyệt.
          </div>
        ) : (
          <div className="zalo-unmatched-list">
            {unmatched.map((item) => {
              const selectedId = selectedWorkers[item.id] ?? item.candidates?.[0]?.id ?? '';
              const chosenWorker = workers.find((w) => String(w.id) === String(selectedId));
              const isAliasChecked = saveAliasMap[item.id] !== false;
              const isException = item.reason === 'note_exception';
              const isMismatch = ['date_mismatch', 'time_ahead', 'delayed_review', 'ai_suspect'].includes(item.reason);
              const meta = item.meta || {};
              const exceptionType = meta.exceptionType || '';
              const hasDiffWmDate = Boolean(meta.watermarkDateStr && meta.watermarkDateStr !== item.dateStr);
              const selectedTargetDate = targetDateMap[item.id] || (hasDiffWmDate ? 'watermark' : 'send');
              const cardToneClass = isException ? 'is-exception' : isMismatch ? 'is-mismatch' : '';
              const pillToneClass = isException ? 'is-exception' : isMismatch ? 'is-mismatch' : 'is-unmatched';
              const pillText = isException
                ? (meta.shortLabel || 'Phát sinh')
                : isMismatch
                  ? (item.reason === 'ai_suspect' ? 'Cảnh báo ảnh AI' : 'Lệch ngày/giờ watermark')
                  : 'Chưa khớp tên';
              const displayName = isException
                ? (meta.matchedWorkerName || chosenWorker?.name || item.senderName)
                : item.senderName;
              const approveText = isException
                ? (
                    exceptionType === 'network_delay'
                      ? 'Duyệt nửa công (4g)'
                      : exceptionType === 'afternoon_off'
                        ? 'Chốt nửa công (4g)'
                        : exceptionType === 'absence_note'
                          ? 'Duyệt nghỉ phép'
                          : 'Xác nhận phát sinh'
                  )
                : 'Chấm công';
              const dismissText = isException
                ? (exceptionType === 'network_delay' ? 'Giữ giờ gốc' : 'Bỏ qua')
                : '';

              return (
                <article key={item.id} className={`zalo-unmatched-card ${cardToneClass}`}>
                  <button
                    type="button"
                    className="zalo-thumb-btn"
                    onClick={() => setPreviewPhoto({ url: resolveServerAssetUrl(item.photoUrl), item })}
                    title="Xem ảnh lớn"
                  >
                    <img src={resolveServerAssetUrl(item.photoUrl)} alt={`Ảnh từ ${displayName}`} />
                  </button>

                  <div className="zalo-unmatched-info">
                    <div className="zalo-unmatched-sender">
                      <strong>{displayName}</strong>
                      <span className={`zalo-reason-pill ${pillToneClass}`}>
                        {pillText}
                      </span>
                      <span className="zalo-session-pill tabular-nums">
                        Zalo gửi: {meta.sendTimeLabel || item.timeLabel || '--:--'} · {item.dateStr}
                      </span>
                      {meta.watermarkTimeLabel && (
                        <span className="zalo-session-pill tabular-nums">
                          Watermark: {meta.watermarkTimeLabel} · {meta.watermarkDateStr || item.dateStr}
                        </span>
                      )}
                    </div>
                    {meta.verificationNote && (
                      <p className="zalo-unmatched-caption">{meta.verificationNote}</p>
                    )}
                    {!isException && item.caption && <p className="zalo-unmatched-caption">{item.caption}</p>}

                    {hasDiffWmDate && (
                      <div className="zalo-target-date-row">
                        <button
                          type="button"
                          className={`zalo-group-chip ${selectedTargetDate === 'watermark' ? 'is-active' : ''}`}
                          onClick={() => setTargetDateMap((prev) => ({ ...prev, [item.id]: 'watermark' }))}
                        >
                          Chấm theo ngày trên ảnh ({meta.watermarkDateStr})
                        </button>
                        <button
                          type="button"
                          className={`zalo-group-chip ${selectedTargetDate === 'send' ? 'is-active' : ''}`}
                          onClick={() => setTargetDateMap((prev) => ({ ...prev, [item.id]: 'send' }))}
                        >
                          Chấm theo ngày gửi Zalo ({item.dateStr})
                        </button>
                      </div>
                    )}

                    <div className="zalo-unmatched-controls">
                      <div className="zalo-picker-wrap" data-zalo-worker-picker>
                        <button
                          type="button"
                          className="att-custom-select-btn zalo-worker-select-btn"
                          aria-expanded={openPickerId === item.id}
                          onClick={() => setOpenPickerId((cur) => (cur === item.id ? null : item.id))}
                        >
                          <span>{chosenWorker ? chosenWorker.name : '-- Chọn thợ --'}</span>
                          <ChevronDown size={15} />
                        </button>
                        {openPickerId === item.id && (
                          <div className="att-custom-select-popover" role="listbox">
                            {workers.map((w) => (
                              <button
                                key={w.id}
                                type="button"
                                className={`att-custom-select-opt ${String(selectedId) === String(w.id) ? 'is-selected' : ''}`}
                                onClick={() => {
                                  setSelectedWorkers((prev) => ({ ...prev, [item.id]: w.id }));
                                  setOpenPickerId(null);
                                }}
                              >
                                <span>{w.name}</span>
                                {w.zaloNames && <small>{w.zaloNames}</small>}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      {!isMismatch && !isException && (
                        <label className="zalo-alias-checkbox">
                          <input
                            type="checkbox"
                            checked={isAliasChecked}
                            onChange={(e) => setSaveAliasMap((prev) => ({ ...prev, [item.id]: e.target.checked }))}
                          />
                          <span>Nhớ tên Zalo này</span>
                        </label>
                      )}

                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => handleAssignUnmatched(item)}
                        disabled={Boolean(busyAction)}
                      >
                        {busyAction === `assign-${item.id}` ? 'Đang duyệt...' : approveText}
                      </button>

                      <button
                        type="button"
                        className="btn btn-outline btn-danger-soft"
                        onClick={() => handleDismissUnmatched(item)}
                        disabled={Boolean(busyAction)}
                        title={dismissText || 'Bỏ qua ảnh này'}
                      >
                        <Trash2 size={15} />
                        {dismissText && <span style={{ marginLeft: '4px' }}>{dismissText}</span>}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {Array.isArray(statusData?.activity) && statusData.activity.length > 0 && (
        <div className="zalo-activity-log">
          <small className="zalo-kv-label">Hoạt động gần đây</small>
          <ul>
            {statusData.activity.slice(0, 6).map((ev) => (
              <li key={ev.id}>
                <span className="tabular-nums">{formatShortTime(ev.at)}</span>
                <span>{ev.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {previewPhoto && (
        <div className="zalo-lightbox-overlay" onClick={() => setPreviewPhoto(null)} role="dialog" aria-modal="true">
          <div className="zalo-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="zalo-lightbox-close"
              onClick={() => setPreviewPhoto(null)}
              aria-label="Đóng ảnh"
            >
              <X size={20} />
            </button>
            <img src={previewPhoto.url} alt="Ảnh báo cáo Zalo" className="zalo-lightbox-img" />
            <div className="zalo-lightbox-meta">
              <strong>{previewPhoto.item.senderName}</strong> · {previewPhoto.item.dateStr} {previewPhoto.item.timeLabel}
              {previewPhoto.item.caption ? ` — ${previewPhoto.item.caption}` : ''}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export default ZaloAttendanceSettings;
