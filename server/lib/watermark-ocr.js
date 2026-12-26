const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const OCR_SCRIPT_PATH = path.join(__dirname, 'ocr-watermark.ps1');

function runPowerShellOcr(imagePath) {
    return new Promise((resolve) => {
        if (process.platform !== 'win32' || !fs.existsSync(OCR_SCRIPT_PATH) || !fs.existsSync(imagePath)) {
            resolve(null);
            return;
        }
        execFile(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', OCR_SCRIPT_PATH, '-ImagePath', imagePath],
            { timeout: 30000, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 },
            (err, stdout, stderr) => {
                if (err || !stdout) {
                    if (err) console.error('Watermark OCR error:', err.message, stderr || '');
                    resolve(null);
                    return;
                }
                try {
                    const startIdx = stdout.indexOf('{');
                    const parsed = JSON.parse(startIdx >= 0 ? stdout.slice(startIdx) : '{}');
                    resolve(parsed);
                } catch {
                    resolve(null);
                }
            }
        );
    });
}

function normalizeValidDateParts(day, month, year) {
    const d = Number(day);
    const m = Number(month);
    const y = Number(year);
    if (!Number.isInteger(d) || !Number.isInteger(m) || !Number.isInteger(y)) return '';
    if (y < 2020 || y > 2099 || m < 1 || m > 12 || d < 1 || d > 31) return '';
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) return '';
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function extractTimeFromTexts(texts = []) {
    for (const raw of texts) {
        const str = String(raw || '').trim();
        if (!str) continue;
        // Prefer HH:MM with colon first
        const colonRegex = /(?:^|\D)([01]?\d|2[0-3])\s*:\s*([0-5]\d)(?!\d)/g;
        let match;
        while ((match = colonRegex.exec(str)) !== null) {
            const hh = Number(match[1]);
            const mm = Number(match[2]);
            if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
                return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
            }
        }
    }
    return '';
}

function extractDateFromTexts(texts = []) {
    for (const raw of texts) {
        const str = String(raw || '').trim();
        if (!str) continue;

        // 1. Vietnamese Timemark format: "26 Tháng 12,2026" / "25 Thång_1 2.2026" / "26 Thang 122026"
        const vnRegex = /(?:^|\D)(\d{1,2})\s*[Tt][hnh][^\d\r\n]{1,10}?([\d\s_]{1,4}?)[,.\-\s]*(20\d{2})(?!\d)/g;
        let m;
        while ((m = vnRegex.exec(str)) !== null) {
            const day = m[1];
            const monthDigits = m[2].replace(/[\s_]+/g, '');
            const year = m[3];
            const iso = normalizeValidDateParts(day, monthDigits, year);
            if (iso) return iso;
        }

        // 2. Standard DD/MM/YYYY or DD-MM-YYYY
        const dmyRegex = /(?:^|\D)(\d{1,2})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(20\d{2})(?!\d)/g;
        while ((m = dmyRegex.exec(str)) !== null) {
            const iso = normalizeValidDateParts(m[1], m[2], m[3]);
            if (iso) return iso;
        }

        // 3. ISO YYYY-MM-DD or YYYY/MM/DD
        const ymdRegex = /(?:^|\D)(20\d{2})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(\d{1,2})(?!\d)/g;
        while ((m = ymdRegex.exec(str)) !== null) {
            const iso = normalizeValidDateParts(m[3], m[2], m[1]);
            if (iso) return iso;
        }
    }
    return '';
}

function parseWatermarkFromOcrTexts(ocrData = {}) {
    const timeCandidates = Array.isArray(ocrData?.timeCandidates) ? ocrData.timeCandidates : [];
    const dateCandidates = Array.isArray(ocrData?.dateCandidates) ? ocrData.dateCandidates : [];
    const rawTexts = Array.isArray(ocrData?.rawTexts) ? ocrData.rawTexts : [];

    const allOrdered = [...timeCandidates, ...dateCandidates, ...rawTexts];
    const watermarkTimeLabel = extractTimeFromTexts([...timeCandidates, ...rawTexts, ...dateCandidates]);
    const watermarkDateStr = extractDateFromTexts([...dateCandidates, ...rawTexts, ...timeCandidates]);
    const joined = allOrdered.filter(Boolean).join(' | ').slice(0, 500);
    const appHint = /timemark|ch[aâå]n\s*th[uüự]c/i.test(joined) ? 'Timemark' : '';
    const detected = Boolean(watermarkTimeLabel || watermarkDateStr);

    let watermarkCapturedAt = '';
    if (watermarkDateStr && watermarkTimeLabel) {
        watermarkCapturedAt = `${watermarkDateStr}T${watermarkTimeLabel}:00+07:00`;
    }

    return {
        detected,
        watermarkDateStr,
        watermarkTimeLabel,
        watermarkCapturedAt,
        appHint,
        rawText: joined
    };
}

async function extractWatermarkFromImage(imagePath) {
    const ocrData = await runPowerShellOcr(imagePath);
    if (!ocrData) {
        return {
            detected: false,
            watermarkDateStr: '',
            watermarkTimeLabel: '',
            watermarkCapturedAt: '',
            appHint: '',
            rawText: ''
        };
    }
    return parseWatermarkFromOcrTexts(ocrData);
}

module.exports = {
    parseWatermarkFromOcrTexts,
    extractTimeFromTexts,
    extractDateFromTexts,
    extractWatermarkFromImage
};
