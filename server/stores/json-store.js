const fs = require('fs');
const path = require('path');
const { normalizeEmail } = require('../lib/auth');
const {
    normalizeAttendanceEntries,
    normalizeAttendanceRecord,
    normalizeAttendanceRecords
} = require('./attendance-normalizer');
const { mergeZaloAttendanceConfig } = require('./zalo-attendance');

function ensureDataStore(dataDir) {
    const workersFile = path.join(dataDir, 'workers.json');
    const attendanceFile = path.join(dataDir, 'attendance.json');
    const settingsFile = path.join(dataDir, 'settings.json');
    const usersFile = path.join(dataDir, 'users.json');
    const zaloUnmatchedFile = path.join(dataDir, 'zalo-unmatched.json');

    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    if (!fs.existsSync(workersFile)) fs.writeFileSync(workersFile, JSON.stringify([]));
    if (!fs.existsSync(attendanceFile)) fs.writeFileSync(attendanceFile, JSON.stringify([]));
    if (!fs.existsSync(settingsFile)) fs.writeFileSync(settingsFile, JSON.stringify({ presetJobs: [] }));
    if (!fs.existsSync(usersFile)) fs.writeFileSync(usersFile, JSON.stringify([]));
    if (!fs.existsSync(zaloUnmatchedFile)) fs.writeFileSync(zaloUnmatchedFile, JSON.stringify([]));

    return { workersFile, attendanceFile, settingsFile, usersFile, zaloUnmatchedFile };
}

function createJsonStore(dataDir) {
    const { workersFile, attendanceFile, settingsFile, usersFile, zaloUnmatchedFile } = ensureDataStore(dataDir);

    const readData = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
    const writeData = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2));

    return {
        driver: 'json',
        async getWorkers() {
            const workers = readData(workersFile);
            return workers.map((worker) => ({
                id: worker.id,
                name: worker.name || '',
                phone: worker.phone || '',
                cccd: worker.cccd || '',
                position: worker.position || '',
                location: worker.location || '',
                dailyRate: Number(worker.dailyRate || 0),
                status: worker.status || 'working',
                bankName: worker.bankName || '',
                bankShortName: worker.bankShortName || '',
                bankBin: worker.bankBin || '',
                bankAccount: worker.bankAccount || '',
                bankAccountHolder: worker.bankAccountHolder || '',
                zaloNames: worker.zaloNames || ''
            }));
        },
        async createWorker(workerData) {
            const workers = readData(workersFile);
            const newWorker = { id: Date.now().toString(), zaloNames: '', ...workerData };
            workers.push(newWorker);
            writeData(workersFile, workers);
            return newWorker;
        },
        async updateWorker(id, workerData) {
            const workers = readData(workersFile);
            const index = workers.findIndex((worker) => worker.id === id);
            if (index === -1) return null;

            workers[index] = { ...workers[index], ...workerData };
            writeData(workersFile, workers);
            return workers[index];
        },
        async deleteWorker(id) {
            const workers = readData(workersFile);
            const nextWorkers = workers.filter((worker) => String(worker.id) !== String(id));
            if (nextWorkers.length === workers.length) return false;
            writeData(workersFile, nextWorkers);
            return true;
        },
        async getSettings() {
            const current = readData(settingsFile);
            return {
                ...current,
                zaloAttendance: mergeZaloAttendanceConfig(current?.zaloAttendance)
            };
        },
        async saveSettings(settings) {
            const current = readData(settingsFile);
            const mergedZalo = settings?.zaloAttendance !== undefined
                ? mergeZaloAttendanceConfig(settings.zaloAttendance, current?.zaloAttendance)
                : mergeZaloAttendanceConfig(current?.zaloAttendance);
            writeData(settingsFile, {
                ...(settings || {}),
                zaloAttendance: mergedZalo
            });
        },
        async getAttendance() {
            const attendance = readData(attendanceFile);
            const normalizedAttendance = normalizeAttendanceEntries(attendance);

            if (JSON.stringify(attendance) !== JSON.stringify(normalizedAttendance)) {
                writeData(attendanceFile, normalizedAttendance);
            }

            return normalizedAttendance;
        },
        async replaceAttendanceForDate(date, records) {
            let attendance = readData(attendanceFile);
            attendance = attendance.filter((entry) => entry.date !== date);
            attendance.push({
                date,
                records: normalizeAttendanceRecords(records)
            });
            writeData(attendanceFile, attendance);
        },
        async upsertAttendanceRecord(date, workerId, recordData) {
            const attendance = readData(attendanceFile);
            let dayRecord = attendance.find((entry) => entry.date === date);
            const normalizedWorkerId = String(workerId);

            if (!dayRecord) {
                dayRecord = { date, records: [] };
                attendance.push(dayRecord);
            }

            const existing = dayRecord.records.find((record) => String(record.workerId) === normalizedWorkerId);
            const existingPhotos = Array.isArray(existing?.photos) ? existing.photos : [];
            dayRecord.records = dayRecord.records.filter((record) => String(record.workerId) !== normalizedWorkerId);

            const normalizedRecord = normalizeAttendanceRecord({
                workerId: normalizedWorkerId,
                ...recordData,
                photos: recordData?.photos !== undefined ? recordData.photos : existingPhotos
            });
            if (normalizedRecord) {
                dayRecord.records.push(normalizedRecord);
            }

            writeData(attendanceFile, attendance);
            return normalizedRecord;
        },
        async getAttendanceRecord(date, workerId) {
            const attendance = await this.getAttendance();
            const dayRecord = attendance.find((entry) => entry.date === date);
            return dayRecord?.records.find((r) => String(r.workerId) === String(workerId)) || null;
        },
        async deleteAttendanceRecord(date, workerId) {
            const attendance = readData(attendanceFile);
            let changed = false;
            const next = attendance.map((entry) => {
                if (entry.date !== date) return entry;
                const filtered = (entry.records || []).filter((r) => String(r.workerId) !== String(workerId));
                if (filtered.length !== (entry.records || []).length) changed = true;
                return { ...entry, records: filtered };
            }).filter((entry) => (entry.records || []).length > 0);
            if (changed) writeData(attendanceFile, next);
            return changed;
        },
        async getZaloUnmatched() {
            return readData(zaloUnmatchedFile);
        },
        async getZaloUnmatchedById(id) {
            const list = readData(zaloUnmatchedFile);
            return list.find((item) => String(item.id) === String(id)) || null;
        },
        async addZaloUnmatched(item) {
            const list = readData(zaloUnmatchedFile);
            const dup = list.find((entry) =>
                (item.messageKey && entry.messageKey === item.messageKey)
                || (item.hash && entry.hash === item.hash && entry.dateStr === item.dateStr)
            );
            if (dup) return { added: false, item: dup };
            const entry = {
                id: String(item.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`),
                ...item,
                createdAt: item.createdAt || new Date().toISOString()
            };
            const next = [entry, ...list].slice(0, 100);
            writeData(zaloUnmatchedFile, next);
            return { added: true, item: entry };
        },
        async removeZaloUnmatched(id) {
            const list = readData(zaloUnmatchedFile);
            const next = list.filter((item) => String(item.id) !== String(id));
            writeData(zaloUnmatchedFile, next);
            return next.length !== list.length;
        },
        async updateZaloUnmatchedCaption(id, caption, metaPatch = null) {
            const list = readData(zaloUnmatchedFile);
            let updated = null;
            const next = list.map((item) => {
                if (String(item.id) !== String(id)) return item;
                updated = {
                    ...item,
                    caption: String(caption || ''),
                    meta: metaPatch && typeof metaPatch === 'object'
                        ? { ...(item.meta || {}), ...metaPatch }
                        : (item.meta || {})
                };
                return updated;
            });
            if (updated) writeData(zaloUnmatchedFile, next);
            return updated;
        },
        async getBackup() {
            return {
                workers: readData(workersFile),
                attendance: normalizeAttendanceEntries(readData(attendanceFile)),
                settings: readData(settingsFile)
            };
        },
        async restoreBackup(payload) {
            const { workers, attendance, settings } = payload;
            if (workers && Array.isArray(workers)) writeData(workersFile, workers);
            if (attendance && Array.isArray(attendance)) {
                writeData(attendanceFile, normalizeAttendanceEntries(attendance));
            }
            if (settings && typeof settings === 'object') writeData(settingsFile, settings);
        },
        async getUserCount() {
            return readData(usersFile).length;
        },
        async findUserByEmail(email) {
            return readData(usersFile).find((user) => user.email === normalizeEmail(email)) || null;
        },
        async createUser(userData) {
            const users = readData(usersFile);
            const newUser = {
                id: userData.id || Date.now().toString(),
                fullName: userData.fullName || '',
                email: normalizeEmail(userData.email),
                passwordHash: userData.passwordHash,
                role: userData.role || 'admin',
                isActive: userData.isActive ?? true,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
            };
            users.push(newUser);
            writeData(usersFile, users);
            return { ...newUser };
        },
        async getUserById(id) {
            return readData(usersFile).find((user) => user.id === id) || null;
        },
        async close() {
            return undefined;
        }
    };
}

module.exports = { createJsonStore };
