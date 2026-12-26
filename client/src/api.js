import axios from 'axios';
import { clearAuthSession, getStoredToken } from './auth';
import defaultBanks from './constants/banks.json';

const ATTENDANCE_API_URL = import.meta.env.VITE_API_URL || 'http://127.0.0.1:5005/api';

function resolveApiUrl() {
    if (typeof window !== 'undefined') {
        const params = new URLSearchParams(window.location.search);
        const runtimeApiUrl = params.get('apiUrl');
        if (runtimeApiUrl) return runtimeApiUrl;

        if (window.location.protocol === 'file:') {
            return 'http://127.0.0.1:5005/api';
        }

        const hostname = window.location.hostname;
        if (hostname === 'localhost' || hostname === '127.0.0.1') {
            return 'http://127.0.0.1:5005/api';
        }
        if (/^192\.168\.\d+\.\d+$/.test(hostname) || /^10\.\d+\.\d+\.\d+$/.test(hostname)) {
            return `http://${hostname}:5005/api`;
        }
        if (hostname.endsWith('.trycloudflare.com') || hostname.endsWith('.loca.lt')) {
            return `${window.location.origin}/api`;
        }
    }

    return ATTENDANCE_API_URL;
}

const API_URL = resolveApiUrl();
export const getApiBaseUrl = () => API_URL;
const apiClient = axios.create({
    baseURL: API_URL
});

const FILE_PREFIX = 'Viet_Thanh';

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
    return `${[FILE_PREFIX, ...parts.map(sanitizeFilenamePart).filter(Boolean)].join('_')}.${extension}`;
}

apiClient.interceptors.request.use((config) => {
    const token = getStoredToken();
    if (token) {
        config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
});

apiClient.interceptors.response.use(
    (response) => response,
    (error) => {
        if (error?.response?.status === 401) {
            clearAuthSession();
        }
        return Promise.reject(error);
    }
);

export const getApiUrl = () => API_URL;

export const getAuthStatus = async () => {
    const response = await apiClient.get('/auth/status');
    return response.data;
};

export const bootstrapAdmin = async (payload) => {
    const response = await apiClient.post('/auth/bootstrap', payload);
    return response.data;
};

export const login = async (payload) => {
    const response = await apiClient.post('/auth/login', payload);
    return response.data;
};

export const getCurrentUser = async () => {
    const response = await apiClient.get('/auth/me');
    return response.data;
};

export const getBanks = async () => {
    try {
        const response = await apiClient.get('/banks');
        if (Array.isArray(response.data) && response.data.length > 0) {
            return response.data;
        }
    } catch (e) {
        console.warn('Could not fetch banks from server, using local list:', e);
    }
    return defaultBanks;
};

export const getVietQRInfo = async (params) => {
    const response = await apiClient.get('/vietqr', { params });
    return response.data;
};

export const lookupBankAccount = async (bin, accountNumber, workerName = '') => {
    try {
        const response = await apiClient.post('/bank-lookup', { bin, accountNumber, workerName });
        return response.data;
    } catch (e) {
        return { success: false, message: e.response?.data?.message || e.message };
    }
};

export const verifyCasConnection = async (credentials) => {
    try {
        const response = await apiClient.post('/cas/verify', credentials);
        return response.data;
    } catch (e) {
        return { success: false, message: e.response?.data?.message || e.message };
    }
};

export const getWorkers = async () => {
    const response = await apiClient.get('/workers');
    return response.data;
};

export const addWorker = async (workerData) => {
    const response = await apiClient.post('/workers', workerData);
    return response.data;
};

export const updateWorker = async (id, workerData) => {
    const response = await apiClient.put(`/workers/${id}`, workerData);
    return response.data;
};

export const deleteWorker = async (id) => {
    const response = await apiClient.delete(`/workers/${id}`);
    return response.data;
};

export const getAttendance = async () => {
    const response = await apiClient.get('/attendance');
    return response.data;
};

export const saveAttendance = async (date, records) => {
    const response = await apiClient.post('/attendance', { date, records });
    return response.data;
};

export const saveAttendanceRecord = async (
    date,
    workerId,
    status,
    dailyRate,
    position,
    location,
    note,
    travelCost,
    workMinutes = 0,
    timeDetails = {}
) => {
    const response = await apiClient.post('/attendance/record', {
        date,
        workerId,
        status,
        dailyRate,
        workMinutes,
        checkIn: timeDetails?.checkIn || '',
        checkOut: timeDetails?.checkOut || '',
        breakMinutes: Number(timeDetails?.breakMinutes || 0),
        position,
        location,
        note,
        travelCost,
        source: timeDetails?.source || 'manual',
        ...(timeDetails?.photos !== undefined ? { photos: timeDetails.photos } : {})
    });
    return response.data;
};

export const getSettings = async () => {
    const response = await apiClient.get('/settings');
    return response.data;
};

export const saveSettings = async (settings) => {
    const response = await apiClient.post('/settings', settings);
    return response.data;
};

export const getExportUrl = (month, year) => {
    return `${API_URL}/export?month=${month}&year=${year}`;
};

export const downloadReport = async (month, year) => {
    const response = await apiClient.get('/export', {
        params: { month, year },
        responseType: 'blob'
    });

    const blob = new Blob([response.data], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');

    link.href = url;
    link.download = buildReportFilename(['Bang_Cong_Thang', month, year], 'xlsx');
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
};

export const downloadWorkerReport = async (workerId, startDate, endDate, label) => {
    try {
        const response = await apiClient.get('/export/worker', {
            params: { workerId, startDate, endDate, label },
            responseType: 'blob'
        });

        const blob = new Blob([response.data], {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        });
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');

        link.href = url;
        link.download = buildReportFilename(['Bao_Cao_Ca_Nhan', dateRangePart(startDate, endDate)], 'xlsx');
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.URL.revokeObjectURL(url);
    } catch (error) {
        if (error.response && error.response.data instanceof Blob) {
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => {
                    try {
                        const errorData = JSON.parse(reader.result);
                        const msg = errorData.message || errorData.error || 'Lỗi không xác định từ máy chủ';
                        alert(`LỖI HỆ THỐNG: ${msg}`);
                        reject(new Error(msg));
                    } catch (e) {
                        alert(`Lỗi máy chủ (500). Vui lòng kiểm tra lại dữ liệu.`);
                        reject(error);
                    }
                };
                reader.onerror = () => reject(error);
                reader.readAsText(error.response.data);
            });
        } else {
            throw error;
        }
    }
};

export const downloadWorkersReport = async (workerIds, startDate, endDate, label) => {
    const response = await apiClient.get('/export/workers', {
        params: { workerIds: workerIds.join(','), startDate, endDate, label },
        responseType: 'blob'
    });

    const blob = new Blob([response.data], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');

    link.href = url;
    link.download = buildReportFilename(['Bao_Cao_Nhieu_Nguoi', dateRangePart(startDate, endDate)], 'xlsx');
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
};

export const downloadWorkerReportDocx = async (workerId, startDate, endDate, label) => {
    try {
        const response = await apiClient.get('/export/worker/docx', {
            params: { workerId, startDate, endDate, label },
            responseType: 'blob'
        });

        const blob = new Blob([response.data], {
            type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        });
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');

        link.href = url;
        link.download = buildReportFilename(['Bao_Cao_Ca_Nhan', dateRangePart(startDate, endDate)], 'docx');
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.URL.revokeObjectURL(url);
    } catch (error) {
        throw error;
    }
};

export const downloadWorkersReportDocx = async (workerIds, startDate, endDate, label) => {
    try {
        const response = await apiClient.get('/export/workers/docx', {
            params: { workerIds: workerIds.join(','), startDate, endDate, label },
            responseType: 'blob'
        });

        const blob = new Blob([response.data], {
            type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        });
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');

        link.href = url;
        link.download = buildReportFilename(['Bao_Cao_Nhieu_Nguoi', dateRangePart(startDate, endDate)], 'docx');
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.URL.revokeObjectURL(url);
    } catch (error) {
        throw error;
    }
};

export const exportBackup = async () => {
    const response = await apiClient.get('/backup');
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(response.data, null, 2));
    const downloadAnchorNode = document.createElement('a');
    downloadAnchorNode.setAttribute("href", dataStr);
    const dateStr = new Date().toISOString().split('T')[0];
    downloadAnchorNode.setAttribute("download", `attendance_backup_${dateStr}.json`);
    document.body.appendChild(downloadAnchorNode);
    downloadAnchorNode.click();
    downloadAnchorNode.remove();
};

export const importBackup = async (jsonData) => {
    const response = await apiClient.post('/restore', jsonData);
    return response.data;
};

export const resolveServerAssetUrl = (assetPath) => {
    const clean = String(assetPath || '').trim();
    if (!clean) return '';
    if (/^(https?:|data:|blob:)/i.test(clean)) return clean;
    const base = getApiBaseUrl().replace(/\/+$/, '');
    if (clean.startsWith('/api/')) {
        return `${base}${clean.slice(4)}`;
    }
    return `${base.replace(/\/api$/, '')}${clean.startsWith('/') ? '' : '/'}${clean}`;
};

export const getZaloAttendanceStatus = async () => {
    const response = await apiClient.get('/zalo-attendance/status');
    return response.data;
};

export const saveZaloAttendanceConfig = async (config) => {
    const response = await apiClient.post('/zalo-attendance/config', config);
    return response.data;
};

export const sendZaloWatcherCommand = async (action) => {
    const response = await apiClient.post('/zalo-attendance/command', { action });
    return response.data;
};

export const getZaloUnmatchedPhotos = async () => {
    const response = await apiClient.get('/zalo-attendance/unmatched');
    return response.data;
};

export const assignZaloUnmatchedPhoto = async (id, payload) => {
    const response = await apiClient.post(`/zalo-attendance/unmatched/${id}/assign`, payload);
    return response.data;
};

export const deleteZaloUnmatchedPhoto = async (id) => {
    const response = await apiClient.delete(`/zalo-attendance/unmatched/${id}`);
    return response.data;
};
