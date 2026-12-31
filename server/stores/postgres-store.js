const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalizeEmail } = require('../lib/auth');
const {
    ATTENDANCE_STATUSES,
    normalizeAttendanceEntries,
    normalizeAttendanceRecord
} = require('./attendance-normalizer');
const { mergeZaloAttendanceConfig } = require('./zalo-attendance');

const ATTENDANCE_STATUS_CHECK = Array.from(ATTENDANCE_STATUSES)
    .map((status) => `'${status}'`)
    .join(', ');

function buildPresetName(preset) {
    return [preset.position, preset.location].filter(Boolean).join(' - ');
}

function buildConnectionConfig(options = {}) {
    if (options.connectionString || process.env.DATABASE_URL) {
        return {
            connectionString: options.connectionString || process.env.DATABASE_URL
        };
    }

    return {
        host: options.host || process.env.PGHOST || '127.0.0.1',
        port: Number(options.dbPort || process.env.PGPORT || 5432),
        database: options.database || process.env.PGDATABASE || 'attendance_system',
        user: options.user || process.env.PGUSER || 'postgres',
        password: options.password || process.env.PGPASSWORD || ''
    };
}

async function createPostgresStore(options = {}) {
    const { Pool } = require('pg');
    const pool = new Pool(buildConnectionConfig(options));

    async function query(text, params = []) {
        return pool.query(text, params);
    }

    async function transaction(work) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const result = await work(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    async function insertAttendanceRecord(client, date, record) {
        const normalizedRecord = normalizeAttendanceRecord(record);
        if (!normalizedRecord) return null;

        await client.query(
            `INSERT INTO attendance_records (attendance_date, worker_id, status, daily_rate, work_minutes, check_in, check_out, break_minutes, position, location, note, travel_cost, source, photos)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)`,
            [
                date,
                normalizedRecord.workerId,
                normalizedRecord.status,
                normalizedRecord.dailyRate,
                normalizedRecord.workMinutes,
                normalizedRecord.checkIn,
                normalizedRecord.checkOut,
                normalizedRecord.breakMinutes,
                normalizedRecord.position,
                normalizedRecord.location,
                normalizedRecord.note,
                normalizedRecord.travelCost,
                normalizedRecord.source || 'manual',
                JSON.stringify(normalizedRecord.photos || [])
            ]
        );
        return normalizedRecord;
    }

    async function ensureSchema() {
        await query(`
            CREATE TABLE IF NOT EXISTS workers (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                phone TEXT DEFAULT '',
                cccd TEXT DEFAULT '',
                position TEXT DEFAULT '',
                location TEXT DEFAULT '',
                daily_rate INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'working',
                bank_name TEXT DEFAULT '',
                bank_short_name TEXT DEFAULT '',
                bank_bin TEXT DEFAULT '',
                bank_account TEXT DEFAULT '',
                bank_account_holder TEXT DEFAULT '',
                zalo_names TEXT DEFAULT '',
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS attendance_records (
                id BIGSERIAL PRIMARY KEY,
                attendance_date DATE NOT NULL,
                worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
                status TEXT NOT NULL CHECK (status IN (${ATTENDANCE_STATUS_CHECK})),
                daily_rate INTEGER NOT NULL DEFAULT 0,
                work_minutes INTEGER NOT NULL DEFAULT 0,
                check_in TEXT DEFAULT '',
                check_out TEXT DEFAULT '',
                break_minutes INTEGER NOT NULL DEFAULT 0,
                position TEXT DEFAULT '',
                location TEXT DEFAULT '',
                note TEXT DEFAULT '',
                travel_cost INTEGER NOT NULL DEFAULT 0,
                source TEXT NOT NULL DEFAULT 'manual',
                photos JSONB NOT NULL DEFAULT '[]'::jsonb,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                UNIQUE (attendance_date, worker_id)
            );

            CREATE TABLE IF NOT EXISTS zalo_unmatched_photos (
                id TEXT PRIMARY KEY,
                sender_name TEXT DEFAULT '',
                date_str TEXT NOT NULL,
                session TEXT NOT NULL DEFAULT 'morning',
                time_label TEXT DEFAULT '',
                captured_at TEXT DEFAULT '',
                caption TEXT DEFAULT '',
                photo_url TEXT NOT NULL,
                photo_hash TEXT DEFAULT '',
                message_key TEXT DEFAULT '',
                group_name TEXT DEFAULT '',
                candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
                reason TEXT DEFAULT 'no_match',
                meta JSONB NOT NULL DEFAULT '{}'::jsonb,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS preset_jobs (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL DEFAULT '',
                position TEXT DEFAULT '',
                location TEXT DEFAULT '',
                rate INTEGER NOT NULL DEFAULT 0,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS app_users (
                id TEXT PRIMARY KEY,
                full_name TEXT NOT NULL DEFAULT '',
                email TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value JSONB NOT NULL DEFAULT '{}'::jsonb
            );
        `);

        // Migration for existing table
        try {
            await query('ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS note TEXT DEFAULT \'\'');
            await query('ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS travel_cost INTEGER NOT NULL DEFAULT 0');
            await query('ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS work_minutes INTEGER NOT NULL DEFAULT 0');
            await query('ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS check_in TEXT DEFAULT \'\'');
            await query('ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS check_out TEXT DEFAULT \'\'');
            await query('ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS break_minutes INTEGER NOT NULL DEFAULT 0');
            await query('ALTER TABLE attendance_records DROP CONSTRAINT IF EXISTS attendance_records_status_check');
            await query(`ALTER TABLE attendance_records ADD CONSTRAINT attendance_records_status_check CHECK (status IN (${ATTENDANCE_STATUS_CHECK}))`);
            await query('ALTER TABLE workers ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT \'working\'');
            await query('ALTER TABLE workers ADD COLUMN IF NOT EXISTS bank_name TEXT DEFAULT \'\'');
            await query('ALTER TABLE workers ADD COLUMN IF NOT EXISTS bank_short_name TEXT DEFAULT \'\'');
            await query('ALTER TABLE workers ADD COLUMN IF NOT EXISTS bank_bin TEXT DEFAULT \'\'');
            await query('ALTER TABLE workers ADD COLUMN IF NOT EXISTS bank_account TEXT DEFAULT \'\'');
            await query('ALTER TABLE workers ADD COLUMN IF NOT EXISTS bank_account_holder TEXT DEFAULT \'\'');
            await query('ALTER TABLE workers ADD COLUMN IF NOT EXISTS zalo_names TEXT DEFAULT \'\'');
            await query('ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT \'manual\'');
            await query('ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS photos JSONB NOT NULL DEFAULT \'[]\'::jsonb');
            await query('ALTER TABLE zalo_unmatched_photos ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT \'{}\'::jsonb');
        } catch (e) {
            console.error('Migration error:', e);
        }
    }

    async function importLegacyJsonIfEmpty(dataDir) {
        const workersCount = Number((await query('SELECT COUNT(*)::int AS count FROM workers')).rows[0].count);
        const attendanceCount = Number((await query('SELECT COUNT(*)::int AS count FROM attendance_records')).rows[0].count);
        const presetCount = Number((await query('SELECT COUNT(*)::int AS count FROM preset_jobs')).rows[0].count);

        if (workersCount > 0 || attendanceCount > 0 || presetCount > 0) {
            return;
        }

        const workersFile = path.join(dataDir, 'workers.json');
        const attendanceFile = path.join(dataDir, 'attendance.json');
        const settingsFile = path.join(dataDir, 'settings.json');

        const workers = fs.existsSync(workersFile) ? JSON.parse(fs.readFileSync(workersFile, 'utf8')) : [];
        const attendance = fs.existsSync(attendanceFile) ? JSON.parse(fs.readFileSync(attendanceFile, 'utf8')) : [];
        const settings = fs.existsSync(settingsFile)
            ? JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
            : { presetJobs: [] };

        await transaction(async (client) => {
            for (const worker of workers) {
                await client.query(
                    `INSERT INTO workers (id, name, phone, cccd, position, location, daily_rate, status, bank_name, bank_short_name, bank_bin, bank_account, bank_account_holder)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
                    [
                        String(worker.id),
                        worker.name || '',
                        worker.phone || '',
                        worker.cccd || '',
                        worker.position || '',
                        worker.location || '',
                        Number(worker.dailyRate || 0),
                        worker.status || 'working',
                        worker.bankName || '',
                        worker.bankShortName || '',
                        worker.bankBin || '',
                        worker.bankAccount || '',
                        worker.bankAccountHolder || ''
                    ]
                );
            }

            for (const entry of attendance) {
                for (const record of entry.records || []) {
                    await insertAttendanceRecord(client, entry.date, record);
                }
            }

            for (const preset of settings.presetJobs || []) {
                await client.query(
                    `INSERT INTO preset_jobs (id, name, position, location, rate)
                     VALUES ($1, $2, $3, $4, $5)`,
                    [
                        String(preset.id),
                        preset.name || buildPresetName(preset),
                        preset.position || '',
                        preset.location || '',
                        Number(preset.rate || 0)
                    ]
                );
            }
        });
    }

    async function groupAttendanceRows() {
        const rows = (await query(
            `SELECT attendance_date::text AS attendance_date,
                    worker_id, status, daily_rate, work_minutes, check_in, check_out, break_minutes,
                    position, location, note, travel_cost, source, photos
             FROM attendance_records
             ORDER BY attendance_date ASC, worker_id ASC`
        )).rows;

        const map = new Map();

        for (const row of rows) {
            const date = row.attendance_date instanceof Date
                ? row.attendance_date.toISOString().slice(0, 10)
                : String(row.attendance_date);

            if (!map.has(date)) {
                map.set(date, { date, records: [] });
            }

            const normalizedRecord = normalizeAttendanceRecord({
                workerId: row.worker_id,
                status: row.status,
                dailyRate: Number(row.daily_rate || 0),
                workMinutes: Number(row.work_minutes || 0),
                checkIn: row.check_in || '',
                checkOut: row.check_out || '',
                breakMinutes: Number(row.break_minutes || 0),
                position: row.position || '',
                location: row.location || '',
                note: row.note || '',
                travelCost: Number(row.travel_cost || 0),
                source: row.source || 'manual',
                photos: Array.isArray(row.photos) ? row.photos : []
            });

            if (normalizedRecord) {
                map.get(date).records.push(normalizedRecord);
            }
        }

        return Array.from(map.values());
    }

    await ensureSchema();
    if ((options.importLegacyJson ?? true) && options.dataDir) {
        await importLegacyJsonIfEmpty(options.dataDir);
    }

    return {
        driver: 'postgres',
        async getWorkers() {
            const result = await query(
                `SELECT id, name, phone, cccd, position, location, daily_rate, status,
                        bank_name, bank_short_name, bank_bin, bank_account, bank_account_holder, zalo_names
                 FROM workers
                 ORDER BY created_at ASC, id ASC`
            );

            return result.rows.map((row) => ({
                id: row.id,
                name: row.name,
                phone: row.phone || '',
                cccd: row.cccd || '',
                position: row.position || '',
                location: row.location || '',
                dailyRate: Number(row.daily_rate || 0),
                status: row.status || 'working',
                bankName: row.bank_name || '',
                bankShortName: row.bank_short_name || '',
                bankBin: row.bank_bin || '',
                bankAccount: row.bank_account || '',
                bankAccountHolder: row.bank_account_holder || '',
                zaloNames: row.zalo_names || ''
            }));
        },
        async createWorker(workerData) {
            const id = workerData.id || crypto.randomUUID();
            await query(
                `INSERT INTO workers (id, name, phone, cccd, position, location, daily_rate, status,
                                     bank_name, bank_short_name, bank_bin, bank_account, bank_account_holder, zalo_names)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
                [
                    id,
                    workerData.name || '',
                    workerData.phone || '',
                    workerData.cccd || '',
                    workerData.position || '',
                    workerData.location || '',
                    Number(workerData.dailyRate || 0),
                    workerData.status || 'working',
                    workerData.bankName || '',
                    workerData.bankShortName || '',
                    workerData.bankBin || '',
                    workerData.bankAccount || '',
                    workerData.bankAccountHolder || '',
                    workerData.zaloNames || ''
                ]
            );

            return {
                id,
                ...workerData,
                dailyRate: Number(workerData.dailyRate || 0),
                status: workerData.status || 'working',
                bankName: workerData.bankName || '',
                bankShortName: workerData.bankShortName || '',
                bankBin: workerData.bankBin || '',
                bankAccount: workerData.bankAccount || '',
                bankAccountHolder: workerData.bankAccountHolder || '',
                zaloNames: workerData.zaloNames || ''
            };
        },
        async updateWorker(id, workerData) {
            const result = await query(
                `UPDATE workers
                 SET name = $2,
                     phone = $3,
                     cccd = $4,
                     position = $5,
                     location = $6,
                     daily_rate = $7,
                     status = $8,
                     bank_name = $9,
                     bank_short_name = $10,
                     bank_bin = $11,
                     bank_account = $12,
                     bank_account_holder = $13,
                     zalo_names = $14,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING id, name, phone, cccd, position, location, daily_rate, status,
                           bank_name, bank_short_name, bank_bin, bank_account, bank_account_holder, zalo_names`,
                [
                    id,
                    workerData.name || '',
                    workerData.phone || '',
                    workerData.cccd || '',
                    workerData.position || '',
                    workerData.location || '',
                    Number(workerData.dailyRate || 0),
                    workerData.status || 'working',
                    workerData.bankName || '',
                    workerData.bankShortName || '',
                    workerData.bankBin || '',
                    workerData.bankAccount || '',
                    workerData.bankAccountHolder || '',
                    workerData.zaloNames || ''
                ]
            );

            if (result.rowCount === 0) return null;

            const row = result.rows[0];
            return {
                id: row.id,
                name: row.name,
                phone: row.phone || '',
                cccd: row.cccd || '',
                position: row.position || '',
                location: row.location || '',
                dailyRate: Number(row.daily_rate || 0),
                status: row.status || 'working',
                bankName: row.bank_name || '',
                bankShortName: row.bank_short_name || '',
                bankBin: row.bank_bin || '',
                bankAccount: row.bank_account || '',
                bankAccountHolder: row.bank_account_holder || '',
                zaloNames: row.zalo_names || ''
            };
        },
        async deleteWorker(id) {
            const result = await query(
                `DELETE FROM workers WHERE id = $1 RETURNING id`,
                [id]
            );
            return result.rowCount > 0;
        },
        async getSettings() {
            const result = await query(
                `SELECT id, name, position, location, rate
                 FROM preset_jobs
                 ORDER BY created_at ASC, id ASC`
            );

            let appConfig = {};
            try {
                const configRes = await query(`SELECT value FROM app_settings WHERE key = 'app_config'`);
                if (configRes.rows.length > 0) {
                    appConfig = configRes.rows[0].value || {};
                }
            } catch (e) {
                // Fallback to reading data/settings.json if app_settings table is not yet queryable
                try {
                    const fallbackPath = path.join(dataDir, 'settings.json');
                    if (fs.existsSync(fallbackPath)) {
                        appConfig = JSON.parse(fs.readFileSync(fallbackPath, 'utf8'));
                    }
                } catch (err) {}
            }

            return {
                ...appConfig,
                zaloAttendance: mergeZaloAttendanceConfig(appConfig.zaloAttendance),
                presetJobs: result.rows.map((row) => ({
                    id: row.id,
                    name: row.name || buildPresetName(row),
                    position: row.position || '',
                    location: row.location || '',
                    rate: Number(row.rate || 0)
                }))
            };
        },
        async saveSettings(settings) {
            const presetJobs = settings?.presetJobs || [];
            const { presetJobs: _, ...restSettings } = settings || {};

            await transaction(async (client) => {
                let existingConfig = {};
                const existingRes = await client.query(`SELECT value FROM app_settings WHERE key = 'app_config'`);
                if (existingRes.rows.length > 0 && existingRes.rows[0].value) {
                    existingConfig = existingRes.rows[0].value;
                }
                const nextZaloConfig = restSettings.zaloAttendance !== undefined
                    ? mergeZaloAttendanceConfig(restSettings.zaloAttendance, existingConfig.zaloAttendance)
                    : mergeZaloAttendanceConfig(existingConfig.zaloAttendance);
                const mergedAppConfig = {
                    ...existingConfig,
                    ...restSettings,
                    zaloAttendance: nextZaloConfig
                };

                await client.query(
                    `INSERT INTO app_settings (key, value)
                     VALUES ('app_config', $1)
                     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
                    [JSON.stringify(mergedAppConfig)]
                );
                await client.query('DELETE FROM preset_jobs');
                for (const preset of presetJobs) {
                    await client.query(
                        `INSERT INTO preset_jobs (id, name, position, location, rate)
                         VALUES ($1, $2, $3, $4, $5)`,
                        [
                            String(preset.id || crypto.randomUUID()),
                            preset.name || buildPresetName(preset),
                            preset.position || '',
                            preset.location || '',
                            Number(preset.rate || 0)
                        ]
                    );
                }
            });

            // Đồng bộ ra file data/settings.json để các module phụ trợ đọc
            try {
                const settingsPath = path.join(dataDir, 'settings.json');
                const currentFull = await this.getSettings();
                fs.writeFileSync(settingsPath, JSON.stringify(currentFull, null, 2), 'utf8');
            } catch (e) {}
        },
        async getAttendance() {
            return groupAttendanceRows();
        },
        async getAttendanceRecord(date, workerId) {
            const res = await query(
                `SELECT worker_id, status, daily_rate, work_minutes, check_in, check_out, break_minutes,
                        position, location, note, travel_cost, source, photos
                 FROM attendance_records
                 WHERE attendance_date = $1 AND worker_id = $2
                 LIMIT 1`,
                [date, String(workerId)]
            );
            if (res.rowCount === 0) return null;
            const row = res.rows[0];
            return normalizeAttendanceRecord({
                workerId: row.worker_id,
                status: row.status,
                dailyRate: Number(row.daily_rate || 0),
                workMinutes: Number(row.work_minutes || 0),
                checkIn: row.check_in || '',
                checkOut: row.check_out || '',
                breakMinutes: Number(row.break_minutes || 0),
                position: row.position || '',
                location: row.location || '',
                note: row.note || '',
                travelCost: Number(row.travel_cost || 0),
                source: row.source || 'manual',
                photos: Array.isArray(row.photos) ? row.photos : []
            });
        },
        async replaceAttendanceForDate(date, records) {
            await transaction(async (client) => {
                await client.query('DELETE FROM attendance_records WHERE attendance_date = $1', [date]);
                for (const record of records || []) {
                    await insertAttendanceRecord(client, date, record);
                }
            });
        },
        async deleteAttendanceRecord(date, workerId) {
            const res = await query(
                'DELETE FROM attendance_records WHERE attendance_date = $1 AND worker_id = $2',
                [date, String(workerId)]
            );
            return res.rowCount > 0;
        },
        async upsertAttendanceRecord(date, workerId, recordData) {
            return await transaction(async (client) => {
                const existingRes = await client.query(
                    'SELECT photos FROM attendance_records WHERE attendance_date = $1 AND worker_id = $2 LIMIT 1',
                    [date, String(workerId)]
                );
                const existingPhotos = existingRes.rowCount > 0 && Array.isArray(existingRes.rows[0].photos)
                    ? existingRes.rows[0].photos
                    : [];
                const mergedRecord = {
                    workerId,
                    ...recordData,
                    photos: recordData?.photos !== undefined ? recordData.photos : existingPhotos
                };

                await client.query(
                    'DELETE FROM attendance_records WHERE attendance_date = $1 AND worker_id = $2',
                    [date, String(workerId)]
                );

                return await insertAttendanceRecord(client, date, mergedRecord);
            });
        },
        async getZaloUnmatched() {
            const res = await query(
                `SELECT id, sender_name, date_str, session, time_label, captured_at, caption,
                        photo_url, photo_hash, message_key, group_name, candidates, reason, meta, created_at
                 FROM zalo_unmatched_photos
                 ORDER BY created_at DESC
                 LIMIT 100`
            );
            return res.rows.map((row) => ({
                id: row.id,
                senderName: row.sender_name || '',
                dateStr: row.date_str,
                session: row.session || 'morning',
                timeLabel: row.time_label || '',
                capturedAt: row.captured_at || '',
                caption: row.caption || '',
                photoUrl: row.photo_url,
                hash: row.photo_hash || '',
                messageKey: row.message_key || '',
                groupName: row.group_name || '',
                candidates: Array.isArray(row.candidates) ? row.candidates : [],
                reason: row.reason || 'no_match',
                meta: row.meta && typeof row.meta === 'object' ? row.meta : {},
                createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || '')
            }));
        },
        async getZaloUnmatchedById(id) {
            const res = await query(
                `SELECT id, sender_name, date_str, session, time_label, captured_at, caption,
                        photo_url, photo_hash, message_key, group_name, candidates, reason, meta, created_at
                 FROM zalo_unmatched_photos WHERE id = $1 LIMIT 1`,
                [String(id)]
            );
            if (res.rowCount === 0) return null;
            const row = res.rows[0];
            return {
                id: row.id,
                senderName: row.sender_name || '',
                dateStr: row.date_str,
                session: row.session || 'morning',
                timeLabel: row.time_label || '',
                capturedAt: row.captured_at || '',
                caption: row.caption || '',
                photoUrl: row.photo_url,
                hash: row.photo_hash || '',
                messageKey: row.message_key || '',
                groupName: row.group_name || '',
                candidates: Array.isArray(row.candidates) ? row.candidates : [],
                reason: row.reason || 'no_match',
                meta: row.meta && typeof row.meta === 'object' ? row.meta : {},
                createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || '')
            };
        },
        async addZaloUnmatched(item) {
            const dup = await query(
                `SELECT id, sender_name, date_str, photo_url
                 FROM zalo_unmatched_photos
                 WHERE ($1 <> '' AND message_key = $1)
                    OR ($2 <> '' AND photo_hash = $2 AND date_str = $3)
                 LIMIT 1`,
                [String(item.messageKey || ''), String(item.hash || ''), String(item.dateStr || '')]
            );
            if (dup.rowCount > 0) {
                return { added: false, item: dup.rows[0] };
            }
            const id = String(item.id || crypto.randomUUID());
            await query(
                `INSERT INTO zalo_unmatched_photos (
                    id, sender_name, date_str, session, time_label, captured_at, caption,
                    photo_url, photo_hash, message_key, group_name, candidates, reason, meta
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14::jsonb)`,
                [
                    id,
                    item.senderName || '',
                    item.dateStr,
                    item.session || 'morning',
                    item.timeLabel || '',
                    item.capturedAt || '',
                    item.caption || '',
                    item.photoUrl,
                    item.hash || '',
                    item.messageKey || '',
                    item.groupName || '',
                    JSON.stringify(Array.isArray(item.candidates) ? item.candidates : []),
                    item.reason || 'no_match',
                    JSON.stringify(item.meta && typeof item.meta === 'object' ? item.meta : {})
                ]
            );
            return { added: true, item: { id, ...item } };
        },
        async removeZaloUnmatched(id) {
            const res = await query('DELETE FROM zalo_unmatched_photos WHERE id = $1', [String(id)]);
            return res.rowCount > 0;
        },
        async updateZaloUnmatchedCaption(id, caption, metaPatch = null) {
            const current = await this.getZaloUnmatchedById(id);
            if (!current) return null;
            const nextCaption = String(caption || '');
            const nextMeta = metaPatch && typeof metaPatch === 'object'
                ? { ...(current.meta || {}), ...metaPatch }
                : (current.meta || {});
            await query(
                'UPDATE zalo_unmatched_photos SET caption = $2, meta = $3::jsonb WHERE id = $1',
                [String(id), nextCaption, JSON.stringify(nextMeta)]
            );
            return { ...current, caption: nextCaption, meta: nextMeta };
        },
        async getBackup() {
            return {
                workers: await this.getWorkers(),
                attendance: await this.getAttendance(),
                settings: await this.getSettings()
            };
        },
        async restoreBackup(payload) {
            const workers = payload?.workers || [];
            const attendance = normalizeAttendanceEntries(payload?.attendance || []);
            const presetJobs = payload?.settings?.presetJobs || [];

            await transaction(async (client) => {
                await client.query('DELETE FROM attendance_records');
                await client.query('DELETE FROM preset_jobs');
                await client.query('DELETE FROM workers');

                for (const worker of workers) {
                    await client.query(
                        `INSERT INTO workers (id, name, phone, cccd, position, location, daily_rate, status,
                                             bank_name, bank_short_name, bank_bin, bank_account, bank_account_holder, zalo_names)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
                        [
                            String(worker.id),
                            worker.name || '',
                            worker.phone || '',
                            worker.cccd || '',
                            worker.position || '',
                            worker.location || '',
                            Number(worker.dailyRate || 0),
                            worker.status || 'working',
                            worker.bankName || '',
                            worker.bankShortName || '',
                            worker.bankBin || '',
                            worker.bankAccount || '',
                            worker.bankAccountHolder || '',
                            worker.zaloNames || ''
                        ]
                    );
                }

                for (const entry of attendance) {
                    for (const record of entry.records || []) {
                        await insertAttendanceRecord(client, entry.date, record);
                    }
                }

                for (const preset of presetJobs) {
                    await client.query(
                        `INSERT INTO preset_jobs (id, name, position, location, rate)
                         VALUES ($1, $2, $3, $4, $5)`,
                        [
                            String(preset.id || crypto.randomUUID()),
                            preset.name || buildPresetName(preset),
                            preset.position || '',
                            preset.location || '',
                            Number(preset.rate || 0)
                        ]
                    );
                }
            });
        },
        async getUserCount() {
            const result = await query('SELECT COUNT(*)::int AS count FROM app_users');
            return Number(result.rows[0].count);
        },
        async findUserByEmail(email) {
            const result = await query(
                `SELECT id, full_name, email, password_hash, role, is_active
                 FROM app_users
                 WHERE email = $1
                 LIMIT 1`,
                [normalizeEmail(email)]
            );
            if (result.rowCount === 0) return null;
            const row = result.rows[0];
            return {
                id: row.id,
                fullName: row.full_name,
                email: row.email,
                passwordHash: row.password_hash,
                role: row.role,
                isActive: row.is_active
            };
        },
        async createUser(userData) {
            const id = userData.id || crypto.randomUUID();
            const result = await query(
                `INSERT INTO app_users (id, full_name, email, password_hash, role, is_active)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 RETURNING id, full_name, email, password_hash, role, is_active`,
                [
                    id,
                    userData.fullName || '',
                    normalizeEmail(userData.email),
                    userData.passwordHash,
                    userData.role || 'admin',
                    userData.isActive ?? true
                ]
            );
            const row = result.rows[0];
            return {
                id: row.id,
                fullName: row.full_name,
                email: row.email,
                passwordHash: row.password_hash,
                role: row.role,
                isActive: row.is_active
            };
        },
        async getUserById(id) {
            const result = await query(
                `SELECT id, full_name, email, password_hash, role, is_active
                 FROM app_users
                 WHERE id = $1
                 LIMIT 1`,
                [id]
            );
            if (result.rowCount === 0) return null;
            const row = result.rows[0];
            return {
                id: row.id,
                fullName: row.full_name,
                email: row.email,
                passwordHash: row.password_hash,
                role: row.role,
                isActive: row.is_active
            };
        },
        async close() {
            await pool.end();
        }
    };
}

module.exports = { createPostgresStore };
