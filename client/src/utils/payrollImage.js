import dayjs from 'dayjs';
import { getApiBaseUrl } from '../api';
import defaultBanks from '../constants/banks.json';
import { formatVndCurrency } from './currency';
import {
  STANDARD_WORK_MINUTES,
  getRecordWorkMinutes,
  calculateRecordWage,
  formatDurationVi,
  formatDaysValueVi
} from './attendance';

const BRAND = {
  teal: '#0f766e',
  tealDark: '#0b5f58',
  tealLight: '#e7f3f1',
  tealBorder: '#99f6e4',
  ink: '#0f172a',
  slate: '#475569',
  muted: '#64748b',
  border: '#cbd5e1',
  borderLight: '#e2e8f0',
  surfaceSoft: '#f8fafc',
  white: '#ffffff',
  mintGreen: '#047857'
};

function sanitizeFilename(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 50);
}

function getDayOfWeekName(d) {
  const day = dayjs(d).day();
  switch (day) {
    case 0: return 'Chủ nhật';
    case 1: return 'Thứ 2';
    case 2: return 'Thứ 3';
    case 3: return 'Thứ 4';
    case 4: return 'Thứ 5';
    case 5: return 'Thứ 6';
    case 6: return 'Thứ 7';
    default: return '';
  }
}

function loadImageElement(url, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!url) return resolve(null);
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    img.src = url;
    setTimeout(() => finish(null), timeoutMs);
  });
}

async function loadBlobImage(url, timeoutMs = 4500) {
  if (!url) return null;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, { mode: 'cors', signal: controller?.signal });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob || blob.size < 100) return null;
    const objectUrl = URL.createObjectURL(blob);
    const img = await loadImageElement(objectUrl, 2000);
    return { img, objectUrl };
  } catch (_) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function loadPayrollAssets(worker) {
  const apiBase = getApiBaseUrl();
  const logoPromise = loadImageElement('/logo.png', 2000);

  let qrPromise = Promise.resolve(null);
  if (worker.bankAccount && (worker.bankBin || worker.bankShortName || worker.bankName)) {
    const params = new URLSearchParams({
      bin: String(worker.bankBin || ''),
      bankShortName: String(worker.bankShortName || ''),
      bankName: String(worker.bankName || ''),
      accountNumber: String(worker.bankAccount || ''),
      accountName: String(worker.bankAccountHolder || '')
    });
    qrPromise = loadBlobImage(`${apiBase}/vietqr/image?${params.toString()}`, 4500);
  }

  let bankLogoPromise = Promise.resolve(null);
  const bankKey = String(worker.bankBin || worker.bankShortName || worker.bankName || '').trim().toUpperCase();
  if (bankKey) {
    const matchedBank = defaultBanks.find((b) =>
      String(b.bin || '').trim() === bankKey
      || String(b.code || '').trim().toUpperCase() === bankKey
      || String(b.shortName || '').trim().toUpperCase() === bankKey
      || String(b.short_name || '').trim().toUpperCase() === bankKey
      || String(b.name || '').trim().toUpperCase() === bankKey
    );
    const code = matchedBank?.code ? String(matchedBank.code).trim().toUpperCase() : bankKey;
    bankLogoPromise = loadImageElement(`/bank-logos/${code}.png`, 1500);
  }

  const [logoImg, qrAsset, bankLogoImg] = await Promise.all([logoPromise, qrPromise, bankLogoPromise]);
  return { logoImg, qrAsset, bankLogoImg };
}

function resetTypography(ctx) {
  ctx.letterSpacing = '0px';
}

function fitCanvasText(ctx, text, maxWidth) {
  const str = String(text ?? '');
  if (!str || ctx.measureText(str).width <= maxWidth) return str;
  const ellipsis = '…';
  let trimmed = str;
  while (trimmed.length > 1 && ctx.measureText(`${trimmed}${ellipsis}`).width > maxWidth) {
    trimmed = trimmed.slice(0, -1);
  }
  return `${trimmed}${ellipsis}`;
}

function wrapCanvasLines(ctx, text, maxWidth, maxLines = 2) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return ['-'];

  const lines = [];
  let current = words[0];

  for (let i = 1; i < words.length; i += 1) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
      if (lines.length === maxLines - 1) {
        const remainder = [current, ...words.slice(i + 1)].join(' ');
        lines.push(fitCanvasText(ctx, remainder, maxWidth));
        return lines;
      }
    }
  }
  lines.push(fitCanvasText(ctx, current, maxWidth));
  return lines;
}

function drawFittedImage(ctx, img, boxX, boxY, boxW, boxH) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  if (!iw || !ih) return;
  const ratio = Math.min(boxW / iw, boxH / ih);
  const drawW = iw * ratio;
  const drawH = ih * ratio;
  const drawX = boxX + (boxW - drawW) / 2;
  const drawY = boxY + (boxH - drawH) / 2;
  ctx.drawImage(img, drawX, drawY, drawW, drawH);
}

export async function generateWorkerPayrollCanvas(worker, dateRange, attendance, index = null) {
  const rows = [];
  let current = dayjs(dateRange.start);
  const end = dayjs(dateRange.end);

  let totalWorkMinutes = 0;
  let totalWage = 0;

  while (current.isBefore(end) || current.isSame(end)) {
    const dateStr = current.format('YYYY-MM-DD');
    const dayRec = attendance.find((a) => a.date === dateStr);
    const rec = dayRec?.records.find((r) => String(r.workerId) === String(worker.id));

    let statusText = '-';
    let statusType = 'none';
    let timeText = '-';
    const rate = Number(rec?.dailyRate || worker.dailyRate || 0);
    const workMinutes = getRecordWorkMinutes(rec);
    let wage = 0;

    if (rec?.status === 'Full') {
      statusText = 'ĐỦ CÔNG';
      statusType = 'full';
      timeText = rec.checkIn && rec.checkOut ? `${rec.checkIn}–${rec.checkOut}` : formatDurationVi(workMinutes);
      totalWorkMinutes += workMinutes;
      wage = calculateRecordWage(rec, worker.dailyRate);
    } else if (rec?.status === 'Half') {
      statusText = '1/2 CÔNG';
      statusType = 'half';
      timeText = rec.checkIn && rec.checkOut ? `${rec.checkIn}–${rec.checkOut}` : formatDurationVi(workMinutes);
      totalWorkMinutes += workMinutes;
      wage = calculateRecordWage(rec, worker.dailyRate);
    } else if (rec?.status === 'Hourly') {
      statusText = formatDurationVi(workMinutes).toUpperCase();
      statusType = 'hourly';
      timeText = rec.checkIn && rec.checkOut ? `${rec.checkIn}–${rec.checkOut}` : formatDurationVi(workMinutes);
      totalWorkMinutes += workMinutes;
      wage = calculateRecordWage(rec, worker.dailyRate);
    } else if (rec?.status === 'Absent') {
      statusText = 'NGHỈ';
      statusType = 'absent';
    } else if (rec?.status === 'Travel') {
      statusText = 'DI CHUYỂN';
      statusType = 'travel';
    } else if (rec?.status === 'Holiday') {
      statusText = 'NGHỈ LỄ';
      statusType = 'holiday';
    } else if (rec?.status === 'Leave') {
      statusText = 'PHÉP';
      statusType = 'leave';
    }

    totalWage += wage;

    rows.push({
      dateStr: current.format('DD/MM/YYYY'),
      dayOfWeek: getDayOfWeekName(current),
      location: rec?.location || '-',
      statusText,
      statusType,
      timeText,
      rate,
      wage,
      note: rec?.note || ''
    });

    current = current.add(1, 'day');
  }

  const netSalary = totalWage;
  const { logoImg, qrAsset, bankLogoImg } = await loadPayrollAssets(worker);
  const qrImage = qrAsset?.img || null;

  try {
    // High-resolution A4-proportion export
    const scale = 2;
    const canvasWidth = 920;
    const paddingX = 40;
    const contentWidth = canvasWidth - paddingX * 2; // 840px

    const qrBoxWidth = 224;
    const qrBoxHeight = 258;
    const topPadding = 30;
    const headerSectionHeight = 148;
    const workerCardHeight = 90;
    const tableHeaderHeight = 40;
    const rowHeight = 36;
    const summaryRowHeight = 44;
    const tableTotalHeight = tableHeaderHeight + rows.length * rowHeight + summaryRowHeight;
    const netSalaryHeight = 70;
    const paymentSectionHeight = worker.bankAccount
      ? (qrImage ? Math.max(qrBoxHeight + 52, 290) : 186)
      : 96;
    const signatureSectionHeight = 96;
    const footerHeight = 44;

    const canvasHeight = topPadding
      + headerSectionHeight
      + 18
      + workerCardHeight
      + 20
      + tableTotalHeight
      + 16
      + netSalaryHeight
      + 18
      + paymentSectionHeight
      + 22
      + signatureSectionHeight
      + footerHeight
      + 18;

    const canvas = document.createElement('canvas');
    canvas.width = canvasWidth * scale;
    canvas.height = canvasHeight * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);
    resetTypography(ctx);

    // Background & outer voucher border
    ctx.fillStyle = BRAND.white;
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);

    ctx.strokeStyle = BRAND.borderLight;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(14, 14, canvasWidth - 28, canvasHeight - 28, 12);
    ctx.stroke();

    // Top Accent Bar
    ctx.fillStyle = BRAND.teal;
    ctx.beginPath();
    ctx.roundRect(14, 14, canvasWidth - 28, 6, [12, 12, 0, 0]);
    ctx.fill();

    let y = topPadding + 10;

    // 1. Company Header with Logo & Voucher Code
    const rawWorkerId = String(worker.id || '');
    const numId = index != null
      ? String(index).padStart(3, '0')
      : (rawWorkerId.length > 4 ? rawWorkerId.slice(-4) : (rawWorkerId || '1').padStart(3, '0'));
    const refCodeStr = `PL-${numId}/${dayjs(dateRange.end).format('MMYY')}`;
    const periodStr = `${dayjs(dateRange.start).format('DD/MM/YYYY')} – ${dayjs(dateRange.end).format('DD/MM/YYYY')}`;

    const logoBoxSize = 52;
    if (logoImg) {
      ctx.fillStyle = BRAND.surfaceSoft;
      ctx.beginPath();
      ctx.roundRect(paddingX, y, logoBoxSize, logoBoxSize, 10);
      ctx.fill();
      ctx.strokeStyle = BRAND.borderLight;
      ctx.lineWidth = 1;
      ctx.stroke();
      drawFittedImage(ctx, logoImg, paddingX + 5, y + 5, logoBoxSize - 10, logoBoxSize - 10);
    }

    const companyX = logoImg ? paddingX + logoBoxSize + 14 : paddingX;
    ctx.textAlign = 'left';
    ctx.fillStyle = BRAND.teal;
    ctx.font = 'bold 13.5px "Plus Jakarta Sans", "Segoe UI", Arial, sans-serif';
    ctx.fillText('CÔNG TY TNHH CƠ KHÍ XÂY DỰNG THƯƠNG MẠI VIỆT THÀNH', companyX, y + 18);

    ctx.fillStyle = BRAND.slate;
    ctx.font = '500 11.5px "Plus Jakarta Sans", "Segoe UI", Arial, sans-serif';
    ctx.fillText('Địa chỉ: Milano ML127 KĐT Ecocity Premia, P. Tân An, Đắk Lắk', companyX, y + 35);
    ctx.fillText('ĐT: 0972 524 799  •  Email: vietthanh.me.con@gmail.com', companyX, y + 51);

    // Top-right Voucher Reference Pill
    ctx.textAlign = 'right';
    const badgeW = 148;
    const badgeH = 26;
    ctx.fillStyle = BRAND.tealLight;
    ctx.beginPath();
    ctx.roundRect(paddingX + contentWidth - badgeW, y + 2, badgeW, badgeH, 8);
    ctx.fill();
    ctx.fillStyle = BRAND.tealDark;
    ctx.font = 'bold 11.5px "Plus Jakarta Sans", "Segoe UI", Arial, sans-serif';
    ctx.fillText(`MÃ PHIẾU: ${refCodeStr}`, paddingX + contentWidth - 12, y + 19);

    ctx.fillStyle = BRAND.muted;
    ctx.font = '500 11.5px "Plus Jakarta Sans", "Segoe UI", Arial, sans-serif';
    ctx.fillText(`Kỳ lương: ${periodStr}`, paddingX + contentWidth, y + 46);

    y += 72;
    ctx.strokeStyle = BRAND.borderLight;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(paddingX, y);
    ctx.lineTo(paddingX + contentWidth, y);
    ctx.stroke();

    y += 32;
    ctx.textAlign = 'center';
    ctx.fillStyle = BRAND.ink;
    ctx.font = 'bold 21px "Plus Jakarta Sans", "Segoe UI", Arial, sans-serif';
    ctx.fillText('PHIẾU THANH TOÁN TIỀN LƯƠNG CHI TIẾT', canvasWidth / 2, y);

    y += 22;
    ctx.fillStyle = BRAND.slate;
    ctx.font = '500 12px "Plus Jakarta Sans", "Segoe UI", Arial, sans-serif';
    ctx.fillText(`Từ ngày ${dayjs(dateRange.start).format('DD/MM/YYYY')} đến ngày ${dayjs(dateRange.end).format('DD/MM/YYYY')}`, canvasWidth / 2, y);

    y += 32;

    // 2. Worker Identity Card (2 balanced columns with avatar initial)
    ctx.fillStyle = BRAND.surfaceSoft;
    ctx.beginPath();
    ctx.roundRect(paddingX, y, contentWidth, workerCardHeight, 12);
    ctx.fill();
    ctx.strokeStyle = BRAND.borderLight;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.strokeStyle = BRAND.borderLight;
    ctx.beginPath();
    ctx.moveTo(paddingX + contentWidth * 0.54, y + 14);
    ctx.lineTo(paddingX + contentWidth * 0.54, y + workerCardHeight - 14);
    ctx.stroke();

    // Avatar circle
    const avX = paddingX + 18;
    const avY = y + 23;
    const avSize = 44;
    ctx.fillStyle = BRAND.tealLight;
    ctx.beginPath();
    ctx.roundRect(avX, avY, avSize, avSize, 12);
    ctx.fill();
    ctx.textAlign = 'center';
    ctx.fillStyle = BRAND.tealDark;
    ctx.font = 'bold 18px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText((worker.name || '?').trim().charAt(0).toUpperCase(), avX + avSize / 2, avY + 29);

    ctx.textAlign = 'left';
    const nameX = avX + avSize + 14;
    const col1MaxW = contentWidth * 0.54 - (avSize + 44);
    ctx.fillStyle = BRAND.muted;
    ctx.font = '600 10.5px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('CÔNG NHÂN / NGƯỜI LAO ĐỘNG', nameX, y + 24);

    ctx.fillStyle = BRAND.ink;
    ctx.font = 'bold 16.5px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText(fitCanvasText(ctx, worker.name.toUpperCase(), col1MaxW), nameX, y + 48);

    ctx.fillStyle = BRAND.slate;
    ctx.font = '500 12px "Plus Jakarta Sans", Arial, sans-serif';
    const phoneText = worker.phone || 'Chưa có SĐT';
    const cccdText = worker.cccd ? `CCCD: ${worker.cccd}` : 'Chưa có CCCD';
    ctx.fillText(fitCanvasText(ctx, `${phoneText}  •  ${cccdText}`, col1MaxW), nameX, y + 70);

    // Column 2: Daily Rate & Payment Method
    const col2X = paddingX + contentWidth * 0.54 + 22;
    const col2MaxW = contentWidth * 0.46 - 38;
    ctx.fillStyle = BRAND.muted;
    ctx.font = '600 10.5px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('ĐƠN GIÁ CHUẨN THEO NGÀY (8 GIỜ)', col2X, y + 24);

    ctx.fillStyle = BRAND.teal;
    ctx.font = 'bold 16.5px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText(fitCanvasText(ctx, `${formatVndCurrency(worker.dailyRate)} / ngày`, col2MaxW), col2X, y + 48);

    ctx.fillStyle = BRAND.slate;
    ctx.font = '500 12px "Plus Jakarta Sans", Arial, sans-serif';
    const payMethodText = worker.bankAccount ? 'Hình thức: Chuyển khoản VietQR' : 'Hình thức: Tiền mặt trực tiếp';
    ctx.fillText(fitCanvasText(ctx, payMethodText, col2MaxW), col2X, y + 70);

    y += workerCardHeight + 20;

    // 3. 7-Column Attendance Table
    const cols = [
      { label: 'STT', width: 42, align: 'center' },
      { label: 'THỨ / NGÀY', width: 144, align: 'left' },
      { label: 'ĐỊA ĐIỂM', width: 148, align: 'left' },
      { label: 'TRẠNG THÁI', width: 104, align: 'center' },
      { label: 'GIỜ LÀM', width: 98, align: 'center' },
      { label: 'TIỀN CÔNG', width: 122, align: 'right' },
      { label: 'GHI CHÚ', width: 182, align: 'left' }
    ];

    ctx.fillStyle = BRAND.teal;
    ctx.beginPath();
    ctx.roundRect(paddingX, y, contentWidth, tableHeaderHeight, [10, 10, 0, 0]);
    ctx.fill();

    let colX = paddingX;
    ctx.fillStyle = BRAND.white;
    ctx.font = 'bold 11px "Plus Jakarta Sans", Arial, sans-serif';
    cols.forEach((col) => {
      let textX = colX + 10;
      if (col.align === 'center') textX = colX + col.width / 2;
      if (col.align === 'right') textX = colX + col.width - 10;
      ctx.textAlign = col.align;
      ctx.fillText(col.label, textX, y + 24);
      colX += col.width;
    });

    y += tableHeaderHeight;

    rows.forEach((row, i) => {
      ctx.fillStyle = i % 2 === 0 ? BRAND.white : BRAND.surfaceSoft;
      ctx.fillRect(paddingX, y, contentWidth, rowHeight);

      ctx.strokeStyle = BRAND.borderLight;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(paddingX, y + rowHeight);
      ctx.lineTo(paddingX + contentWidth, y + rowHeight);
      ctx.stroke();

      let curX = paddingX;

      // STT
      ctx.textAlign = 'center';
      ctx.fillStyle = BRAND.muted;
      ctx.font = '500 11.5px "Plus Jakarta Sans", Arial, sans-serif';
      ctx.fillText(String(i + 1), curX + cols[0].width / 2, y + 22);
      curX += cols[0].width;

      // Thứ / Ngày
      ctx.textAlign = 'left';
      ctx.fillStyle = BRAND.ink;
      ctx.font = '600 12px "Plus Jakarta Sans", Arial, sans-serif';
      ctx.fillText(fitCanvasText(ctx, `${row.dayOfWeek} (${row.dateStr.slice(0, 5)})`, cols[1].width - 18), curX + 10, y + 22);
      curX += cols[1].width;

      // Địa điểm
      ctx.fillStyle = row.location === '-' ? '#94a3b8' : BRAND.slate;
      ctx.font = '500 12px "Plus Jakarta Sans", Arial, sans-serif';
      ctx.fillText(fitCanvasText(ctx, row.location, cols[2].width - 18), curX + 10, y + 22);
      curX += cols[2].width;

      // Trạng thái badge
      let badgeColor = '#64748b';
      let badgeBg = '#f1f5f9';
      let badgeBorder = '#e2e8f0';
      if (row.statusType === 'full') {
        badgeColor = '#047857'; badgeBg = '#ecfdf5'; badgeBorder = '#a7f3d0';
      } else if (row.statusType === 'half') {
        badgeColor = '#b45309'; badgeBg = '#fffbeb'; badgeBorder = '#fde68a';
      } else if (row.statusType === 'hourly') {
        badgeColor = '#0369a1'; badgeBg = '#f0f9ff'; badgeBorder = '#bae6fd';
      } else if (row.statusType === 'absent') {
        badgeColor = '#b91c1c'; badgeBg = '#fef2f2'; badgeBorder = '#fecaca';
      } else if (row.statusType === 'travel') {
        badgeColor = '#1d4ed8'; badgeBg = '#eff6ff'; badgeBorder = '#bfdbfe';
      } else if (row.statusType === 'holiday') {
        badgeColor = '#c2410c'; badgeBg = '#fff7ed'; badgeBorder = '#fed7aa';
      } else if (row.statusType === 'leave') {
        badgeColor = '#7e22ce'; badgeBg = '#faf5ff'; badgeBorder = '#e9d5ff';
      }

      const bW = 84;
      const bH = 22;
      const bX = curX + (cols[3].width - bW) / 2;
      const bY = y + (rowHeight - bH) / 2;

      ctx.fillStyle = badgeBg;
      ctx.beginPath();
      ctx.roundRect(bX, bY, bW, bH, 11);
      ctx.fill();
      ctx.strokeStyle = badgeBorder;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.textAlign = 'center';
      ctx.fillStyle = badgeColor;
      ctx.font = 'bold 10.5px "Plus Jakarta Sans", Arial, sans-serif';
      ctx.fillText(row.statusText, curX + cols[3].width / 2, y + 22);
      curX += cols[3].width;

      // Giờ làm
      ctx.textAlign = 'center';
      ctx.fillStyle = row.timeText === '-' ? '#94a3b8' : BRAND.slate;
      ctx.font = '500 11.5px "Plus Jakarta Sans", Arial, sans-serif';
      ctx.fillText(fitCanvasText(ctx, row.timeText, cols[4].width - 10), curX + cols[4].width / 2, y + 22);
      curX += cols[4].width;

      // Tiền công
      ctx.textAlign = 'right';
      ctx.fillStyle = row.wage > 0 ? BRAND.teal : '#94a3b8';
      ctx.font = row.wage > 0 ? 'bold 12px "Plus Jakarta Sans", Arial, sans-serif' : '500 12px "Plus Jakarta Sans", Arial, sans-serif';
      ctx.fillText(row.wage > 0 ? formatVndCurrency(row.wage) : '-', curX + cols[5].width - 10, y + 22);
      curX += cols[5].width;

      // Ghi chú (cắt … sạch không tràn lề)
      ctx.textAlign = 'left';
      ctx.fillStyle = row.note ? BRAND.muted : '#94a3b8';
      ctx.font = row.note ? 'italic 11.5px "Plus Jakarta Sans", Arial, sans-serif' : '500 12px "Plus Jakarta Sans", Arial, sans-serif';
      ctx.fillText(fitCanvasText(ctx, row.note || '-', cols[6].width - 18), curX + 10, y + 22);

      y += rowHeight;
    });

    // Side vertical border wrapping table body
    ctx.strokeStyle = BRAND.borderLight;
    ctx.lineWidth = 1;
    ctx.strokeRect(paddingX, y - rows.length * rowHeight, contentWidth, rows.length * rowHeight);

    // Table Summary Footer
    ctx.fillStyle = '#f1f5f9';
    ctx.beginPath();
    ctx.roundRect(paddingX, y, contentWidth, summaryRowHeight, [0, 0, 10, 10]);
    ctx.fill();
    ctx.strokeStyle = BRAND.borderLight;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = BRAND.ink;
    ctx.font = 'bold 12px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('TỔNG KẾT KỲ LƯƠNG', paddingX + 14, y + 27);

    const totalDaysDisplay = formatDaysValueVi(totalWorkMinutes / STANDARD_WORK_MINUTES);
    const durationPart = totalWorkMinutes > 0 ? ` (${formatDurationVi(totalWorkMinutes)})` : '';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#0369a1';
    ctx.font = 'bold 12px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText(`${totalDaysDisplay} công${durationPart}`, paddingX + cols[0].width + cols[1].width + cols[2].width + cols[3].width + cols[4].width / 2, y + 27);

    const wageColRightX = paddingX + cols[0].width + cols[1].width + cols[2].width + cols[3].width + cols[4].width + cols[5].width - 10;
    ctx.textAlign = 'right';
    ctx.fillStyle = BRAND.teal;
    ctx.font = 'bold 13.5px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText(formatVndCurrency(totalWage), wageColRightX, y + 27);

    y += summaryRowHeight + 16;

    // 4. Net Salary Banner (thống nhất 1 họ brand Teal)
    ctx.fillStyle = BRAND.tealLight;
    ctx.beginPath();
    ctx.roundRect(paddingX, y, contentWidth, netSalaryHeight, 12);
    ctx.fill();
    ctx.strokeStyle = BRAND.tealBorder;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = BRAND.tealDark;
    ctx.font = 'bold 13.5px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('TỔNG LƯƠNG THỰC NHẬN', paddingX + 22, y + 29);

    ctx.fillStyle = BRAND.slate;
    ctx.font = '500 11.5px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('Quy chuẩn: 1 ngày công = 8 tiếng làm việc thực tế', paddingX + 22, y + 49);

    ctx.textAlign = 'right';
    ctx.fillStyle = BRAND.teal;
    ctx.font = 'bold 25px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText(formatVndCurrency(netSalary), paddingX + contentWidth - 22, y + 43);

    y += netSalaryHeight + 18;

    // 5. Payment & VietQR Section (Zero text overlap / clipping)
    ctx.fillStyle = BRAND.surfaceSoft;
    ctx.beginPath();
    ctx.roundRect(paddingX, y, contentWidth, paymentSectionHeight, 12);
    ctx.fill();
    ctx.strokeStyle = BRAND.borderLight;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = BRAND.teal;
    ctx.font = 'bold 12px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('THÔNG TIN THANH TOÁN TIỀN LƯƠNG', paddingX + 22, y + 26);

    ctx.strokeStyle = BRAND.borderLight;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(paddingX + 22, y + 36);
    ctx.lineTo(paddingX + contentWidth - 22, y + 36);
    ctx.stroke();

    if (worker.bankAccount) {
      const bankFullName = worker.bankShortName
        ? (worker.bankName ? `${worker.bankShortName} - ${worker.bankName}` : worker.bankShortName)
        : (worker.bankName || 'Ngân hàng thụ hưởng');
      const holderName = (worker.bankAccountHolder || worker.name || '-').toUpperCase();

      if (qrImage) {
        const qrBoxX = paddingX + 22;
        const qrBoxY = y + 48;

        ctx.fillStyle = BRAND.white;
        ctx.beginPath();
        ctx.roundRect(qrBoxX, qrBoxY, qrBoxWidth, qrBoxHeight, 10);
        ctx.fill();
        ctx.strokeStyle = BRAND.border;
        ctx.lineWidth = 1;
        ctx.stroke();

        drawFittedImage(ctx, qrImage, qrBoxX + 12, qrBoxY + 10, qrBoxWidth - 24, qrBoxHeight - 38);

        ctx.textAlign = 'center';
        ctx.fillStyle = BRAND.muted;
        ctx.font = '600 10.5px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText('Quét mã VietQR chuyển khoản', qrBoxX + qrBoxWidth / 2, qrBoxY + qrBoxHeight - 10);

        const textX = qrBoxX + qrBoxWidth + 28;
        const textMaxW = paddingX + contentWidth - textX - 24;
        let rowY = y + 60;

        if (bankLogoImg) {
          drawFittedImage(ctx, bankLogoImg, textX, rowY - 12, 86, 26);
          rowY += 24;
        }

        ctx.textAlign = 'left';
        ctx.fillStyle = BRAND.muted;
        ctx.font = '600 11px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText('NGÂN HÀNG THỤ HƯỞNG', textX, rowY);

        ctx.fillStyle = BRAND.ink;
        ctx.font = 'bold 13.5px "Plus Jakarta Sans", Arial, sans-serif';
        const bankLines = wrapCanvasLines(ctx, bankFullName, textMaxW, 2);
        bankLines.forEach((line, idx) => {
          ctx.fillText(line, textX, rowY + 18 + idx * 17);
        });
        rowY += 18 + bankLines.length * 17 + 12;

        ctx.fillStyle = BRAND.muted;
        ctx.font = '600 11px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText('SỐ TÀI KHOẢN (STK)', textX, rowY);
        ctx.fillStyle = BRAND.teal;
        ctx.font = 'bold 20px "Consolas", monospace, Arial, sans-serif';
        ctx.fillText(fitCanvasText(ctx, worker.bankAccount, textMaxW), textX, rowY + 21);
        rowY += 46;

        ctx.fillStyle = BRAND.muted;
        ctx.font = '600 11px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText('CHỦ TÀI KHOẢN THỤ HƯỞNG', textX, rowY);
        ctx.fillStyle = BRAND.ink;
        ctx.font = 'bold 14.5px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText(fitCanvasText(ctx, holderName, textMaxW), textX, rowY + 19);
        rowY += 44;

        ctx.fillStyle = BRAND.muted;
        ctx.font = '600 11px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText('SỐ TIỀN CHUYỂN', textX, rowY);
        ctx.fillStyle = BRAND.mintGreen;
        ctx.font = 'bold 18px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText(formatVndCurrency(netSalary), textX, rowY + 21);
      } else {
        // Strict bounded 2-column layout when QR unavailable (zero overlap!)
        const c1X = paddingX + 24;
        const c2X = paddingX + contentWidth * 0.53;
        const c1W = contentWidth * 0.53 - 48;
        const c2W = contentWidth * 0.47 - 28;
        const topY = y + 58;

        ctx.textAlign = 'left';
        ctx.fillStyle = BRAND.muted;
        ctx.font = '600 11px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText('NGÂN HÀNG THỤ HƯỞNG', c1X, topY);
        ctx.fillStyle = BRAND.ink;
        ctx.font = 'bold 13.5px "Plus Jakarta Sans", Arial, sans-serif';
        const bankLines = wrapCanvasLines(ctx, bankFullName, c1W, 2);
        bankLines.forEach((line, idx) => {
          ctx.fillText(line, c1X, topY + 18 + idx * 17);
        });

        ctx.fillStyle = BRAND.muted;
        ctx.font = '600 11px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText('TÊN NGƯỜI THỤ HƯỞNG', c2X, topY);
        ctx.fillStyle = BRAND.ink;
        ctx.font = 'bold 14px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText(fitCanvasText(ctx, holderName, c2W), c2X, topY + 19);

        const bottomY = topY + 62;
        ctx.fillStyle = BRAND.muted;
        ctx.font = '600 11px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText('SỐ TÀI KHOẢN (STK)', c1X, bottomY);
        ctx.fillStyle = BRAND.teal;
        ctx.font = 'bold 19px "Consolas", monospace, Arial, sans-serif';
        ctx.fillText(fitCanvasText(ctx, worker.bankAccount, c1W), c1X, bottomY + 21);

        ctx.fillStyle = BRAND.muted;
        ctx.font = '600 11px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText('SỐ TIỀN LƯƠNG CẦN CHUYỂN', c2X, bottomY);
        ctx.fillStyle = BRAND.mintGreen;
        ctx.font = 'bold 18px "Plus Jakarta Sans", Arial, sans-serif';
        ctx.fillText(formatVndCurrency(netSalary), c2X, bottomY + 21);
      }
    } else {
      ctx.textAlign = 'left';
      ctx.fillStyle = BRAND.ink;
      ctx.font = 'bold 13px "Plus Jakarta Sans", Arial, sans-serif';
      ctx.fillText('Hình thức chi trả: TIỀN MẶT TRỰC TIẾP', paddingX + 22, y + 60);
      ctx.fillStyle = BRAND.muted;
      ctx.font = 'italic 11.5px "Plus Jakarta Sans", Arial, sans-serif';
      ctx.fillText('(Công nhân chưa cập nhật tài khoản ngân hàng VietQR)', paddingX + 22, y + 80);
    }

    y += paymentSectionHeight + 22;

    // 6. Signature Block
    const signColWidth = contentWidth / 2;
    ctx.textAlign = 'center';
    ctx.fillStyle = BRAND.ink;
    ctx.font = 'bold 12.5px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('NGƯỜI LẬP PHIẾU', paddingX + signColWidth / 2, y + 16);

    ctx.fillStyle = BRAND.muted;
    ctx.font = 'italic 11px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('(Ký và ghi rõ họ tên)', paddingX + signColWidth / 2, y + 34);

    ctx.fillStyle = BRAND.ink;
    ctx.font = 'bold 12.5px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('NGƯỜI NHẬN TIỀN LƯƠNG', paddingX + signColWidth + signColWidth / 2, y + 16);

    ctx.fillStyle = BRAND.muted;
    ctx.font = 'italic 11px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('(Ký xác nhận đã nhận đủ tiền)', paddingX + signColWidth + signColWidth / 2, y + 34);

    y += signatureSectionHeight;

    // 7. Footer Divider & Metadata
    ctx.strokeStyle = BRAND.borderLight;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(paddingX, y);
    ctx.lineTo(paddingX + contentWidth, y);
    ctx.stroke();

    y += 20;
    ctx.textAlign = 'left';
    ctx.fillStyle = BRAND.muted;
    ctx.font = '500 11px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('Chứng từ nội bộ • Công ty TNHH Cơ Khí Xây Dựng Thương Mại Việt Thành', paddingX, y);

    ctx.textAlign = 'right';
    ctx.fillStyle = BRAND.muted;
    ctx.font = '500 11px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText(`Thời gian xuất phiếu: ${dayjs().format('DD/MM/YYYY HH:mm')}`, paddingX + contentWidth, y);

    return canvas;
  } finally {
    if (qrAsset?.objectUrl) {
      try { URL.revokeObjectURL(qrAsset.objectUrl); } catch (_) {}
    }
  }
}

export async function downloadWorkerPayrollImage(worker, dateRange, attendance, index = null) {
  const canvas = await generateWorkerPayrollCanvas(worker, dateRange, attendance, index);
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) return resolve(false);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const filename = `Bang_Luong_${sanitizeFilename(worker.name)}_${dayjs(dateRange.start).format('DDMM')}_den_${dayjs(dateRange.end).format('DDMMYYYY')}.png`;
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      resolve(true);
    }, 'image/png');
  });
}

export async function downloadMultipleWorkersPayrollImages(workers, dateRange, attendance) {
  let successCount = 0;
  for (let i = 0; i < workers.length; i += 1) {
    const ok = await downloadWorkerPayrollImage(workers[i], dateRange, attendance, i + 1);
    if (ok) successCount += 1;
    if (i < workers.length - 1) {
      await new Promise((r) => setTimeout(r, 450));
    }
  }
  return successCount;
}
