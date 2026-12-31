require('dotenv').config();

const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const path = require('path');
const fs = require('fs');
const dayjs = require('dayjs');
const ExcelJS = require('exceljs');
const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, AlignmentType, WidthType, VerticalAlign, ImageRun, BorderStyle, HeightRule, PageBreak } = require('docx');
const { createJsonStore } = require('./stores/json-store');
const { createPostgresStore } = require('./stores/postgres-store');
const {
    STANDARD_WORK_MINUTES,
    calculateDailyWage,
    formatWorkDuration,
    getWorkMinutes
} = require('./stores/attendance-normalizer');
const {
    generateVietQREmvCo,
    getVietQRImageUrl,
    getBankLogoBuffer,
    getVietQRImageBuffer,
    lookupBankAccount
} = require('./lib/vietqr');
const { verifyCasConnection, lookupAccountWithCas } = require('./lib/cas');

async function createStore(options = {}) {
    const dataDir = options.dataDir || path.join(__dirname, 'data');
    const driver = options.driver
        || process.env.ATTENDANCE_DATA_DRIVER
        || (process.env.DATABASE_URL || process.env.PGHOST ? 'postgres' : 'json');

    if (driver === 'postgres') {
        const importLegacyJson = options.importLegacyJson
            ?? process.env.ATTENDANCE_IMPORT_LEGACY_JSON === 'true';
        return createPostgresStore({ ...options, dataDir, importLegacyJson });
    }

    return createJsonStore(dataDir);
}

const DOCX_PALETTE = {
    teal: '0F766E',
    tealDark: '0B5F58',
    tealLight: 'E7F3F1',
    tealBorder: '99F6E4',
    ink: '0F172A',
    slate: '475569',
    muted: '64748B',
    border: 'CBD5E1',
    borderLight: 'E2E8F0',
    rowAlt: 'F8FAFC',
    white: 'FFFFFF',
    mintGreen: '047857'
};

const DOCX_PAGE_PROPS = {
    size: { width: 11906, height: 16838 }, // A4
    margin: { top: 680, bottom: 680, left: 820, right: 820 }
};

const DOCX_CELL_MARGINS = { top: 80, bottom: 80, left: 100, right: 100 };
const DOCX_CARD_MARGINS = { top: 110, bottom: 110, left: 150, right: 150 };

function createSpacerParagraph(before = 120) {
    return new Paragraph({
        children: [new TextRun({ text: '', size: 2 })],
        spacing: { before, after: 0, line: 24 }
    });
}

const DOCX_NO_BORDERS = {
    top: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    bottom: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    insideHorizontal: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    insideVertical: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' }
};

function readPngDimensions(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
    if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4E || buffer[3] !== 0x47) return null;
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (!width || !height) return null;
    return { width, height };
}

function fitPngDimensions(buffer, maxWidth, maxHeight, fallbackWidth = maxWidth, fallbackHeight = maxHeight) {
    const dims = readPngDimensions(buffer);
    if (!dims) return { width: fallbackWidth, height: fallbackHeight };
    const ratio = Math.min(maxWidth / dims.width, maxHeight / dims.height);
    return {
        width: Math.max(16, Math.round(dims.width * ratio)),
        height: Math.max(16, Math.round(dims.height * ratio))
    };
}

function createDocxImageRun(buffer, maxWidth, maxHeight) {
    const dims = readPngDimensions(buffer);
    if (!dims) return null;
    const size = fitPngDimensions(buffer, maxWidth, maxHeight, maxWidth, maxHeight);
    return new ImageRun({
        data: buffer,
        transformation: size,
        type: 'png'
    });
}

function formatDocxDays(totalMinutes) {
    const rounded = Math.round((Number(totalMinutes || 0) / STANDARD_WORK_MINUTES) * 100) / 100;
    return String(rounded).replace('.', ',');
}

function formatDocxVnd(amount) {
    return `${Math.round(Number(amount || 0)).toLocaleString('vi-VN')} ₫`;
}

function getCompanyLogoBuffer() {
    const logoPath = path.join(__dirname, '..', 'client', 'public', 'logo.png');
    if (!fs.existsSync(logoPath)) return null;
    try {
        const buf = fs.readFileSync(logoPath);
        return readPngDimensions(buf) ? buf : null;
    } catch (e) {
        return null;
    }
}

function buildCompanyHeaderDocx(rightMeta = '') {
    const logoBuf = getCompanyLogoBuffer();
    const logoRun = logoBuf ? createDocxImageRun(logoBuf, 54, 54) : null;

    const infoParagraphs = [
        new Paragraph({
            children: [new TextRun({ text: 'CÔNG TY TNHH CƠ KHÍ XÂY DỰNG THƯƠNG MẠI VIỆT THÀNH', bold: true, size: 22, color: DOCX_PALETTE.teal })],
            spacing: { after: 30 }
        }),
        new Paragraph({
            children: [new TextRun({ text: 'Địa chỉ: Milano ML127 KĐT Ecocity Premia, P. Tân An, Đắk Lắk', size: 17, color: DOCX_PALETTE.slate })],
            spacing: { after: 20 }
        }),
        new Paragraph({
            children: [
                new TextRun({ text: 'Điện thoại: 0972 524 799  •  Email: vietthanh.me.con@gmail.com', size: 17, color: DOCX_PALETTE.slate }),
                ...(rightMeta ? [new TextRun({ text: `   •   ${rightMeta}`, bold: true, size: 17, color: DOCX_PALETTE.teal })] : [])
            ]
        })
    ];

    const headerCells = [];
    if (logoRun) {
        headerCells.push(new TableCell({
            width: { size: 12, type: WidthType.PERCENTAGE },
            children: [new Paragraph({ children: [logoRun], alignment: AlignmentType.LEFT })],
            verticalAlign: VerticalAlign.CENTER,
            borders: DOCX_NO_BORDERS
        }));
    }
    headerCells.push(new TableCell({
        width: { size: logoRun ? 88 : 100, type: WidthType.PERCENTAGE },
        children: infoParagraphs,
        verticalAlign: VerticalAlign.CENTER,
        borders: DOCX_NO_BORDERS
    }));

    return [
        new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: DOCX_NO_BORDERS,
            rows: [new TableRow({ children: headerCells })]
        }),
        new Paragraph({
            border: { bottom: { color: DOCX_PALETTE.teal, size: 10, style: BorderStyle.SINGLE } },
            spacing: { before: 60, after: 150 }
        })
    ];
}

// DOCX Generation Logic
async function buildWorkerReportChildren(worker, dateRange, attendance, options = {}) {
    if (!worker) throw new Error('Worker not found');

    const startDate = dayjs(dateRange.start);
    const endDate = dayjs(dateRange.end);
    const daysCount = endDate.diff(startDate, 'day') + 1;
    const vnDays = ['Chủ nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'];
    const rawWorkerId = String(worker.id || '1');
    const codeNum = rawWorkerId.length > 4 ? rawWorkerId.slice(-4) : rawWorkerId.padStart(3, '0');
    const docCode = `PL-${codeNum}/${endDate.format('MMYY')}`;

    const colWidths = [19, 20, 14, 13, 17, 17];
    const headerLabels = ['THỨ / NGÀY', 'ĐỊA ĐIỂM', 'TRẠNG THÁI', 'GIỜ LÀM', 'TIỀN CÔNG', 'GHI CHÚ'];
    const headerAligns = [AlignmentType.LEFT, AlignmentType.LEFT, AlignmentType.CENTER, AlignmentType.CENTER, AlignmentType.RIGHT, AlignmentType.LEFT];

    const tableRows = [
        new TableRow({
            tableHeader: true,
            children: headerLabels.map((label, idx) => new TableCell({
                width: { size: colWidths[idx], type: WidthType.PERCENTAGE },
                children: [new Paragraph({
                    children: [new TextRun({ text: label, bold: true, size: 17, color: DOCX_PALETTE.white })],
                    alignment: headerAligns[idx]
                })],
                shading: { fill: DOCX_PALETTE.teal },
                verticalAlign: VerticalAlign.CENTER,
                margins: DOCX_CELL_MARGINS,
                borders: {
                    top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.teal, size: 4 },
                    bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealDark, size: 6 },
                    left: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.teal },
                    right: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.teal }
                }
            })),
            height: { value: 440, rule: HeightRule.ATLEAST }
        })
    ];

    let totalWorkMinutes = 0;
    let totalWage = 0;
    for (let i = 0; i < daysCount; i++) {
        const d = startDate.add(i, 'day');
        const dayRec = attendance.find(a => a.date === d.format('YYYY-MM-DD'));
        const rec = dayRec?.records.find(r => String(r.workerId) === String(worker.id));
        let statusText = '-';
        let statusColor = DOCX_PALETTE.muted;
        let hoursText = '-';
        let wageText = '-';

        if (rec) {
            const rate = Number(rec.dailyRate || worker.dailyRate || 0);
            const mins = getWorkMinutes(rec);
            let wage = 0;
            if (rec.status === 'Full') {
                statusText = 'ĐỦ CÔNG';
                statusColor = DOCX_PALETTE.mintGreen;
                hoursText = rec.checkIn && rec.checkOut ? `${rec.checkIn}–${rec.checkOut}` : formatWorkDuration(mins);
                totalWorkMinutes += mins;
                wage = calculateDailyWage(rate, mins);
            } else if (rec.status === 'Half') {
                statusText = '1/2 CÔNG';
                statusColor = 'B45309';
                hoursText = rec.checkIn && rec.checkOut ? `${rec.checkIn}–${rec.checkOut}` : formatWorkDuration(mins);
                totalWorkMinutes += mins;
                wage = calculateDailyWage(rate, mins);
            } else if (rec.status === 'Hourly') {
                statusText = formatWorkDuration(mins).toUpperCase();
                statusColor = '0369A1';
                hoursText = rec.checkIn && rec.checkOut ? `${rec.checkIn}–${rec.checkOut}` : formatWorkDuration(mins);
                totalWorkMinutes += mins;
                wage = calculateDailyWage(rate, mins);
            } else if (rec.status === 'Holiday') { statusText = 'NGHỈ LỄ'; statusColor = 'C2410C'; }
            else if (rec.status === 'Leave') { statusText = 'PHÉP'; statusColor = '7E22CE'; }
            else if (rec.status === 'Absent') { statusText = 'NGHỈ'; statusColor = 'B91C1C'; }
            else if (rec.status === 'Travel') { statusText = 'DI CHUYỂN'; statusColor = '1D4ED8'; }

            if (wage > 0) {
                wageText = formatDocxVnd(wage);
                totalWage += wage;
            }
        }

        const rowFill = i % 2 === 1 ? DOCX_PALETTE.rowAlt : DOCX_PALETTE.white;
        const rowBorders = {
            left: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.borderLight },
            right: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.borderLight },
            top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.borderLight, size: 4 },
            bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.borderLight, size: 4 }
        };

        tableRows.push(new TableRow({
            children: [
                new TableCell({
                    width: { size: colWidths[0], type: WidthType.PERCENTAGE },
                    children: [new Paragraph({ children: [new TextRun({ text: `${vnDays[d.day()]} (${d.format('DD/MM')})`, size: 18, color: DOCX_PALETTE.ink, bold: Boolean(rec) })] })],
                    shading: { fill: rowFill }, verticalAlign: VerticalAlign.CENTER, margins: DOCX_CELL_MARGINS, borders: rowBorders
                }),
                new TableCell({
                    width: { size: colWidths[1], type: WidthType.PERCENTAGE },
                    children: [new Paragraph({ children: [new TextRun({ text: rec?.location || '-', size: 18, color: DOCX_PALETTE.slate })] })],
                    shading: { fill: rowFill }, verticalAlign: VerticalAlign.CENTER, margins: DOCX_CELL_MARGINS, borders: rowBorders
                }),
                new TableCell({
                    width: { size: colWidths[2], type: WidthType.PERCENTAGE },
                    children: [new Paragraph({ children: [new TextRun({ text: statusText, bold: statusText !== '-', size: 17, color: statusColor })], alignment: AlignmentType.CENTER })],
                    shading: { fill: rowFill }, verticalAlign: VerticalAlign.CENTER, margins: DOCX_CELL_MARGINS, borders: rowBorders
                }),
                new TableCell({
                    width: { size: colWidths[3], type: WidthType.PERCENTAGE },
                    children: [new Paragraph({ children: [new TextRun({ text: hoursText, size: 17, color: DOCX_PALETTE.slate })], alignment: AlignmentType.CENTER })],
                    shading: { fill: rowFill }, verticalAlign: VerticalAlign.CENTER, margins: DOCX_CELL_MARGINS, borders: rowBorders
                }),
                new TableCell({
                    width: { size: colWidths[4], type: WidthType.PERCENTAGE },
                    children: [new Paragraph({ children: [new TextRun({ text: wageText, bold: wageText !== '-', size: 18, color: wageText !== '-' ? DOCX_PALETTE.teal : DOCX_PALETTE.muted })], alignment: AlignmentType.RIGHT })],
                    shading: { fill: rowFill }, verticalAlign: VerticalAlign.CENTER, margins: DOCX_CELL_MARGINS, borders: rowBorders
                }),
                new TableCell({
                    width: { size: colWidths[5], type: WidthType.PERCENTAGE },
                    children: [new Paragraph({ children: [new TextRun({ text: rec?.note || '-', italics: Boolean(rec?.note), size: 17, color: DOCX_PALETTE.muted })] })],
                    shading: { fill: rowFill }, verticalAlign: VerticalAlign.CENTER, margins: DOCX_CELL_MARGINS, borders: rowBorders
                })
            ],
            height: { value: 330, rule: HeightRule.ATLEAST }
        }));
    }

    const totalDaysLabel = formatDocxDays(totalWorkMinutes);
    const totalDurationLabel = totalWorkMinutes > 0 ? ` (${formatWorkDuration(totalWorkMinutes)})` : '';
    const netSalary = totalWage;

    const summaryCard = new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: {
            top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
            bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
            left: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
            right: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
            insideVertical: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.tealLight }
        },
        rows: [
            new TableRow({
                children: [
                    new TableCell({
                        width: { size: 58, type: WidthType.PERCENTAGE },
                        shading: { fill: DOCX_PALETTE.tealLight },
                        margins: DOCX_CARD_MARGINS,
                        verticalAlign: VerticalAlign.CENTER,
                        children: [
                            new Paragraph({
                                children: [
                                    new TextRun({ text: 'Tổng ngày công quy đổi: ', size: 19, color: DOCX_PALETTE.slate }),
                                    new TextRun({ text: `${totalDaysLabel} công${totalDurationLabel}`, bold: true, size: 20, color: DOCX_PALETTE.tealDark })
                                ],
                                spacing: { after: 40 }
                            }),
                            new Paragraph({
                                children: [new TextRun({ text: 'Quy chuẩn: 1 ngày công = 8 tiếng làm việc thực tế', italics: true, size: 16, color: DOCX_PALETTE.slate })]
                            })
                        ]
                    }),
                    new TableCell({
                        width: { size: 42, type: WidthType.PERCENTAGE },
                        shading: { fill: DOCX_PALETTE.tealLight },
                        margins: DOCX_CARD_MARGINS,
                        verticalAlign: VerticalAlign.CENTER,
                        children: [
                            new Paragraph({
                                children: [new TextRun({ text: 'TỔNG LƯƠNG THỰC NHẬN', bold: true, size: 17, color: DOCX_PALETTE.tealDark })],
                                alignment: AlignmentType.RIGHT,
                                spacing: { after: 30 }
                            }),
                            new Paragraph({
                                children: [new TextRun({ text: formatDocxVnd(netSalary), bold: true, size: 30, color: DOCX_PALETTE.teal })],
                                alignment: AlignmentType.RIGHT
                            })
                        ]
                    })
                ]
            })
        ]
    });

    // Worker 2-column identity card
    const workerCardBorders = {
        top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.border, size: 4 },
        bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.border, size: 4 },
        left: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.border, size: 4 },
        right: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.border, size: 4 },
        insideVertical: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.borderLight, size: 4 }
    };
    const workerInfoCard = new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: workerCardBorders,
        rows: [
            new TableRow({
                children: [
                    new TableCell({
                        width: { size: 52, type: WidthType.PERCENTAGE },
                        shading: { fill: DOCX_PALETTE.rowAlt },
                        margins: DOCX_CARD_MARGINS,
                        children: [
                            new Paragraph({ children: [new TextRun({ text: 'CÔNG NHÂN / NGƯỜI LAO ĐỘNG', bold: true, size: 16, color: DOCX_PALETTE.muted })], spacing: { after: 40 } }),
                            new Paragraph({ children: [new TextRun({ text: worker.name.toUpperCase(), bold: true, size: 24, color: DOCX_PALETTE.ink })], spacing: { after: 40 } }),
                            new Paragraph({ children: [new TextRun({ text: `${worker.phone || 'Chưa có SĐT'}  •  CCCD: ${worker.cccd || 'Chưa cập nhật'}`, size: 17, color: DOCX_PALETTE.slate })] })
                        ]
                    }),
                    new TableCell({
                        width: { size: 48, type: WidthType.PERCENTAGE },
                        shading: { fill: DOCX_PALETTE.rowAlt },
                        margins: DOCX_CARD_MARGINS,
                        children: [
                            new Paragraph({ children: [new TextRun({ text: 'ĐƠN GIÁ & HÌNH THỨC CHI TRẢ', bold: true, size: 16, color: DOCX_PALETTE.muted })], spacing: { after: 40 } }),
                            new Paragraph({ children: [new TextRun({ text: `${formatDocxVnd(worker.dailyRate)} / ngày (8g)`, bold: true, size: 22, color: DOCX_PALETTE.teal })], spacing: { after: 40 } }),
                            new Paragraph({ children: [new TextRun({ text: worker.bankAccount ? 'Thanh toán: Chuyển khoản VietQR' : 'Thanh toán: Tiền mặt trực tiếp', size: 17, color: DOCX_PALETTE.slate })] })
                        ]
                    })
                ]
            })
        ]
    });

    // Build VietQR and Payment Box
    let paymentSection = null;
    if (worker.bankAccount) {
        let qrBuffer = null;
        try {
            qrBuffer = await getVietQRImageBuffer({
                bin: worker.bankBin,
                accountNumber: worker.bankAccount,
                amount: 0,
                memo: '',
                accountName: worker.bankAccountHolder || '',
                bankCode: worker.bankShortName || worker.bankCode
            });
        } catch (e) {
            console.error('Error fetching VietQR image for DOCX:', e);
        }

        const bankLogoBuf = getBankLogoBuffer(worker.bankShortName || worker.bankBin || worker.bankCode || worker.bankName);
        const qrImageRun = qrBuffer ? createDocxImageRun(qrBuffer, 145, 168) : null;
        const bankLogoRun = bankLogoBuf ? createDocxImageRun(bankLogoBuf, 70, 24) : null;

        const infoCells = [
            new Paragraph({
                children: [new TextRun({ text: 'THÔNG TIN CHUYỂN KHOẢN LƯƠNG', bold: true, size: 18, color: DOCX_PALETTE.teal })],
                spacing: { after: 90 }
            }),
            ...(bankLogoRun ? [new Paragraph({ children: [bankLogoRun], spacing: { after: 70 } })] : []),
            new Paragraph({
                children: [
                    new TextRun({ text: 'Ngân hàng: ', size: 18, color: DOCX_PALETTE.slate }),
                    new TextRun({ text: `${worker.bankShortName ? `${worker.bankShortName} - ` : ''}${worker.bankName || ''}`, bold: true, size: 18, color: DOCX_PALETTE.ink })
                ],
                spacing: { after: 55 }
            }),
            new Paragraph({
                children: [
                    new TextRun({ text: 'Số tài khoản: ', size: 18, color: DOCX_PALETTE.slate }),
                    new TextRun({ text: worker.bankAccount, bold: true, size: 22, color: DOCX_PALETTE.teal })
                ],
                spacing: { after: 55 }
            }),
            new Paragraph({
                children: [
                    new TextRun({ text: 'Người thụ hưởng: ', size: 18, color: DOCX_PALETTE.slate }),
                    new TextRun({ text: worker.bankAccountHolder ? worker.bankAccountHolder.toUpperCase() : worker.name.toUpperCase(), bold: true, size: 18, color: DOCX_PALETTE.ink })
                ],
                spacing: { after: 55 }
            }),
            new Paragraph({
                children: [
                    new TextRun({ text: 'Số tiền chuyển: ', size: 18, color: DOCX_PALETTE.slate }),
                    new TextRun({ text: formatDocxVnd(netSalary), bold: true, size: 21, color: DOCX_PALETTE.mintGreen })
                ],
                spacing: { after: 55 }
            }),
            new Paragraph({
                children: [
                    new TextRun({ text: 'Nội dung CK: ', size: 17, color: DOCX_PALETTE.slate }),
                    new TextRun({ text: `Luong ${worker.name}`, italics: true, size: 17, color: DOCX_PALETTE.slate })
                ]
            })
        ];

        const qrCellChildren = qrImageRun ? [
            new Paragraph({ children: [qrImageRun], alignment: AlignmentType.CENTER }),
            new Paragraph({
                children: [new TextRun({ text: 'Quét mã VietQR để chuyển khoản', italics: true, size: 15, color: DOCX_PALETTE.muted })],
                alignment: AlignmentType.CENTER,
                spacing: { before: 60 }
            })
        ] : [
            new Paragraph({
                children: [new TextRun({ text: 'Chưa tải được ảnh QR\n(Vui lòng chuyển khoản theo STK bên trái)', italics: true, size: 16, color: DOCX_PALETTE.muted })],
                alignment: AlignmentType.CENTER
            })
        ];

        paymentSection = new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: {
                top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.border, size: 4 },
                bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.border, size: 4 },
                left: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.border, size: 4 },
                right: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.border, size: 4 },
                insideHorizontal: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.white },
                insideVertical: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.borderLight, size: 4 }
            },
            rows: [
                new TableRow({
                    children: [
                        new TableCell({
                            width: { size: 62, type: WidthType.PERCENTAGE },
                            children: infoCells,
                            shading: { fill: DOCX_PALETTE.rowAlt },
                            margins: DOCX_CARD_MARGINS,
                            verticalAlign: VerticalAlign.CENTER
                        }),
                        new TableCell({
                            width: { size: 38, type: WidthType.PERCENTAGE },
                            children: qrCellChildren,
                            shading: { fill: DOCX_PALETTE.white },
                            margins: DOCX_CARD_MARGINS,
                            verticalAlign: VerticalAlign.CENTER
                        })
                    ]
                })
            ]
        });
    } else {
        paymentSection = new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: workerCardBorders,
            rows: [
                new TableRow({
                    children: [
                        new TableCell({
                            shading: { fill: DOCX_PALETTE.rowAlt },
                            margins: DOCX_CARD_MARGINS,
                            children: [
                                new Paragraph({
                                    children: [
                                        new TextRun({ text: 'Hình thức chi trả: TIỀN MẶT TRỰC TIẾP  —  ', bold: true, size: 18, color: DOCX_PALETTE.ink }),
                                        new TextRun({ text: 'Công nhân chưa cập nhật tài khoản ngân hàng VietQR.', italics: true, size: 17, color: DOCX_PALETTE.muted })
                                    ]
                                })
                            ]
                        })
                    ]
                })
            ]
        });
    }

    return [
        ...(options.pageBreakBefore ? [new Paragraph({ children: [new PageBreak()] })] : []),
        ...buildCompanyHeaderDocx(docCode),
        new Paragraph({
            children: [new TextRun({ text: 'PHIẾU THANH TOÁN TIỀN LƯƠNG CHI TIẾT', bold: true, size: 30, color: DOCX_PALETTE.ink })],
            alignment: AlignmentType.CENTER,
            spacing: { after: 40 }
        }),
        new Paragraph({
            children: [new TextRun({ text: `Kỳ lương: Từ ${startDate.format('DD/MM/YYYY')} đến ${endDate.format('DD/MM/YYYY')}`, italics: true, size: 18, color: DOCX_PALETTE.slate })],
            alignment: AlignmentType.CENTER,
            spacing: { after: 150 }
        }),
        workerInfoCard,
        createSpacerParagraph(110),
        new Table({ rows: tableRows, width: { size: 100, type: WidthType.PERCENTAGE } }),
        createSpacerParagraph(120),
        summaryCard,
        createSpacerParagraph(120),
        paymentSection,
        createSpacerParagraph(180),
        new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: DOCX_NO_BORDERS,
            rows: [
                new TableRow({
                    children: [
                        new TableCell({
                            width: { size: 50, type: WidthType.PERCENTAGE },
                            children: [
                                new Paragraph({ children: [new TextRun({ text: 'NGƯỜI LẬP PHIẾU', bold: true, size: 19, color: DOCX_PALETTE.ink })], alignment: AlignmentType.CENTER }),
                                new Paragraph({ children: [new TextRun({ text: '(Ký và ghi rõ họ tên)', italics: true, size: 16, color: DOCX_PALETTE.muted })], alignment: AlignmentType.CENTER, spacing: { before: 24, after: 420 } })
                            ]
                        }),
                        new TableCell({
                            width: { size: 50, type: WidthType.PERCENTAGE },
                            children: [
                                new Paragraph({ children: [new TextRun({ text: 'NGƯỜI NHẬN TIỀN LƯƠNG', bold: true, size: 19, color: DOCX_PALETTE.ink })], alignment: AlignmentType.CENTER }),
                                new Paragraph({ children: [new TextRun({ text: '(Ký xác nhận đã nhận đủ tiền)', italics: true, size: 16, color: DOCX_PALETTE.muted })], alignment: AlignmentType.CENTER, spacing: { before: 24, after: 420 } })
                            ]
                        })
                    ]
                })
            ]
        })
    ];
}

async function buildWorkerReportDocx(worker, dateRange, attendance) {
    const children = await buildWorkerReportChildren(worker, dateRange, attendance);
    const doc = new Document({
        styles: { default: { document: { run: { font: 'Segoe UI', size: 19 } } } },
        sections: [{ properties: { page: DOCX_PAGE_PROPS }, children }]
    });
    return await Packer.toBuffer(doc);
}

function buildWorkersSummaryChildren(workers, dateRange, attendance) {
    let allWorkersWorkMinutes = 0;
    let allWorkersWageTotal = 0;
    const colWidths = [6, 16, 13, 16, 20, 12, 17];
    const headers = ['STT', 'HỌ VÀ TÊN', 'NGÂN HÀNG', 'SỐ TÀI KHOẢN', 'TÊN THỤ HƯỞNG', 'SỐ CÔNG', 'TỔNG LƯƠNG'];
    const hAligns = [AlignmentType.CENTER, AlignmentType.LEFT, AlignmentType.LEFT, AlignmentType.LEFT, AlignmentType.LEFT, AlignmentType.CENTER, AlignmentType.RIGHT];

    const rows = [
        new TableRow({
            tableHeader: true,
            children: headers.map((text, idx) => new TableCell({
                width: { size: colWidths[idx], type: WidthType.PERCENTAGE },
                children: [new Paragraph({
                    children: [new TextRun({ text, bold: true, size: 17, color: DOCX_PALETTE.white })],
                    alignment: hAligns[idx]
                })],
                shading: { fill: DOCX_PALETTE.teal },
                verticalAlign: VerticalAlign.CENTER,
                margins: DOCX_CELL_MARGINS,
                borders: {
                    top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.teal, size: 4 },
                    bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealDark, size: 6 },
                    left: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.teal },
                    right: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.teal }
                }
            })),
            height: { value: 440, rule: HeightRule.ATLEAST }
        })
    ];

    workers.forEach((worker, index) => {
        const { totalWorkMinutes, wageTotal } = calculateWorkerReportTotals(worker, dateRange, attendance);
        allWorkersWorkMinutes += totalWorkMinutes;
        allWorkersWageTotal += wageTotal;
        const rowFill = index % 2 === 1 ? DOCX_PALETTE.rowAlt : DOCX_PALETTE.white;
        const rowBorders = {
            left: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.borderLight },
            right: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.borderLight },
            top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.borderLight, size: 4 },
            bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.borderLight, size: 4 }
        };
        const vals = [
            String(index + 1),
            worker.name,
            worker.bankShortName || worker.bankName || '-',
            worker.bankAccount || '-',
            (worker.bankAccountHolder || '-').toUpperCase(),
            formatDocxDays(totalWorkMinutes),
            formatDocxVnd(wageTotal)
        ];

        rows.push(new TableRow({
            children: vals.map((text, idx) => new TableCell({
                width: { size: colWidths[idx], type: WidthType.PERCENTAGE },
                children: [new Paragraph({
                    children: [new TextRun({
                        text,
                        bold: idx === 1 || idx === 6,
                        size: 18,
                        color: idx === 6 ? DOCX_PALETTE.teal : DOCX_PALETTE.ink
                    })],
                    alignment: hAligns[idx]
                })],
                shading: { fill: rowFill },
                verticalAlign: VerticalAlign.CENTER,
                margins: DOCX_CELL_MARGINS,
                borders: rowBorders
            })),
            height: { value: 330, rule: HeightRule.ATLEAST }
        }));
    });

    rows.push(new TableRow({
        children: [
            new TableCell({
                columnSpan: 5,
                shading: { fill: DOCX_PALETTE.tealLight },
                margins: DOCX_CELL_MARGINS,
                verticalAlign: VerticalAlign.CENTER,
                borders: {
                    top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
                    bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
                    left: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.tealLight },
                    right: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.tealLight }
                },
                children: [new Paragraph({
                    children: [new TextRun({ text: `TỔNG CỘNG (${workers.length} CÔNG NHÂN)`, bold: true, size: 18, color: DOCX_PALETTE.tealDark })],
                    alignment: AlignmentType.LEFT
                })]
            }),
            new TableCell({
                shading: { fill: DOCX_PALETTE.tealLight },
                margins: DOCX_CELL_MARGINS,
                verticalAlign: VerticalAlign.CENTER,
                borders: {
                    top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
                    bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
                    left: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.tealLight },
                    right: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.tealLight }
                },
                children: [new Paragraph({
                    children: [new TextRun({ text: `${formatDocxDays(allWorkersWorkMinutes)} công`, bold: true, size: 18, color: DOCX_PALETTE.ink })],
                    alignment: AlignmentType.CENTER
                })]
            }),
            new TableCell({
                shading: { fill: DOCX_PALETTE.tealLight },
                margins: DOCX_CELL_MARGINS,
                verticalAlign: VerticalAlign.CENTER,
                borders: {
                    top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
                    bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
                    left: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.tealLight },
                    right: { style: BorderStyle.NONE, size: 0, color: DOCX_PALETTE.tealLight }
                },
                children: [new Paragraph({
                    children: [new TextRun({ text: formatDocxVnd(allWorkersWageTotal), bold: true, size: 19, color: DOCX_PALETTE.teal })],
                    alignment: AlignmentType.RIGHT
                })]
            })
        ],
        height: { value: 420, rule: HeightRule.ATLEAST }
    }));

    return [
        ...buildCompanyHeaderDocx(`${workers.length} công nhân`),
        new Paragraph({
            children: [new TextRun({ text: 'BẢNG TỔNG HỢP THANH TOÁN TIỀN LƯƠNG', bold: true, size: 32, color: DOCX_PALETTE.ink })],
            alignment: AlignmentType.CENTER,
            spacing: { after: 60 }
        }),
        new Paragraph({
            children: [new TextRun({ text: `Kỳ lương: Từ ${dayjs(dateRange.start).format('DD/MM/YYYY')} đến ${dayjs(dateRange.end).format('DD/MM/YYYY')}`, italics: true, size: 18, color: DOCX_PALETTE.slate })],
            alignment: AlignmentType.CENTER,
            spacing: { after: 240 }
        }),
        new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }),
        new Paragraph({ text: '', spacing: { before: 220 } }),
        new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: {
                top: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
                bottom: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
                left: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 },
                right: { style: BorderStyle.SINGLE, color: DOCX_PALETTE.tealBorder, size: 6 }
            },
            rows: [
                new TableRow({
                    children: [
                        new TableCell({
                            shading: { fill: DOCX_PALETTE.tealLight },
                            margins: DOCX_CARD_MARGINS,
                            children: [
                                new Paragraph({
                                    children: [
                                        new TextRun({ text: 'TỔNG CHI LƯƠNG TOÀN KỲ: ', bold: true, size: 20, color: DOCX_PALETTE.tealDark }),
                                        new TextRun({ text: formatDocxVnd(allWorkersWageTotal), bold: true, size: 28, color: DOCX_PALETTE.teal })
                                    ],
                                    alignment: AlignmentType.RIGHT
                                })
                            ]
                        })
                    ]
                })
            ]
        }),
        new Paragraph({ text: '', spacing: { before: 300 } }),
        new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: DOCX_NO_BORDERS,
            rows: [
                new TableRow({
                    children: [
                        new TableCell({
                            width: { size: 50, type: WidthType.PERCENTAGE },
                            children: [
                                new Paragraph({ children: [new TextRun({ text: 'NGƯỜI LẬP BẢNG', bold: true, size: 19, color: DOCX_PALETTE.ink })], alignment: AlignmentType.CENTER }),
                                new Paragraph({ children: [new TextRun({ text: '(Ký và ghi rõ họ tên)', italics: true, size: 16, color: DOCX_PALETTE.muted })], alignment: AlignmentType.CENTER, spacing: { before: 30 } })
                            ]
                        }),
                        new TableCell({
                            width: { size: 50, type: WidthType.PERCENTAGE },
                            children: [
                                new Paragraph({ children: [new TextRun({ text: 'DUYỆT CHI', bold: true, size: 19, color: DOCX_PALETTE.ink })], alignment: AlignmentType.CENTER }),
                                new Paragraph({ children: [new TextRun({ text: '(Ký xác nhận)', italics: true, size: 16, color: DOCX_PALETTE.muted })], alignment: AlignmentType.CENTER, spacing: { before: 30 } })
                            ]
                        })
                    ]
                })
            ]
        })
    ];
}

async function buildWorkersReportDocx(workers, dateRange, attendance) {
    const summaryChildren = buildWorkersSummaryChildren(workers, dateRange, attendance);
    const workerChildren = [];
    for (const worker of workers) {
        const children = await buildWorkerReportChildren(worker, dateRange, attendance, {
            pageBreakBefore: true
        });
        workerChildren.push(...children);
    }

    const doc = new Document({
        styles: { default: { document: { run: { font: 'Segoe UI', size: 19 } } } },
        sections: [{ properties: { page: DOCX_PAGE_PROPS }, children: [...summaryChildren, ...workerChildren] }]
    });

    return await Packer.toBuffer(doc);
}

function parseWorkerIds(workerIds) {
    if (!workerIds || workerIds === 'all') return null;
    return String(workerIds)
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
}

function getWorkersByIds(workers, workerIds) {
    const ids = parseWorkerIds(workerIds);
    if (!ids) return workers;

    const selected = workers.filter((worker) => ids.includes(String(worker.id)));
    if (!selected.length) throw new Error('No workers selected');
    return selected;
}

function getSafeSheetName(worker, index) {
    const baseName = String(worker.name || `Worker ${index + 1}`)
        .replace(/[\\/?*[\]:]/g, ' ')
        .trim()
        .slice(0, 25);
    return `${index + 1}-${baseName || 'Worker'}`.slice(0, 31);
}

function calculateWorkerReportTotals(worker, dateRange, attendance) {
    let current = dayjs(dateRange.start);
    const end = dayjs(dateRange.end);
    let totalWorkMinutes = 0;
    let wageTotal = 0;

    while (current.isBefore(end) || current.isSame(end)) {
        const attendanceDay = attendance.find((item) => item.date === current.format('YYYY-MM-DD'));
        const record = attendanceDay?.records.find((item) => String(item.workerId) === String(worker.id));
        const dailyRate = Number(record?.dailyRate || 0);
        const mins = getWorkMinutes(record);

        if (mins > 0) {
            totalWorkMinutes += mins;
            wageTotal += calculateDailyWage(dailyRate, mins);
        }

        current = current.add(1, 'day');
    }

    const workTotal = Math.round((totalWorkMinutes / STANDARD_WORK_MINUTES) * 100) / 100;
    return { workTotal, totalWorkMinutes, wageTotal };
}

function addWorkersSummarySheet(workbook, workers, dateRange, attendance) {
    const sheet = workbook.addWorksheet('Tổng hợp');
    sheet.addRow(['STT', 'HỌ VÀ TÊN', 'NGÂN HÀNG', 'SỐ TÀI KHOẢN', 'TÊN THỤ HƯỞNG', 'TỔNG SỐ CÔNG', 'TỔNG LƯƠNG']);

    let allWorkersWorkTotal = 0;
    let allWorkersWageTotal = 0;
    workers.forEach((worker, index) => {
        const { workTotal, wageTotal } = calculateWorkerReportTotals(worker, dateRange, attendance);
        allWorkersWorkTotal += workTotal;
        allWorkersWageTotal += wageTotal;
        sheet.addRow([
            index + 1,
            worker.name,
            worker.bankShortName || worker.bankName || '-',
            worker.bankAccount || '-',
            (worker.bankAccountHolder || '-').toUpperCase(),
            workTotal,
            wageTotal
        ]);
    });

    sheet.addRow([]);
    sheet.addRow(['TỔNG CỘNG', '', '', '', '', allWorkersWorkTotal, allWorkersWageTotal]);
    sheet.getColumn(1).width = 8;
    sheet.getColumn(2).width = 28;
    sheet.getColumn(3).width = 18;
    sheet.getColumn(4).width = 20;
    sheet.getColumn(5).width = 26;
    sheet.getColumn(6).width = 16;
    sheet.getColumn(7).width = 22;
    sheet.getColumn(7).numFmt = '#,##0"đ"';
    sheet.getRow(1).font = { bold: true };
    sheet.getRow(sheet.rowCount).font = { bold: true };
}

async function addWorkerReportSheet(workbook, worker, dateRange, attendance, index) {
    const sheet = workbook.addWorksheet(getSafeSheetName(worker, index));
    sheet.addRow(['THỨ / NGÀY', 'ĐỊA ĐIỂM', 'TRẠNG THÁI', 'LƯƠNG NGÀY', 'TIỀN CÔNG', 'GHI CHÚ']);

    let current = dayjs(dateRange.start);
    const end = dayjs(dateRange.end);
    let totalWorkMinutes = 0;
    let wageTotal = 0;

    while(current.isBefore(end) || current.isSame(end)) {
        const dateStr = current.format('YYYY-MM-DD');
        const att = attendance.find(a => a.date === dateStr);
        const rec = att?.records.find(r => String(r.workerId) === String(worker.id));
        let status = '-';
        const rate = Number(rec?.dailyRate || 0);
        const mins = getWorkMinutes(rec);
        let wage = 0;
        if(rec?.status === 'Full') { status = `CÔNG (${formatWorkDuration(mins)})`; totalWorkMinutes += mins; wage = calculateDailyWage(rate, mins); }
        else if(rec?.status === 'Half') { status = `1/2 CÔNG (${formatWorkDuration(mins)})`; totalWorkMinutes += mins; wage = calculateDailyWage(rate, mins); }
        else if(rec?.status === 'Hourly') { status = formatWorkDuration(mins); totalWorkMinutes += mins; wage = calculateDailyWage(rate, mins); }
        else if(rec?.status === 'Absent') { status = 'NGHỈ'; }
        else if(rec?.status === 'Travel') { status = 'DI CHUYỂN'; }
        else if(rec?.status === 'Holiday') { status = 'NGHỈ LỄ'; }
        else if(rec?.status === 'Leave') { status = 'PHÉP'; }
        
        wageTotal += wage;
        
        sheet.addRow([
            current.format('DD/MM/YYYY'),
            rec?.location || '-',
            status,
            rate > 0 ? rate : '-',
            wage > 0 ? wage : '-',
            rec?.note || '-'
        ]);
        current = current.add(1, 'day');
    }

    const total = Math.round((totalWorkMinutes / STANDARD_WORK_MINUTES) * 100) / 100;
    const netSalary = wageTotal;

    sheet.addRow([]);
    sheet.addRow(['TỔNG CỘNG', '', total, 'Tổng lương:', wageTotal, '']);
    sheet.addRow(['THỰC NHẬN', '', '', '', netSalary, '']);
    sheet.columns.forEach((column) => {
        column.width = 18;
    });

    // Thông tin thanh toán lương
    sheet.addRow([]);
    const paymentHeaderRow = sheet.addRow(['THÔNG TIN CHUYỂN KHOẢN LƯƠNG (VIETQR)']);
    paymentHeaderRow.font = { bold: true, color: { argb: 'FF1E3A8A' } };

    const bankDisplay = worker.bankShortName
        ? `${worker.bankShortName} - ${worker.bankName || ''}`
        : (worker.bankName || 'Chưa cập nhật');
    sheet.addRow(['Ngân hàng:', bankDisplay]);
    sheet.addRow(['Số tài khoản (STK):', worker.bankAccount || 'Chưa cập nhật']);
    sheet.addRow(['Người thụ hưởng:', (worker.bankAccountHolder || '-').toUpperCase()]);
    sheet.addRow(['Số tiền chuyển:', netSalary]);
    sheet.addRow(['Nội dung CK:', '']);
    sheet.addRow([]);
    sheet.addRow([]);
    sheet.addRow([]);
    sheet.addRow([]);
    sheet.addRow([]);

    if (worker.bankAccount && (worker.bankBin || worker.bankShortName || worker.bankName)) {
        try {
            const qrBuffer = await getVietQRImageBuffer({
                bin: worker.bankBin,
                accountNumber: worker.bankAccount,
                amount: 0,
                memo: '',
                accountName: worker.bankAccountHolder || '',
                bankCode: worker.bankShortName || worker.bankCode
            });
            if (qrBuffer) {
                const imageId = workbook.addImage({
                    buffer: qrBuffer,
                    extension: 'png',
                });
                sheet.addImage(imageId, {
                    tl: { col: 3.5, row: paymentHeaderRow.number - 1 },
                    ext: { width: 220, height: 220 }
                });
            }
        } catch (e) {
            console.error('Error attaching QR image to Excel sheet:', e);
        }
    }
}

function sanitizeFilenamePart(value) {
    return String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .replace(/[^a-zA-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 60);
}

function dateRangePart(startDate, endDate) {
    return `${startDate}_den_${endDate}`;
}

function buildReportFilename(parts, extension) {
    const filename = ['Viet_Thanh', ...parts]
        .map(sanitizeFilenamePart)
        .filter(Boolean)
        .join('_');
    return `${filename}.${extension}`;
}

function setDownloadFilename(res, filename) {
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
}

const { registerZaloAttendanceRoutes } = require('./lib/zalo-attendance-routes');
const { sanitizeZaloConfigForClient } = require('./stores/zalo-attendance');
const { createRealtimeHub } = require('./lib/realtime-hub');

// Server Core
async function createServer(options = {}) {
    const app = express();
    const port = Number(options.port || process.env.ATTENDANCE_SERVER_PORT || 5005);
    const dataDir = options.dataDir || path.join(__dirname, 'data');
    const store = await createStore({ ...options, dataDir });
    const realtimeHub = createRealtimeHub();
    app.use(cors());
    app.use(bodyParser.json({ limit: '15mb' }));

    app.get('/api/events', (req, res) => realtimeHub.registerClient(req, res));
    app.get('/api/events/poll', (req, res) => realtimeHub.handleLongPoll(req, res));

    registerZaloAttendanceRoutes(app, {
        store,
        dataDir,
        uploadsDir: options.uploadsDir || (options.dataDir ? path.join(options.dataDir, 'uploads', 'attendance-photos') : path.join(__dirname, 'uploads', 'attendance-photos')),
        realtimeHub
    });

    // Banks & VietQR APIs
    const banksFilePath = path.join(__dirname, 'data', 'banks.json');
    const banksData = fs.existsSync(banksFilePath) ? JSON.parse(fs.readFileSync(banksFilePath, 'utf8')) : [];
    app.get('/api/banks', (req, res) => res.json(banksData));
    app.use('/api/bank-logos', express.static(path.join(__dirname, 'data', 'bank-logos')));
    app.get('/api/vietqr', (req, res) => {
        const { bin, accountNumber, amount, memo, accountName } = req.query;
        const url = getVietQRImageUrl({ bin, accountNumber, amount, memo, accountName });
        const emv = generateVietQREmvCo({ bin, accountNumber, amount, memo });
        res.json({ url, emv });
    });

    app.get('/api/vietqr/image', async (req, res) => {
        try {
            const { bin, bankShortName, bankName, accountNumber, amount, memo, accountName } = req.query;
            let resolvedBin = String(bin || '').trim();
            if (!resolvedBin && (bankShortName || bankName)) {
                const lookupKey = String(bankShortName || bankName).trim().toUpperCase();
                const matched = banksData.find((b) =>
                    String(b.shortName || '').trim().toUpperCase() === lookupKey
                    || String(b.short_name || '').trim().toUpperCase() === lookupKey
                    || String(b.code || '').trim().toUpperCase() === lookupKey
                    || String(b.name || '').trim().toUpperCase() === lookupKey
                );
                if (matched?.bin) resolvedBin = String(matched.bin).trim();
            }

            const buffer = await getVietQRImageBuffer({
                bin: resolvedBin,
                accountNumber: String(accountNumber || '').trim(),
                amount: Number(amount || 0),
                memo: String(memo || ''),
                accountName: String(accountName || ''),
                bankCode: String(bankShortName || '')
            });

            if (!buffer) {
                return res.status(404).end();
            }

            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'public, max-age=3600');
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            return res.send(buffer);
        } catch (err) {
            console.error('VietQR image proxy error:', err);
            return res.status(500).end();
        }
    });

    app.post('/api/bank-lookup', async (req, res) => {
        try {
            const { bin, accountNumber, workerName } = req.body;
            const result = await lookupBankAccount({ bin, accountNumber, workerName, store });
            res.json(result);
        } catch (err) {
            console.error('Bank lookup route error:', err);
            res.status(500).json({ success: false, message: err.message });
        }
    });

    app.post('/api/cas/verify', async (req, res) => {
        try {
            const { clientId, secretKey, environment } = req.body;
            const result = await verifyCasConnection({ clientId, secretKey, environment });
            res.json(result);
        } catch (err) {
            console.error('Cas verify route error:', err);
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // Workers
    app.get('/api/workers', async (req, res) => res.json(await store.getWorkers()));
    app.post('/api/workers', async (req, res) => {
        const created = await store.createWorker(req.body);
        realtimeHub.emitChange(['workers']);
        res.json(created);
    });
    app.put('/api/workers/:id', async (req, res) => {
        const updated = await store.updateWorker(req.params.id, req.body);
        realtimeHub.emitChange(['workers']);
        res.json(updated);
    });
    app.delete('/api/workers/:id', async (req, res) => {
        try {
            // Không xóa vĩnh viễn công nhân để bảo toàn lịch sử chấm công & tiền lương, chỉ chuyển sang ẩn (resigned)
            const updated = await store.updateWorker(req.params.id, { status: 'resigned' });
            if (!updated) {
                return res.status(404).json({ error: 'Worker not found' });
            }
            realtimeHub.emitChange(['workers']);
            res.json({ success: true, id: req.params.id, status: 'resigned', message: 'Worker hidden successfully' });
        } catch (err) {
            console.error('Error hiding worker:', err);
            res.status(500).json({ error: err.message });
        }
    });

    // Attendance
    app.get('/api/attendance', async (req, res) => res.json(await store.getAttendance()));
    app.post('/api/attendance', async (req, res) => {
        const result = await store.replaceAttendanceForDate(req.body.date, req.body.records);
        realtimeHub.emitChange(['attendance'], { dateStr: req.body.date });
        res.json(result);
    });
    app.post('/api/attendance/record', async (req, res) => {
        const { date, workerId, status, dailyRate, workMinutes, checkIn, checkOut, breakMinutes, position, location, note, travelCost, source, photos } = req.body;
        const result = await store.upsertAttendanceRecord(date, workerId, {
            status,
            dailyRate,
            workMinutes,
            checkIn,
            checkOut,
            breakMinutes,
            position,
            location,
            note,
            travelCost,
            source: source === 'zalo_auto' ? 'zalo_auto' : 'manual',
            ...(photos !== undefined ? { photos } : {})
        });
        realtimeHub.emitChange(['attendance'], { dateStr: date, workerId });
        res.json(result || { success: true });
    });

    // Settings
    app.get('/api/settings', async (req, res) => {
        const s = await store.getSettings();
        res.json({
            ...s,
            zaloAttendance: sanitizeZaloConfigForClient(s?.zaloAttendance)
        });
    });
    app.post('/api/settings', async (req, res) => {
        const result = await store.saveSettings(req.body);
        realtimeHub.emitChange(['settings']);
        res.json(result || { success: true });
    });
    app.get('/api/auth/status', (req, res) => res.json({ authRequired: false }));

    // Export Excel (All)
    app.get('/api/export', async (req, res) => {
        try {
            const { month, year } = req.query;
            const allWorkers = await store.getWorkers();
            const attendance = await store.getAttendance();
            
            // Filter workers: keep active workers OR workers who had attendance records in this month
            const workers = allWorkers.filter(w => {
                if (w.status !== 'resigned') return true;
                return attendance.some(att => {
                    if (!att.date.startsWith(`${year}-${String(month).padStart(2, '0')}`)) return false;
                    return att.records.some(r => String(r.workerId) === String(w.id));
                });
            });

            const workbook = new ExcelJS.Workbook();
            const sheet = workbook.addWorksheet(`Tháng ${month}-${year}`);
            sheet.addRow(['STT', 'Họ và tên', ...Array.from({ length: 31 }, (_, i) => i + 1), 'Tổng công', 'Tổng tiền công', 'Thực nhận', 'Ngân hàng', 'Số tài khoản', 'Tên thụ hưởng']);
            workers.forEach((w, idx) => {
                let totalWorkMinutes = 0;
                let wageTotal = 0;
                const rowData = [idx + 1, w.name];
                for(let d=1; d<=31; d++) {
                    const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
                    const att = attendance.find(a => a.date === dateStr);
                    const rec = att?.records.find(r => String(r.workerId) === String(w.id));
                    const mins = getWorkMinutes(rec);
                    if (mins > 0) {
                        totalWorkMinutes += mins;
                        wageTotal += calculateDailyWage(rec.dailyRate, mins);
                        rowData.push(Math.round((mins / STANDARD_WORK_MINUTES) * 100) / 100);
                    }
                    else if (rec?.status === 'Absent' || rec?.status === 'Leave' || rec?.status === 'Travel' || rec?.status === 'Holiday') {
                        rowData.push(0);
                    }
                    else rowData.push('');
                }
                const total = Math.round((totalWorkMinutes / STANDARD_WORK_MINUTES) * 100) / 100;
                rowData.push(total);
                rowData.push(wageTotal);
                rowData.push(wageTotal);
                rowData.push(w.bankShortName || w.bankName || '');
                rowData.push(w.bankAccount || '');
                rowData.push(w.bankAccountHolder || '');
                sheet.addRow(rowData);
            });
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            setDownloadFilename(res, buildReportFilename(['Bang_Cong_Thang', month, year], 'xlsx'));
            await workbook.xlsx.write(res);
            res.end();
        } catch (e) { console.error('Excel Export Error:', e); res.status(500).send(e.message); }
    });

    // Export Excel (Individual)
    app.get('/api/export/worker', async (req, res) => {
        try {
            const { workerId, startDate, endDate } = req.query;
            if (!workerId) return res.status(400).send('Worker ID is required');
            const workers = await store.getWorkers();
            const worker = workers.find(w => String(w.id) === String(workerId));
            if (!worker) return res.status(404).send('Worker not found');
            const attendance = await store.getAttendance();
            const workbook = new ExcelJS.Workbook();
            
            await addWorkerReportSheet(workbook, worker, { start: startDate, end: endDate }, attendance, 0);

            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            setDownloadFilename(res, buildReportFilename(['Bao_Cao_Ca_Nhan', worker.name, dateRangePart(startDate, endDate)], 'xlsx'));
            await workbook.xlsx.write(res);
            res.end();
        } catch (e) { console.error('Individual Excel Export Error:', e); res.status(500).send(e.message); }
    });

    // Export Excel (Multiple workers)
    app.get('/api/export/workers', async (req, res) => {
        try {
            const { workerIds, startDate, endDate } = req.query;
            const workers = getWorkersByIds(await store.getWorkers(), workerIds);
            const attendance = await store.getAttendance();
            const workbook = new ExcelJS.Workbook();

            addWorkersSummarySheet(workbook, workers, { start: startDate, end: endDate }, attendance);
            for (let index = 0; index < workers.length; index++) {
                await addWorkerReportSheet(workbook, workers[index], { start: startDate, end: endDate }, attendance, index);
            }

            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            setDownloadFilename(res, buildReportFilename(['Bao_Cao_Nhieu_Nguoi', dateRangePart(startDate, endDate)], 'xlsx'));
            await workbook.xlsx.write(res);
            res.end();
        } catch (e) { console.error('Multiple Excel Export Error:', e); res.status(500).send(e.message); }
    });

    // Export Word
    app.get('/api/export/worker/docx', async (req, res) => {
        try {
            const { workerId, startDate, endDate } = req.query;
            const workers = await store.getWorkers();
            const worker = workers.find(w => String(w.id) === String(workerId));
            const attendance = await store.getAttendance();
            const buffer = await buildWorkerReportDocx(worker, { start: startDate, end: endDate }, attendance);
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
            setDownloadFilename(res, buildReportFilename(['Bao_Cao_Ca_Nhan', worker?.name, dateRangePart(startDate, endDate)], 'docx'));
            res.end(buffer, 'binary');
        } catch (e) { console.error('DOCX Export Error:', e); res.status(500).send(e.message); }
    });

    // Export Word (Multiple workers, one page per worker)
    app.get('/api/export/workers/docx', async (req, res) => {
        try {
            const { workerIds, startDate, endDate } = req.query;
            const workers = getWorkersByIds(await store.getWorkers(), workerIds);
            const attendance = await store.getAttendance();
            const buffer = await buildWorkersReportDocx(workers, { start: startDate, end: endDate }, attendance);
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
            setDownloadFilename(res, buildReportFilename(['Bao_Cao_Nhieu_Nguoi', dateRangePart(startDate, endDate)], 'docx'));
            res.end(buffer, 'binary');
        } catch (e) { console.error('Multiple DOCX Export Error:', e); res.status(500).send(e.message); }
    });

    // Serve static client dist if available
    const clientDist = path.join(__dirname, '..', 'client', 'dist');
    if (fs.existsSync(clientDist)) {
        app.use(express.static(clientDist, {
            setHeaders: (res, filePath) => {
                if (filePath.endsWith('.html')) {
                    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
                    res.setHeader('Pragma', 'no-cache');
                    res.setHeader('Expires', '0');
                }
            }
        }));
        app.get('*', (req, res, next) => {
            if (req.path.startsWith('/api')) return next();
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
            res.sendFile(path.join(clientDist, 'index.html'));
        });
    }

    return { app, port };
}

async function startServer(options = {}) {
    const { app, port } = await createServer(options);
    return new Promise((resolve, reject) => {
        const server = app.listen(port, '0.0.0.0', () => {
            console.log(`Server started on ${port}`);
            resolve(server);
        });
        server.on('error', (err) => {
            reject(err);
        });
    });
}

module.exports = { createServer, startServer };
if (require.main === module) {
    startServer().catch(err => {
        if (err.code === 'EADDRINUSE') {
            const p = process.env.ATTENDANCE_SERVER_PORT || 5005;
            console.log(`[INFO] Server is already active on port ${p} (running via PM2 / background service).`);
        } else {
            console.error('Server startup error:', err);
            process.exit(1);
        }
    });
}
