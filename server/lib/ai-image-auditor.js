const fs = require('fs');
const path = require('path');

const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const DEFAULT_OPENROUTER_MODEL = 'openrouter/free';
const OPENROUTER_VISION_FALLBACKS = [
    'particle-ai/particle-1:free',
    'google/gemma-4-26b-a4b-it:free',
    'google/gemma-4-31b-it:free',
    'openrouter/free'
];

const AI_MARKER_RULES = [
    { token: 'synthid', label: 'Google SynthID AI watermark' },
    { token: 'c2pa', label: 'C2PA Content Credentials' },
    { token: 'trainedalgorithmicmedia', label: 'C2PA AI-generated tag' },
    { token: 'midjourney', label: 'Midjourney' },
    { token: 'stable diffusion', label: 'Stable Diffusion' },
    { token: 'dall-e', label: 'DALL-E' },
    { token: 'openai', label: 'OpenAI' },
    { token: 'imagen', label: 'Google Imagen' },
    { token: 'ai generated', label: 'AI generated metadata' },
    { token: 'aigenerated', label: 'AI generated metadata' },
    { token: 'remini', label: 'Remini AI' }
];

const EDIT_SOFTWARE_RULES = [
    { token: 'adobe photoshop', label: 'Adobe Photoshop' },
    { token: 'photoshop', label: 'Photoshop' },
    { token: 'lightroom', label: 'Lightroom' },
    { token: 'picsart', label: 'PicsArt' },
    { token: 'snapseed', label: 'Snapseed' },
    { token: 'gimp', label: 'GIMP' },
    { token: 'canva', label: 'Canva' },
    { token: 'capcut', label: 'CapCut' },
    { token: 'meitu', label: 'Meitu' },
    { token: 'facetune', label: 'Facetune' },
    { token: 'pixelmator', label: 'Pixelmator' },
    { token: 'affinity photo', label: 'Affinity Photo' },
    { token: 'pixlr', label: 'Pixlr' }
];

function mimeFromExt(ext = 'jpg') {
    const clean = String(ext || 'jpg').toLowerCase().replace(/^\./, '');
    if (clean === 'png') return 'image/png';
    if (clean === 'webp') return 'image/webp';
    return 'image/jpeg';
}

function detectAiProvider(apiKey = '', preferredProvider = 'auto') {
    const cleanKey = String(apiKey || '').trim();
    if (cleanKey.startsWith('sk-or-')) return 'openrouter';
    if (cleanKey.startsWith('AIza')) return 'gemini';
    if (preferredProvider === 'openrouter' || preferredProvider === 'gemini') {
        return preferredProvider;
    }
    if (cleanKey) return 'gemini';
    return 'auto';
}

function resolveAiCredentials(config = {}) {
    const fromCfg = String(config?.aiApiKey || config?.geminiApiKey || '').trim();
    const fromEnvOr = String(process.env.OPENROUTER_API_KEY || '').trim();
    const fromEnvGm = String(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();

    const apiKey = fromCfg || fromEnvOr || fromEnvGm;
    const provider = detectAiProvider(apiKey, config?.aiProvider);
    const source = fromCfg ? 'settings' : (fromEnvOr || fromEnvGm ? 'env' : 'none');

    let model = String(config?.aiAuditModel || '').trim();
    if (provider === 'openrouter') {
        if (!model || !model.includes('/')) {
            model = DEFAULT_OPENROUTER_MODEL;
        }
    } else if (!model || model.includes('/')) {
        model = DEFAULT_GEMINI_MODEL;
    }

    return { apiKey, provider, source, model };
}

function resolveGeminiApiKey(config = {}) {
    return resolveAiCredentials(config).apiKey;
}

function getGeminiKeyMeta(config = {}) {
    const { apiKey, provider, source } = resolveAiCredentials(config);
    const masked = apiKey
        ? (apiKey.length <= 8 ? '••••' : `${apiKey.slice(0, 5)}••••${apiKey.slice(-4)}`)
        : '';
    return {
        hasGeminiApiKey: Boolean(apiKey),
        geminiApiKeyMasked: masked,
        geminiKeySource: source,
        aiProviderResolved: provider
    };
}

function inspectImageBinarySignals(buffer, ext = 'jpg') {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return {
            suspiciousMetadata: false,
            aiMarkerHits: [],
            softwareHits: [],
            exifDateStr: '',
            exifTimeLabel: '',
            summaryVi: ''
        };
    }

    const slice = buffer.subarray(0, Math.min(buffer.length, 196 * 1024));
    const lowerText = slice.toString('latin1').toLowerCase();

    const aiMarkerHits = [];
    for (const rule of AI_MARKER_RULES) {
        if (lowerText.includes(rule.token) && !aiMarkerHits.includes(rule.label)) {
            aiMarkerHits.push(rule.label);
        }
    }

    const softwareHits = [];
    for (const rule of EDIT_SOFTWARE_RULES) {
        if (lowerText.includes(rule.token) && !softwareHits.includes(rule.label)) {
            softwareHits.push(rule.label);
        }
    }

    let exifDateStr = '';
    let exifTimeLabel = '';
    const exifMatch = /(20\d{2}):(0[1-9]|1[0-2]):(0[1-9]|[12]\d|3[01])\s+([01]\d|2[0-3]):([0-5]\d):([0-5]\d)/.exec(lowerText);
    if (exifMatch) {
        exifDateStr = `${exifMatch[1]}-${exifMatch[2]}-${exifMatch[3]}`;
        exifTimeLabel = `${exifMatch[4]}:${exifMatch[5]}`;
    }

    const suspiciousMetadata = aiMarkerHits.length > 0 || softwareHits.length > 0;
    const parts = [];
    if (aiMarkerHits.length > 0) parts.push(`Phát hiện dấu AI (${aiMarkerHits.join(', ')})`);
    if (softwareHits.length > 0) parts.push(`Phát hiện phần mềm sửa ảnh (${softwareHits.join(', ')})`);

    return {
        suspiciousMetadata,
        aiMarkerHits,
        softwareHits,
        exifDateStr,
        exifTimeLabel,
        summaryVi: parts.join('; ')
    };
}

const AUDIT_RESPONSE_SCHEMA = {
    type: 'OBJECT',
    properties: {
        verdict: { type: 'STRING', enum: ['authentic', 'suspicious', 'fake'] },
        confidence: { type: 'INTEGER' },
        isConstructionScene: { type: 'BOOLEAN' },
        tamperedTimestamp: { type: 'BOOLEAN' },
        aiEditedOrGenerated: { type: 'BOOLEAN' },
        screenRecapture: { type: 'BOOLEAN' },
        lightingTimeMismatch: { type: 'BOOLEAN' },
        reusedOrDuplicateScene: { type: 'BOOLEAN' },
        detectedDate: { type: 'STRING' },
        detectedTime: { type: 'STRING' },
        detectedApp: { type: 'STRING' },
        verifiedCodeVisible: { type: 'BOOLEAN' },
        summaryVi: { type: 'STRING' }
    },
    required: [
        'verdict',
        'confidence',
        'isConstructionScene',
        'tamperedTimestamp',
        'aiEditedOrGenerated',
        'screenRecapture',
        'lightingTimeMismatch',
        'reusedOrDuplicateScene',
        'detectedDate',
        'detectedTime',
        'detectedApp',
        'verifiedCodeVisible',
        'summaryVi'
    ]
};

function sanitizeDetectedDate(val) {
    const m = /^(20\d{2})[-/](0[1-9]|1[0-2])[-/](0[1-9]|[12]\d|3[01])$/.exec(String(val || '').trim());
    return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

function sanitizeDetectedTime(val) {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(val || '').trim());
    return m ? `${String(Number(m[1])).padStart(2, '0')}:${m[2]}` : '';
}

function extractJsonObject(rawText = '') {
    const clean = String(rawText || '').trim();
    if (!clean) return {};
    try {
        return JSON.parse(clean);
    } catch {
        const stripped = clean
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();
        try {
            return JSON.parse(stripped);
        } catch {
            const firstBrace = stripped.indexOf('{');
            const lastBrace = stripped.lastIndexOf('}');
            if (firstBrace >= 0 && lastBrace > firstBrace) {
                return JSON.parse(stripped.slice(firstBrace, lastBrace + 1));
            }
            throw new Error('Không phân tích được JSON kết quả từ AI');
        }
    }
}

async function callGeminiGenerateContent({ apiKey, model, contents, maxOutputTokens = 650, responseSchema = null, timeoutMs = 20000 }) {
    const safeModel = String(model || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:generateContent`;

    const generationConfig = {
        temperature: 0.1,
        maxOutputTokens
    };
    if (responseSchema) {
        generationConfig.responseMimeType = 'application/json';
        generationConfig.responseSchema = responseSchema;
    }

    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': String(apiKey).trim()
        },
        body: JSON.stringify({
            contents,
            generationConfig
        }),
        signal: AbortSignal.timeout(timeoutMs)
    });

    const rawBody = await response.text();
    let parsedBody = {};
    try {
        parsedBody = JSON.parse(rawBody || '{}');
    } catch {
        parsedBody = {};
    }

    if (!response.ok) {
        const msg = parsedBody?.error?.message || `HTTP ${response.status}`;
        throw new Error(msg);
    }

    const candidateText = parsedBody?.candidates?.[0]?.content?.parts
        ?.map((p) => p?.text || '')
        .join('')
        .trim() || '';

    return {
        model: safeModel,
        text: candidateText,
        raw: parsedBody
    };
}

async function callOpenRouterChat({ apiKey, model, contentParts, maxTokens = 900, timeoutMs = 25000 }) {
    const requested = String(model || '').trim();
    const isAutoRouter = !requested || requested === 'auto' || requested === 'openrouter/free';
    const candidateModels = Array.from(
        new Set(
            (isAutoRouter
                ? OPENROUTER_VISION_FALLBACKS
                : [requested, ...OPENROUTER_VISION_FALLBACKS]
            )
                .map((m) => String(m || '').trim())
                .filter((m) => m && m.includes('/'))
        )
    );
    if (candidateModels.length === 0) {
        candidateModels.push(...OPENROUTER_VISION_FALLBACKS);
    }

    const errors = [];
    let lastWasRateLimit = false;
    const deadlineAt = Date.now() + Math.max(timeoutMs, 35000);
    for (let idx = 0; idx < candidateModels.length; idx += 1) {
        if (idx > 0 && (lastWasRateLimit || candidateModels[idx] === 'openrouter/free')) {
            await new Promise((r) => setTimeout(r, lastWasRateLimit ? 1200 : 800));
        }
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs < 3500) break;
        const candidate = candidateModels[idx];
        const attemptTimeoutMs = candidateModels.length > 1
            ? Math.min(remainingMs, 14000)
            : Math.min(remainingMs, timeoutMs);
        lastWasRateLimit = false;
        try {
            const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${String(apiKey).trim()}`,
                    'HTTP-Referer': 'https://vithacons.local',
                    'X-Title': 'Viet Thanh Attendance Guard'
                },
                body: JSON.stringify({
                    model: candidate,
                    messages: [{ role: 'user', content: contentParts }],
                    temperature: 0.1,
                    max_tokens: maxTokens,
                    reasoning: { effort: 'none' }
                }),
                signal: AbortSignal.timeout(attemptTimeoutMs)
            });

            const rawBody = await response.text();
            let parsedBody = {};
            try {
                parsedBody = JSON.parse(rawBody || '{}');
            } catch {
                parsedBody = {};
            }

            if (!response.ok) {
                const msg = parsedBody?.error?.message || `HTTP ${response.status}`;
                errors.push(`${candidate}(${response.status}): ${msg}`);
                if (response.status === 401 || response.status === 403) {
                    throw new Error(`${candidate}: ${msg}`);
                }
                if (response.status === 429 || response.status === 503) {
                    lastWasRateLimit = true;
                }
                continue;
            }

            const choice = parsedBody?.choices?.[0]?.message;
            let text = '';
            if (typeof choice?.content === 'string') {
                text = choice.content.trim();
            } else if (Array.isArray(choice?.content)) {
                text = choice.content.map((c) => c?.text || '').join('').trim();
            }

            if (!text) {
                errors.push(`${candidate}: Phản hồi rỗng`);
                continue;
            }

            return {
                model: parsedBody?.model || candidate,
                text,
                raw: parsedBody
            };
        } catch (err) {
            errors.push(`${candidate}: ${err.message}`);
            if (String(err.message || '').includes('401') || String(err.message || '').includes('403')) {
                throw err;
            }
        }
    }

    throw new Error(errors.join(' | ').slice(0, 260) || 'Không gọi được OpenRouter Vision API');
}

async function testGeminiApiKey({ apiKey, model = '', provider = 'auto' }) {
    const cleanKey = String(apiKey || '').trim();
    if (!cleanKey) {
        return { ok: false, error: 'Chưa nhập API Key.' };
    }
    const resolvedProvider = detectAiProvider(cleanKey, provider);

    try {
        if (resolvedProvider === 'openrouter') {
            const targetModel = (model && model.includes('/')) ? model : DEFAULT_OPENROUTER_MODEL;
            const res = await callOpenRouterChat({
                apiKey: cleanKey,
                model: targetModel,
                contentParts: [{ type: 'text', text: 'Reply JSON {"ok":true} only.' }],
                maxTokens: 300,
                timeoutMs: 15000
            });
            return { ok: true, provider: 'openrouter', model: res.model, sample: res.text.slice(0, 60) };
        }

        const targetModel = (model && !model.includes('/')) ? model : DEFAULT_GEMINI_MODEL;
        const res = await callGeminiGenerateContent({
            apiKey: cleanKey,
            model: targetModel,
            contents: [{ role: 'user', parts: [{ text: 'Reply JSON {"ok":true} only.' }] }],
            maxOutputTokens: 32,
            timeoutMs: 12000
        });
        return { ok: true, provider: 'gemini', model: res.model, sample: res.text.slice(0, 60) };
    } catch (err) {
        return {
            ok: false,
            provider: resolvedProvider,
            model: model || (resolvedProvider === 'openrouter' ? DEFAULT_OPENROUTER_MODEL : DEFAULT_GEMINI_MODEL),
            error: err.message || 'Không kết nối được AI API'
        };
    }
}

function buildAuditPromptLines({ workerName, sendDateStr, sendTimeLabel, watermark, strictJsonOnly = false }) {
    const lines = [
        'Kiểm định ảnh chấm công công trình (Việt Nam UTC+7).',
        `Thợ: ${workerName || 'Chưa rõ'} | Zalo gửi: ${sendDateStr || ''} ${sendTimeLabel || ''} | OCR: ${watermark?.watermarkDateStr || ''} ${watermark?.watermarkTimeLabel || ''}.`,
        'Soi ẢNH CHÍNH theo 5 dấu hiệu:',
        '1) tamperedTimestamp: số giờ/ngày/Timemark bị ghép đè, lệch font/nền, sai thứ-ngày.',
        '2) aiEditedOrGenerated: dấu hiệu AI tạo/sửa ảnh, biến dạng vật liệu/tay/chữ.',
        '3) screenRecapture: chụp lại từ màn hình ĐT/máy tính khác (sọc moiré, viền máy, phản chiếu).',
        '4) lightingTimeMismatch: cảnh ngoài trời sáng/tối mâu thuẫn giờ ghi/gửi.',
        '5) reusedOrDuplicateScene: giống hệt ảnh tham chiếu trước đó cùng ngày chỉ đổi giờ.',
        'Ngoài ra: isConstructionScene=true CHỈ KHI ảnh chụp rõ công trình thi công, nhà xưởng, kết cấu thép, vật liệu xây dựng/thép/gạch/xi măng hoặc thợ đang thao tác; isConstructionScene=false nếu là trạm xăng, đang chạy xe/đầu xe trên đường, quán cà phê/ăn uống, nhà ở sinh hoạt, selfie cá nhân hoặc không liên quan công trình. Lưu ý ảnh nén JPEG nhẹ từ Zalo là bình thường -> đừng kết luận fake oan nếu là công trình thật.',
        'Đọc lại ngày (YYYY-MM-DD) & giờ (HH:mm) từ watermark vào detectedDate/detectedTime.',
        'verdict="authentic" nếu hợp lệ; "suspicious" nếu nghi vấn; "fake" nếu giả/AI sửa/chụp lại màn hình/không liên quan công việc. summaryVi: 1 câu tiếng Việt ngắn gọn (<140 ký tự).'
    ];

    if (strictJsonOnly) {
        lines.push(
            'CHỈ TRẢ VỀ DUY NHẤT 1 JSON OBJECT (không giải thích ngoài JSON):',
            '{"verdict":"authentic|suspicious|fake","confidence":0-100,"isConstructionScene":true/false,"tamperedTimestamp":true/false,"aiEditedOrGenerated":true/false,"screenRecapture":true/false,"lightingTimeMismatch":true/false,"reusedOrDuplicateScene":true/false,"detectedDate":"","detectedTime":"","detectedApp":"","verifiedCodeVisible":true/false,"summaryVi":""}'
        );
    }

    return lines.join('\n');
}

function normalizeAuditResponse(parsed = {}, provider, model) {
    const isConstructionScene = Boolean(parsed.isConstructionScene);
    const rawVerdict = ['authentic', 'suspicious', 'fake'].includes(parsed.verdict)
        ? parsed.verdict
        : 'authentic';
    const verdict = !isConstructionScene && rawVerdict === 'authentic' ? 'suspicious' : rawVerdict;
    const rawConfidence = Math.max(0, Math.min(100, Math.round(Number(parsed.confidence || 0))));
    const confidence = !isConstructionScene ? Math.max(rawConfidence, 75) : rawConfidence;

    const signals = [];
    if (parsed.tamperedTimestamp) signals.push('tampered_timestamp');
    if (parsed.aiEditedOrGenerated) signals.push('ai_edited_or_generated');
    if (parsed.screenRecapture) signals.push('screen_recapture');
    if (parsed.lightingTimeMismatch) signals.push('lighting_time_mismatch');
    if (parsed.reusedOrDuplicateScene) signals.push('reused_or_duplicate_scene');

    return {
        audited: true,
        provider,
        model,
        auditedAt: new Date().toISOString(),
        verdict,
        confidence,
        isConstructionScene,
        tamperedTimestamp: Boolean(parsed.tamperedTimestamp),
        aiEditedOrGenerated: Boolean(parsed.aiEditedOrGenerated),
        screenRecapture: Boolean(parsed.screenRecapture),
        lightingTimeMismatch: Boolean(parsed.lightingTimeMismatch),
        reusedOrDuplicateScene: Boolean(parsed.reusedOrDuplicateScene),
        signals,
        detectedDate: sanitizeDetectedDate(parsed.detectedDate),
        detectedTime: sanitizeDetectedTime(parsed.detectedTime),
        detectedApp: String(parsed.detectedApp || '').trim().slice(0, 40),
        verifiedCodeVisible: Boolean(parsed.verifiedCodeVisible),
        summaryVi: String(parsed.summaryVi || '').trim().slice(0, 220) || (
            verdict === 'authentic' ? 'Ảnh hợp lệ.' : 'Phát hiện dấu hiệu bất thường cần duyệt lại.'
        )
    };
}

async function auditAttendancePhotoWithGemini({
    buffer,
    ext = 'jpg',
    apiKey,
    provider = 'auto',
    model = '',
    workerName = '',
    sendDateStr = '',
    sendTimeLabel = '',
    watermark = {},
    previousPhotos = [],
    timeoutMs = 25000
}) {
    const cleanKey = String(apiKey || '').trim();
    if (!cleanKey) {
        return {
            audited: false,
            verdict: 'unscanned',
            reason: 'missing_api_key',
            confidence: 0,
            summaryVi: 'Chưa cấu hình AI API Key.'
        };
    }

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return {
            audited: false,
            verdict: 'error',
            reason: 'empty_buffer',
            confidence: 0,
            summaryVi: 'Dữ liệu ảnh trống.'
        };
    }

    const resolvedProvider = detectAiProvider(cleanKey, provider);
    const refList = Array.isArray(previousPhotos) ? previousPhotos.slice(0, 1) : [];

    try {
        if (resolvedProvider === 'openrouter') {
            const targetModel = (model && model.includes('/')) ? model : DEFAULT_OPENROUTER_MODEL;
            const contentParts = [
                {
                    type: 'text',
                    text: buildAuditPromptLines({ workerName, sendDateStr, sendTimeLabel, watermark, strictJsonOnly: true })
                },
                {
                    type: 'image_url',
                    image_url: {
                        url: `data:${mimeFromExt(ext)};base64,${buffer.toString('base64')}`
                    }
                }
            ];

            for (const ref of refList) {
                try {
                    if (!ref?.filePath || !fs.existsSync(ref.filePath)) continue;
                    const refBuf = fs.readFileSync(ref.filePath);
                    if (!refBuf.length || refBuf.length > 5 * 1024 * 1024) continue;
                    const refExt = path.extname(ref.filePath).replace('.', '') || 'jpg';
                    contentParts.push({
                        type: 'text',
                        text: `ẢNH THAM CHIẾU TRƯỚC ĐÓ CÙNG NGÀY (${ref.session === 'morning' ? 'Sáng' : 'Chiều'} ${ref.timeLabel || ''}): hãy đối chiếu để kiểm tra reusedOrDuplicateScene.`
                    });
                    contentParts.push({
                        type: 'image_url',
                        image_url: {
                            url: `data:${mimeFromExt(refExt)};base64,${refBuf.toString('base64')}`
                        }
                    });
                } catch {
                    // ignore optional reference errors
                }
            }

            const res = await callOpenRouterChat({
                apiKey: cleanKey,
                model: targetModel,
                contentParts,
                maxTokens: 900,
                timeoutMs
            });
            const parsed = extractJsonObject(res.text);
            return normalizeAuditResponse(parsed, 'openrouter', res.model);
        }

        const targetModel = (model && !model.includes('/')) ? model : DEFAULT_GEMINI_MODEL;
        const parts = [
            { text: buildAuditPromptLines({ workerName, sendDateStr, sendTimeLabel, watermark, strictJsonOnly: false }) },
            {
                inline_data: {
                    mime_type: mimeFromExt(ext),
                    data: buffer.toString('base64')
                }
            }
        ];

        for (const ref of refList) {
            try {
                if (!ref?.filePath || !fs.existsSync(ref.filePath)) continue;
                const refBuf = fs.readFileSync(ref.filePath);
                if (!refBuf.length || refBuf.length > 5 * 1024 * 1024) continue;
                const refExt = path.extname(ref.filePath).replace('.', '') || 'jpg';
                parts.push({
                    text: `ẢNH THAM CHIẾU TRƯỚC ĐÓ CÙNG NGÀY (${ref.session === 'morning' ? 'Sáng' : 'Chiều'} ${ref.timeLabel || ''}): hãy đối chiếu để kiểm tra reusedOrDuplicateScene.`
                });
                parts.push({
                    inline_data: {
                        mime_type: mimeFromExt(refExt),
                        data: refBuf.toString('base64')
                    }
                });
            } catch {
                // ignore optional reference errors
            }
        }

        const res = await callGeminiGenerateContent({
            apiKey: cleanKey,
            model: targetModel,
            contents: [{ role: 'user', parts }],
            maxOutputTokens: 700,
            responseSchema: AUDIT_RESPONSE_SCHEMA,
            timeoutMs
        });
        const parsed = extractJsonObject(res.text);
        return normalizeAuditResponse(parsed, 'gemini', res.model);
    } catch (err) {
        console.error('AI Vision audit error:', err.message);
        return {
            audited: false,
            provider: resolvedProvider,
            verdict: 'error',
            reason: 'api_error',
            error: err.message,
            confidence: 0,
            summaryVi: `Không gọi được AI Vision: ${err.message}`
        };
    }
}

module.exports = {
    DEFAULT_GEMINI_MODEL,
    DEFAULT_OPENROUTER_MODEL,
    OPENROUTER_VISION_FALLBACKS,
    detectAiProvider,
    resolveAiCredentials,
    resolveGeminiApiKey,
    getGeminiKeyMeta,
    inspectImageBinarySignals,
    testGeminiApiKey,
    auditAttendancePhotoWithGemini
};
