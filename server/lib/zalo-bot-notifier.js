const fs = require('fs');
const path = require('path');
const https = require('https');

const DEFAULT_BOT_DIR = process.env.ZALO_BOT_DIR || 'C:\\Bots\\zalo-bot-vithacons';
const SAFE_TEST_CHAT_ID = 'zgr-217b45939efd77a32eec';
const REAL_PRODUCTION_CHAT_ID = 'zgr-1613d5644508ac56f519';

function parseEnvFile(filePath) {
    if (!fs.existsSync(filePath)) return {};
    const out = {};
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        out[key] = val;
    }
    return out;
}

function resolveBotCredentials(mode = 'test') {
    const isProduction = mode === 'production';
    const envFilename = isProduction ? '.env.production' : '.env.development';
    const fileEnv = parseEnvFile(path.join(DEFAULT_BOT_DIR, envFilename));

    const botToken = process.env.ZALO_BOT_TOKEN || fileEnv.ZALO_BOT_TOKEN || '';
    const rawChatId = isProduction
        ? (process.env.ZALO_PROD_CHAT_ID || fileEnv.ZALO_CHAT_ID || REAL_PRODUCTION_CHAT_ID)
        : (process.env.ZALO_TEST_CHAT_ID || fileEnv.ZALO_CHAT_ID || SAFE_TEST_CHAT_ID);

    return {
        botToken: String(botToken).trim(),
        chatId: String(rawChatId).trim(),
        isProduction
    };
}

function postZaloBotJson(botToken, methodName, payload) {
    return new Promise((resolve) => {
        const bodyStr = JSON.stringify(payload);
        const req = https.request(
            {
                hostname: 'bot-api.zaloplatforms.com',
                path: `/bot${botToken}/${methodName}`,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(bodyStr)
                },
                timeout: 10000
            },
            (res) => {
                let raw = '';
                res.on('data', (chunk) => { raw += chunk; });
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(raw || '{}');
                        resolve({ statusCode: res.statusCode, body: parsed });
                    } catch {
                        resolve({ statusCode: res.statusCode, body: { ok: false, description: raw.slice(0, 200) } });
                    }
                });
            }
        );

        req.on('timeout', () => {
            req.destroy(new Error('Zalo Bot API timeout'));
        });
        req.on('error', (err) => {
            resolve({ statusCode: 0, body: { ok: false, description: err.message } });
        });
        req.write(bodyStr);
        req.end();
    });
}

async function sendZaloGroupNotification({ mode = 'test', text, chatIdOverride = '' }) {
    const cleanText = String(text || '').trim();
    if (!cleanText) {
        return { sent: false, reason: 'empty_text' };
    }

    const creds = resolveBotCredentials(mode);
    const targetChatId = String(chatIdOverride || creds.chatId || '').trim();

    if (!creds.botToken) {
        return { sent: false, reason: 'missing_bot_token' };
    }
    if (!targetChatId) {
        return { sent: false, reason: 'missing_chat_id' };
    }

    // Hard safety guard: never send test-mode notifications into the real worker group.
    if (mode !== 'production' && targetChatId === REAL_PRODUCTION_CHAT_ID) {
        return { sent: false, reason: 'blocked_production_group_in_test_mode' };
    }

    const response = await postZaloBotJson(creds.botToken, 'sendMessage', {
        chat_id: targetChatId,
        text: cleanText
    });

    if (response?.body?.ok) {
        return {
            sent: true,
            chatId: targetChatId,
            messageId: response.body?.result?.message_id || ''
        };
    }

    return {
        sent: false,
        chatId: targetChatId,
        reason: response?.body?.description || `http_${response?.statusCode || 0}`
    };
}

module.exports = {
    SAFE_TEST_CHAT_ID,
    REAL_PRODUCTION_CHAT_ID,
    sendZaloGroupNotification
};
