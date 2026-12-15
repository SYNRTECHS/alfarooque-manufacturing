'use client';

/* Browser helpers shared by the voucher pages: one request function that never calls response.json() blindly and keeps
   the server's code and Arabic wording, number formatting, and the wording of a refusal in the page's language. */

import { messageFor, ERRORS } from '@/lib/vouchers';

export async function voucherRequest(url, method = 'GET', body, idempotencyKey) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let response;
  try {
    response = await fetch(url, { method, headers, credentials: 'same-origin', cache: 'no-store', body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (_) {
    const error = new Error(ERRORS.SERVER_ERROR[1]);
    error.ar = 'تعذر الوصول إلى الخادم. تحقق من الاتصال وحاول مجدداً.';
    error.code = 'NETWORK';
    error.status = 0;
    throw error;
  }
  const isJson = (response.headers.get('content-type') || '').includes('application/json');
  const payload = isJson ? await response.json().catch(() => null) : null;
  if (!response.ok || !payload) {
    const error = new Error((payload && payload.error) || ERRORS.SERVER_ERROR[1]);
    error.ar = (payload && payload.error_ar) || (payload && payload.code && ERRORS[payload.code] ? ERRORS[payload.code][2] : null);
    error.code = (payload && payload.code) || null;
    error.status = response.status;
    error.data = payload;
    if (response.status === 401) { error.message = 'Your session has ended. Sign in again.'; error.ar = 'انتهت جلستك. سجّل الدخول مجدداً.'; }
    if (response.status === 403 && !(payload && payload.code)) { error.ar = 'ليست لديك صلاحية لهذا الإجراء.'; }
    throw error;
  }
  return payload;
}

export function errorText(error, lang) {
  if (!error) return '';
  if (lang === 'ar') return error.ar || (error.code && ERRORS[error.code] ? ERRORS[error.code][2] : 'تعذر إتمام الطلب.');
  return error.message || ERRORS.SERVER_ERROR[1];
}

/* A blocker code from acc_voucher_blockers ('POSTING_ACCOUNT_MISSING:receivables' included) in plain words. */
export function blockerText(code, lang) {
  const [base, detail] = String(code || '').split(':');
  return messageFor(base, lang, detail);
}

export const money = value => Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
