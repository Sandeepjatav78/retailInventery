import axios from 'axios';
import { cleanTypedValue, cleanFormData } from '../utils/hindiToEnglish';

const instance = axios.create({
  baseURL: `${import.meta.env.VITE_BACKEND_URL}/api`,
});

instance.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  // Hindi typing is saved / searched in English, without extra spaces.
  if (config.params) config.params = cleanTypedValue(config.params);
  if (typeof FormData !== 'undefined' && config.data instanceof FormData) config.data = cleanFormData(config.data);
  else if (config.data && typeof config.data === 'object') config.data = cleanTypedValue(config.data);
  return config;
});

instance.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error?.response?.status;
    const message = String(error?.response?.data?.message || '').toLowerCase();
    const code = error?.response?.data?.code;

    const isAuthError = status === 401 || (
      status === 401 && (
        code === 'VERSION_MISMATCH' ||
        message.includes('token') ||
        message.includes('unauthorized') ||
        message.includes('invalid token') ||
        message.includes('expired')
      )
    );

    if (isAuthError) {
      localStorage.removeItem('token');
      localStorage.removeItem('userRole');
      if (window.location.pathname !== '/login') {
        window.location.href = '/login';
      }
    }
    return Promise.reject(error);
  }
);

export default instance;