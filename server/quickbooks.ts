import { AsyncLocalStorage } from 'async_hooks';
import { createHmac, timingSafeEqual } from 'crypto';
import type { Express, Request, Response } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import {
  getAdminDb,
  getMemberRoles,
  hasAnyRole,
  isFirebaseAdminConfigured,
  verifyFirebaseIdToken
} from './firebaseAdmin';
import {
  nurseryFieldsFromQboPayments,
  previouslySyncedInvoiceCash,
  qboCashForInvoice,
  recordedInvoiceCash,
  roundMoney,
  splitReceivePayment,
  unsyncedInvoiceCash,
  type QboPaymentLike
} from '../src/lib/qboPaymentSplit';
import { rebuildBillPaymentLines, vendorBillPaymentPatch } from '../src/lib/vendorPayment';

const INTUIT_AUTHORIZE = 'https://appcenter.intuit.com/connect/oauth2';
const INTUIT_TOKEN = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const QBO_SCOPE = 'com.intuit.quickbooks.accounting';

type QbEnvironment = 'sandbox' | 'production';

interface QbIntegration {
  provider: 'quickbooks';
  realmId: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
  refreshTokenExpiresAt?: number;
  connectedAt: string;
  connectedByUserId: string;
  environment: QbEnvironment;
  updatedAt: string;
}

function qbEnv(): QbEnvironment {
  const raw = (process.env.QUICKBOOKS_ENVIRONMENT || 'sandbox').toLowerCase();
  return raw === 'production' ? 'production' : 'sandbox';
}

function qbApiBase(): string {
  return qbEnv() === 'production'
    ? 'https://quickbooks.api.intuit.com'
    : 'https://sandbox-quickbooks.api.intuit.com';
}

function requireQbConfig(): { clientId: string; clientSecret: string; redirectUri: string } {
  const clientId = process.env.QUICKBOOKS_CLIENT_ID?.trim();
  const clientSecret = process.env.QUICKBOOKS_CLIENT_SECRET?.trim();
  const redirectUri =
    process.env.QUICKBOOKS_REDIRECT_URI?.trim() ||
    (process.env.APP_URL
      ? `${process.env.APP_URL.replace(/\/$/, '')}/api/quickbooks/callback`
      : '');

  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error(
      'QuickBooks is not configured. Set QUICKBOOKS_CLIENT_ID, QUICKBOOKS_CLIENT_SECRET, and QUICKBOOKS_REDIRECT_URI (or APP_URL).'
    );
  }
  return { clientId, clientSecret, redirectUri };
}

function appOrigin(): string {
  return (process.env.APP_URL || 'https://nurseryos.app').replace(/\/$/, '');
}

function stateSecret(): string {
  return (
    process.env.QUICKBOOKS_STATE_SECRET?.trim() ||
    process.env.QUICKBOOKS_CLIENT_SECRET?.trim() ||
    'nurseryos-qb-state'
  );
}

function signState(payload: object): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', stateSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyState(state: string): {
  tenantId: string;
  uid: string;
  exp: number;
  mode?: 'company' | 'user';
} {
  const [body, sig] = state.split('.');
  if (!body || !sig) throw new Error('Invalid OAuth state.');
  const expected = createHmac('sha256', stateSecret()).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new Error('Invalid OAuth state signature.');
  }
  const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
    tenantId: string;
    uid: string;
    exp: number;
    mode?: 'company' | 'user';
  };
  if (!parsed.tenantId || !parsed.uid || !parsed.exp) {
    throw new Error('Invalid OAuth state payload.');
  }
  if (Date.now() > parsed.exp) {
    throw new Error('OAuth state expired. Try Connect again.');
  }
  return parsed;
}

function integrationRef(tenantId: string) {
  return getAdminDb().doc(`tenants/${tenantId}/integrations/quickbooks`);
}

/** A team member's own QuickBooks login (so QBO audit history shows them, not the company connector). */
interface QbUserConnection {
  uid: string;
  realmId: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
  refreshTokenExpiresAt?: number;
  connectedAt: string;
  updatedAt: string;
  error?: string | null;
}

function userConnectionRef(tenantId: string, uid: string) {
  return getAdminDb().doc(`tenants/${tenantId}/integrations/quickbooks_user_${uid}`);
}

/** When set, QBO calls in this async context use that member's own QuickBooks login. */
const qbActor = new AsyncLocalStorage<{ uid: string }>();

async function getUserAccessToken(
  tenantId: string,
  uid: string,
  companyRealmId: string
): Promise<string | null> {
  const ref = userConnectionRef(tenantId, uid);
  const snap = await ref.get();
  if (!snap.exists) return null;
  const conn = snap.data() as QbUserConnection;
  if (!conn.refreshToken || conn.realmId !== companyRealmId || conn.error) return null;
  if (Date.now() < conn.accessTokenExpiresAt - 60_000) return conn.accessToken;
  try {
    const refreshed = await exchangeToken(
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: conn.refreshToken })
    );
    await ref.set(
      {
        accessToken: refreshed.access_token,
        refreshToken: refreshed.refresh_token || conn.refreshToken,
        accessTokenExpiresAt: Date.now() + refreshed.expires_in * 1000,
        refreshTokenExpiresAt: refreshed.x_refresh_token_expires_in
          ? Date.now() + refreshed.x_refresh_token_expires_in * 1000
          : conn.refreshTokenExpiresAt ?? null,
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );
    return refreshed.access_token;
  } catch (err: any) {
    console.warn(`[quickbooks] user connection for ${uid} failed to refresh; using company login`);
    await ref.set(
      { error: err?.message || 'Refresh failed — reconnect QuickBooks.', updatedAt: new Date().toISOString() },
      { merge: true }
    );
    return null;
  }
}

/** Same label NurseryOS shows in Sales Rep dropdowns (displayName, else email local part). */
function memberRepLabel(member: Record<string, any>, uid: string): string {
  const name = String(member.displayName || '').trim();
  if (name) return name;
  const email = String(member.email || '').trim();
  return email.split('@')[0]?.trim() || email || uid;
}

async function findMemberUidByRepLabel(tenantId: string, label: string): Promise<string | null> {
  const wanted = label.trim().toLowerCase();
  if (!wanted) return null;
  const snap = await getAdminDb().collection(`tenants/${tenantId}/members`).get();
  for (const d of snap.docs) {
    if (memberRepLabel(d.data(), d.id).toLowerCase() === wanted) return d.id;
  }
  return null;
}

/** Prefer the tagged sales rep's QuickBooks login, then the person pushing, else company login. */
async function resolveQbActorUid(
  tenantId: string,
  repLabel: string,
  pusherUid: string
): Promise<string | null> {
  const integration = await loadIntegration(tenantId);
  if (!integration?.realmId) return null;
  const repUid = repLabel ? await findMemberUidByRepLabel(tenantId, repLabel) : null;
  for (const candidate of [repUid, pusherUid]) {
    if (!candidate) continue;
    const snap = await userConnectionRef(tenantId, candidate).get();
    const conn = snap.exists ? (snap.data() as QbUserConnection) : null;
    if (conn?.refreshToken && conn.realmId === integration.realmId && !conn.error) return candidate;
  }
  return null;
}

async function readBearerUid(req: Request): Promise<string> {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw Object.assign(new Error('Missing Authorization bearer token.'), { status: 401 });
  }
  const decoded = await verifyFirebaseIdToken(match[1]);
  return decoded.uid;
}

async function assertAdminOrOwner(tenantId: string, uid: string) {
  const roles = await getMemberRoles(tenantId, uid);
  if (!hasAnyRole(roles, ['owner', 'admin'])) {
    throw Object.assign(new Error('Only owners and admins can manage QuickBooks.'), {
      status: 403
    });
  }
}

async function assertCanPushInvoice(tenantId: string, uid: string) {
  const roles = await getMemberRoles(tenantId, uid);
  if (!hasAnyRole(roles, ['owner', 'admin', 'office', 'sales'])) {
    throw Object.assign(new Error('You do not have permission to sync invoices to QuickBooks.'), {
      status: 403
    });
  }
}

function basicAuthHeader(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
}

async function exchangeToken(params: URLSearchParams): Promise<{
  access_token: string;
  refresh_token: string;
  expires_in: number;
  x_refresh_token_expires_in?: number;
}> {
  const { clientId, clientSecret } = requireQbConfig();
  const res = await fetch(INTUIT_TOKEN, {
    method: 'POST',
    headers: {
      Authorization: basicAuthHeader(clientId, clientSecret),
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: params.toString()
  });
  const data = (await res.json()) as any;
  if (!res.ok) {
    throw new Error(data?.error_description || data?.error || 'QuickBooks token exchange failed.');
  }
  return data;
}

async function loadIntegration(tenantId: string): Promise<QbIntegration | null> {
  const snap = await integrationRef(tenantId).get();
  if (!snap.exists) return null;
  return snap.data() as QbIntegration;
}

async function getValidAccessToken(tenantId: string): Promise<{
  accessToken: string;
  realmId: string;
  integration: QbIntegration;
}> {
  const integration = await loadIntegration(tenantId);
  if (!integration?.accessToken || !integration.refreshToken || !integration.realmId) {
    throw Object.assign(new Error('QuickBooks is not connected for this nursery.'), {
      status: 400
    });
  }

  const actor = qbActor.getStore();
  if (actor?.uid) {
    const userToken = await getUserAccessToken(tenantId, actor.uid, integration.realmId);
    if (userToken) {
      return { accessToken: userToken, realmId: integration.realmId, integration };
    }
  }

  const skewMs = 60_000;
  if (Date.now() < integration.accessTokenExpiresAt - skewMs) {
    return {
      accessToken: integration.accessToken,
      realmId: integration.realmId,
      integration
    };
  }

  const refreshed = await exchangeToken(
    new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: integration.refreshToken
    })
  );

  const next: QbIntegration = {
    ...integration,
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token || integration.refreshToken,
    accessTokenExpiresAt: Date.now() + refreshed.expires_in * 1000,
    refreshTokenExpiresAt: refreshed.x_refresh_token_expires_in
      ? Date.now() + refreshed.x_refresh_token_expires_in * 1000
      : integration.refreshTokenExpiresAt,
    updatedAt: new Date().toISOString()
  };
  await integrationRef(tenantId).set(next, { merge: true });
  return { accessToken: next.accessToken, realmId: next.realmId, integration: next };
}

async function qboRequest<T>(
  tenantId: string,
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  const { accessToken, realmId } = await getValidAccessToken(tenantId);
  const url = `${qbApiBase()}/v3/company/${realmId}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if ((res.status === 401 || res.status === 403) && qbActor.getStore()?.uid) {
    console.warn('[quickbooks] member login rejected; retrying with company login');
    return qbActor.exit(() => qboRequest<T>(tenantId, method, path, body));
  }
  if (!res.ok) {
    const fault = data?.Fault?.Error?.[0];
    // QBO often puts a generic Message ("Invalid String") but the useful part
    // (which field is bad) is in Detail — surface both so errors are diagnosable.
    const message = fault?.Message ? String(fault.Message) : '';
    const detail = fault?.Detail ? String(fault.Detail) : '';
    const code = fault?.code != null ? `code ${fault.code}` : '';
    const element = fault?.element ? `field ${fault.element}` : '';
    const combined = [message, detail, code, element].filter(Boolean).join(' — ');
    const errMessage =
      combined || data?.error || `QuickBooks API error (${res.status})`;
    const err: any = new Error(String(errMessage));
    err.status = res.status;
    if (fault?.code != null) err.qboCode = String(fault.code);
    throw err;
  }
  return data as T;
}

function isQboMissingError(err: any): boolean {
  const code = String(err?.qboCode || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    err?.status === 404 ||
    code === '610' ||
    code === '2500' ||
    msg.includes('object not found') ||
    msg.includes('does not exist')
  );
}

/** Duplicate DocNumber when creating invoices/estimates/credit memos in QBO. */
function isDuplicateDocNumberError(err: any): boolean {
  const code = String(err?.qboCode || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === '6140' ||
    code === '5010' ||
    msg.includes('duplicate document number') ||
    (msg.includes('docnumber') && msg.includes('duplicate')) ||
    (msg.includes('document number') && msg.includes('already'))
  );
}

/** Pull a sequential integer out of a QBO DocNumber (1001, INV-1001, EST-1001, …). */
function parseLooseNumericDocNumber(raw: unknown): number | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  const prefixed = s.match(/^(?:EST|CM|INV)[- ]?(\d+)$/i);
  if (prefixed) {
    const n = Number(prefixed[1]);
    return Number.isFinite(n) ? n : null;
  }
  const digits = s.match(/\d+/g);
  if (!digits?.length) return null;
  const n = Number(digits[digits.length - 1]);
  return Number.isFinite(n) ? n : null;
}

function formatNurseryDocNumber(
  kind: 'invoice' | 'estimate' | 'credit_memo',
  n: number
): string {
  if (kind === 'estimate') return `EST-${n}`;
  if (kind === 'credit_memo') return `CM-${n}`;
  return String(n);
}

function qboDocNumbersEqual(a: unknown, b: unknown): boolean {
  const x = sanitizeQbString(a, 21);
  const y = sanitizeQbString(b, 21);
  if (!x || !y) return !x && !y;
  if (x === y) return true;
  const strip = (s: string) => s.replace(/^(?:INV|EST|CM)[- ]?/i, '');
  return strip(x) === strip(y);
}

async function qboAllowsCustomDocNumbers(tenantId: string): Promise<boolean | null> {
  try {
    const result = await qboRequest<any>(
      tenantId,
      'GET',
      '/preferences?minorversion=65'
    );
    const flag = result?.Preferences?.SalesFormsPrefs?.CustomTxnNumbers;
    return typeof flag === 'boolean' ? flag : null;
  } catch (err: any) {
    console.warn('[quickbooks] could not read CustomTxnNumbers preference', err?.message || err);
    return null;
  }
}

/**
 * Sparse invoice/estimate updates often leave DocNumber unchanged.
 * Write the number in a dedicated follow-up (sparse, then full object).
 */
async function persistQboDocNumber(
  tenantId: string,
  kind: 'invoice' | 'estimate' | 'credit_memo',
  qboId: string,
  requestedRaw: string
): Promise<{ entity: any; docNumber: string | null }> {
  const requested = sanitizeQbString(requestedRaw, 21);
  const spec = qboTxnSpec(kind);
  const latest = await getQboSalesTxn(tenantId, kind, qboId);
  if (!latest?.Id) {
    return { entity: null, docNumber: null };
  }
  if (!requested || qboDocNumbersEqual(latest.DocNumber, requested)) {
    return { entity: latest, docNumber: latest.DocNumber ? String(latest.DocNumber) : requested };
  }

  const attempt = async (body: Record<string, any>) =>
    qboRequest<any>(tenantId, 'POST', `/${spec.path}?minorversion=65`, body);

  const applyFromWrite = (written: any, fallback: any) => {
    const entity = written?.[spec.entity] || fallback;
    return {
      entity,
      docNumber: entity?.DocNumber ? String(entity.DocNumber) : requested
    };
  };

  try {
    const sparseWrite = await attempt({
      Id: String(latest.Id),
      SyncToken: String(latest.SyncToken ?? '0'),
      sparse: true,
      DocNumber: requested
    });
    const sparseEntity = sparseWrite?.[spec.entity];
    if (qboDocNumbersEqual(sparseEntity?.DocNumber ?? latest.DocNumber, requested)) {
      return applyFromWrite(sparseWrite, latest);
    }
  } catch (err) {
    if (isDuplicateDocNumberError(err)) {
      throw Object.assign(
        new Error(
          `QuickBooks already has a document numbered ${requested}. Pick a different invoice number.`
        ),
        { status: 409 }
      );
    }
    console.warn('[quickbooks] sparse DocNumber update failed; trying full update', (err as any)?.message);
  }

  const fresh = (await getQboSalesTxn(tenantId, kind, qboId)) || latest;
  const fullBody = { ...fresh, DocNumber: requested };
  delete fullBody.MetaData;
  delete fullBody.InvoiceLink;
  delete fullBody.time;
  try {
    const fullWrite = await attempt(fullBody);
    const fullEntity = fullWrite?.[spec.entity];
    if (qboDocNumbersEqual(fullEntity?.DocNumber ?? fresh.DocNumber, requested)) {
      return applyFromWrite(fullWrite, fresh);
    }
  } catch (err) {
    if (isDuplicateDocNumberError(err)) {
      throw Object.assign(
        new Error(
          `QuickBooks already has a document numbered ${requested}. Pick a different invoice number.`
        ),
        { status: 409 }
      );
    }
    console.warn('[quickbooks] full DocNumber update failed', (err as any)?.message);
  }

  const after = await getQboSalesTxn(tenantId, kind, qboId);
  if (after && qboDocNumbersEqual(after.DocNumber, requested)) {
    return { entity: after, docNumber: String(after.DocNumber) };
  }

  const custom = await qboAllowsCustomDocNumbers(tenantId);
  if (custom === false) {
    throw Object.assign(
      new Error(
        'QuickBooks is assigning invoice numbers automatically. In QuickBooks: Settings → Account and settings → Sales → Sales form content → turn on Custom transaction numbers, then save the invoice again.'
      ),
      { status: 400 }
    );
  }

  throw Object.assign(
    new Error(
      `QuickBooks kept invoice number ${after?.DocNumber || fresh.DocNumber || '(blank)'} instead of ${requested}. If the invoice is paid or closed in QuickBooks, reopen it and try again.`
    ),
    { status: 400 }
  );
}

/**
 * Highest numeric DocNumber currently used in QuickBooks for this txn type.
 * Used so NurseryOS does not reuse numbers that were issued only in QBO.
 */
async function fetchHighestQboNumericDocNumber(
  tenantId: string,
  kind: 'invoice' | 'estimate' | 'credit_memo'
): Promise<number | null> {
  const entity =
    kind === 'estimate' ? 'Estimate' : kind === 'credit_memo' ? 'CreditMemo' : 'Invoice';
  try {
    const result = await qboRequest<any>(
      tenantId,
      'GET',
      `/query?query=${encodeURIComponent(
        `SELECT DocNumber FROM ${entity} MAXRESULTS 1000`
      )}&minorversion=65`
    );
    const rows = result?.QueryResponse?.[entity] || [];
    let max: number | null = null;
    for (const row of rows) {
      const n = parseLooseNumericDocNumber(row?.DocNumber);
      if (n == null) continue;
      if (max == null || n > max) max = n;
    }
    return max;
  } catch (err: any) {
    console.warn(
      `[quickbooks] could not read highest ${entity} DocNumber:`,
      err?.message || err
    );
    return null;
  }
}

type QboTxnKind = 'invoice' | 'estimate' | 'credit_memo' | 'bill';

function qboTxnSpec(kind: QboTxnKind): { path: string; entity: string; ui: string } {
  switch (kind) {
    case 'estimate':
      return { path: 'estimate', entity: 'Estimate', ui: 'estimate' };
    case 'credit_memo':
      return { path: 'creditmemo', entity: 'CreditMemo', ui: 'creditmemo' };
    case 'bill':
      return { path: 'bill', entity: 'Bill', ui: 'bill' };
    default:
      return { path: 'invoice', entity: 'Invoice', ui: 'invoice' };
  }
}

function salesDocKind(type: unknown): 'invoice' | 'estimate' | 'credit_memo' | null {
  if (type === 'invoice' || type === 'estimate' || type === 'credit_memo') return type;
  return null;
}

async function getQboTxn(
  tenantId: string,
  docType: QboTxnKind,
  qboId: string
): Promise<any | null> {
  const spec = qboTxnSpec(docType);
  const extra = docType === 'invoice' ? '&include=invoiceLink' : '';
  const path = `/${spec.path}/${encodeURIComponent(qboId)}?minorversion=65${extra}`;
  try {
    const check = await qboRequest<any>(tenantId, 'GET', path);
    const entity = check?.[spec.entity];
    return entity?.Id ? entity : null;
  } catch (err) {
    if (isQboMissingError(err)) return null;
    throw err;
  }
}

async function getQboSalesTxn(
  tenantId: string,
  docType: 'invoice' | 'estimate' | 'credit_memo',
  qboId: string
): Promise<any | null> {
  return getQboTxn(tenantId, docType, qboId);
}

async function deleteQboTxn(
  tenantId: string,
  docType: QboTxnKind,
  qboId: string
): Promise<{ deleted: boolean; voided?: boolean; alreadyGone?: boolean }> {
  const existing = await getQboTxn(tenantId, docType, qboId);
  if (!existing) return { deleted: false, alreadyGone: true };

  const spec = qboTxnSpec(docType);
  const body = {
    Id: String(existing.Id),
    SyncToken: String(existing.SyncToken ?? '0')
  };

  try {
    await qboRequest<any>(
      tenantId,
      'POST',
      `/${spec.path}?operation=delete&minorversion=65`,
      body
    );
    return { deleted: true };
  } catch (err) {
    if (isQboMissingError(err)) return { deleted: false, alreadyGone: true };
    if (docType === 'estimate') throw err;
    try {
      const latest = (await getQboTxn(tenantId, docType, qboId)) || existing;
      await qboRequest<any>(
        tenantId,
        'POST',
        `/${spec.path}?operation=void&minorversion=65`,
        {
          Id: String(latest.Id),
          SyncToken: String(latest.SyncToken ?? body.SyncToken)
        }
      );
      return { deleted: false, voided: true };
    } catch (voidErr) {
      if (isQboMissingError(voidErr)) return { deleted: false, alreadyGone: true };
      throw err;
    }
  }
}

function qbAppBase(env?: QbEnvironment): string {
  return (env || qbEnv()) === 'production'
    ? 'https://app.qbo.intuit.com'
    : 'https://app.sandbox.qbo.intuit.com';
}

function qbTxnOpenUrl(
  env: QbEnvironment | undefined,
  docType: QboTxnKind,
  txnId: string,
  realmId?: string | null
): string {
  const path = qboTxnSpec(docType).ui;
  const base = qbAppBase(env);
  // Include company switch so the browser opens the connected realm, not whatever
  // company the user last viewed (otherwise txnId can show a totally different invoice).
  if (realmId) {
    const navigationURL = `${path}?txnId=${encodeURIComponent(txnId)}`;
    return `${base}/app/switchCompany?companyId=${encodeURIComponent(
      realmId
    )}&navigationURL=${encodeURIComponent(navigationURL)}`;
  }
  return `${base}/app/${path}?txnId=${encodeURIComponent(txnId)}`;
}

function escapeQboQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * QuickBooks rejects strings with control characters or certain non-ASCII
 * symbols ("Invalid String. The String may contain unsupported or illegal
 * chars."). Strip control chars, normalize common typographic characters to
 * plain ASCII, and drop anything outside the safe printable range.
 */
function sanitizeQbString(value: unknown, maxLen = 4000): string {
  let out = String(value ?? '');
  // Normalize common “smart” punctuation and symbols to ASCII equivalents.
  out = out
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2015]/g, '-')
    .replace(/[\u2022\u00B7\u2043\u2219]/g, '-')
    .replace(/\u2026/g, '...');
  // Remove control characters except tab / newline / carriage return.
  out = out.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  // Drop any remaining characters outside the basic printable ASCII range.
  out = out.replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '');
  return out.trim().slice(0, maxLen);
}

/**
 * QuickBooks names (Customer DisplayName / CompanyName, Item Name) additionally
 * forbid a colon — it's reserved as the parent:sub-customer / sub-item
 * separator — and can't contain tabs/newlines. Apply the general string
 * sanitizer, then strip those reserved characters so names never trigger
 * "Element contains invalid characters".
 */
function sanitizeQbName(value: unknown, maxLen = 100): string {
  return sanitizeQbString(value, maxLen)
    .replace(/[:\t\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sizeToQbNameSuffix(containerSize: string): string[] {
  const size = String(containerSize || '').trim();
  const out: string[] = [];
  if (!size) return out;
  const hash = size.match(/^#(\d+)$/);
  if (hash) {
    // Prefer QuickBooks product-list style names first
    out.push(`${hash[1]} gal.`);
    out.push(`${hash[1]} gal`);
    out.push(size);
    out.push(`${hash[1]}g`);
  } else if (/^b\s*&\s*b$/i.test(size)) {
    out.push('B&B');
  } else if (/^tray$/i.test(size)) {
    out.push('18ct. Flat');
    out.push('Flat');
    out.push('Tray');
  } else if (/"$/.test(size)) {
    out.push(size);
  } else {
    out.push(size);
  }
  return [...new Set(out)];
}

function preferredQbItemName(plantName: string, containerSize: string): string {
  const plant = String(plantName || '').trim() || 'Plant';
  const suffix = sizeToQbNameSuffix(containerSize)[0];
  const full = suffix ? `${plant} ${suffix}` : plant;
  // Item Name can't contain a colon (sub-item separator) or control chars.
  return sanitizeQbName(full, 100) || 'Plant';
}

async function getIncomeAccountId(tenantId: string): Promise<string> {
  const accounts = await qboRequest<any>(
    tenantId,
    'GET',
    `/query?query=${encodeURIComponent(
      "SELECT * FROM Account WHERE AccountType = 'Income' MAXRESULTS 1"
    )}&minorversion=65`
  );
  const accountId = accounts?.QueryResponse?.Account?.[0]?.Id;
  if (!accountId) {
    throw new Error(
      'QuickBooks needs an Income account to create products. Add one in QBO, then retry.'
    );
  }
  return String(accountId);
}

/** Expense / COGS account for vendor bill lines (AccountBasedExpenseLineDetail). */
async function getExpenseAccountId(tenantId: string): Promise<string> {
  const queries = [
    "SELECT * FROM Account WHERE AccountType = 'Cost of Goods Sold' AND Active = true MAXRESULTS 5",
    "SELECT * FROM Account WHERE AccountSubType = 'SuppliesMaterialsCogs' AND Active = true MAXRESULTS 5",
    "SELECT * FROM Account WHERE AccountType = 'Expense' AND Active = true MAXRESULTS 5"
  ];
  for (const q of queries) {
    try {
      const accounts = await qboRequest<any>(
        tenantId,
        'GET',
        `/query?query=${encodeURIComponent(q)}&minorversion=65`
      );
      const list = accounts?.QueryResponse?.Account || [];
      const preferred =
        list.find((a: any) => /cost of goods|cogs|plants|supplies|inventory/i.test(String(a.Name || ''))) ||
        list[0];
      if (preferred?.Id) return String(preferred.Id);
    } catch {
      // try next query
    }
  }
  throw new Error(
    'QuickBooks needs a Cost of Goods Sold or Expense account to push vendor bills. Add one in QBO, then retry.'
  );
}

async function findOrCreateVendor(
  tenantId: string,
  vendor: {
    id?: string;
    name?: string;
    contactEmail?: string;
    phone?: string;
    billingAddress?: string;
    qboVendorId?: string | null;
  }
): Promise<{ id: string; displayName: string }> {
  const displayName = sanitizeQbName(vendor.name || '', 100);
  if (!displayName) {
    throw Object.assign(new Error('Vendor is missing a name.'), { status: 400 });
  }

  const existingQboId = String(vendor.qboVendorId || '').trim();
  if (existingQboId) {
    try {
      const check = await qboRequest<any>(
        tenantId,
        'GET',
        `/vendor/${existingQboId}?minorversion=65`
      );
      if (check?.Vendor?.Id) {
        return {
          id: String(check.Vendor.Id),
          displayName: String(check.Vendor.DisplayName || displayName)
        };
      }
    } catch {
      // fall through to lookup / create
    }
  }

  const query = encodeURIComponent(
    `select * from Vendor where DisplayName = '${escapeQboQueryValue(displayName)}' MAXRESULTS 1`
  );
  try {
    const search = await qboRequest<any>(
      tenantId,
      'GET',
      `/query?query=${query}&minorversion=65`
    );
    const existing = search?.QueryResponse?.Vendor?.[0];
    if (existing?.Id) {
      return { id: String(existing.Id), displayName: String(existing.DisplayName || displayName) };
    }
  } catch {
    // Fall through to create
  }

  const vendorPayload: Record<string, unknown> = {
    DisplayName: displayName,
    CompanyName: displayName
  };
  if (vendor.contactEmail) {
    vendorPayload.PrimaryEmailAddr = { Address: String(vendor.contactEmail).slice(0, 100) };
  }
  if (vendor.phone) {
    vendorPayload.PrimaryPhone = { FreeFormNumber: String(vendor.phone).slice(0, 30) };
  }
  if (vendor.billingAddress) {
    vendorPayload.BillAddr = { Line1: sanitizeQbString(vendor.billingAddress, 500) };
  }
  const created = await qboRequest<any>(
    tenantId,
    'POST',
    '/vendor?minorversion=65',
    vendorPayload
  );
  const id = created?.Vendor?.Id;
  if (!id) throw new Error('QuickBooks did not return a vendor id.');
  return { id: String(id), displayName };
}

function toQboDate(value: unknown): string | null {
  if (value == null || value === '') return null;
  const raw = String(value).trim();
  // Already YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function mapVendorBillToQboBill(params: {
  bill: Record<string, any>;
  vendorRefId: string;
  expenseAccountId: string;
}) {
  const { bill, vendorRefId, expenseAccountId } = params;
  const rawItems = Array.isArray(bill.items) ? bill.items : [];
  const lines: any[] = [];

  for (let index = 0; index < rawItems.length; index += 1) {
    const item = rawItems[index] || {};
    const plantName = sanitizeQbString(item.plantName || item.name || '', 4000);
    const containerSize = sanitizeQbString(item.containerSize || item.size || '', 100);
    const qty = Number(item.quantity ?? item.qty) || 0;
    const unitCost = Number(item.unitCost ?? item.cost ?? item.unitPrice) || 0;
    const amount = Math.round(qty * unitCost * 100) / 100;
    // Account-based expense lines need a positive Amount; qty/unit belong in Description only.
    if (!(amount > 0)) continue;

    const category = sanitizeQbString(item.category || '', 100);
    const descParts = [plantName, containerSize ? `(${containerSize})` : '', category ? `- ${category}` : '']
      .filter(Boolean)
      .join(' ');
    const description = sanitizeQbString(
      qty > 0
        ? `${descParts || `Line ${index + 1}`} - ${qty} @ $${unitCost.toFixed(2)}`
        : descParts || `Line ${index + 1}`,
      4000
    );

    lines.push({
      DetailType: 'AccountBasedExpenseLineDetail',
      Amount: amount,
      Description: description,
      // Do NOT send Qty/UnitPrice here — QBO rejects them on AccountBasedExpenseLineDetail.
      AccountBasedExpenseLineDetail: {
        AccountRef: { value: expenseAccountId }
      }
    });
  }

  const freight = Number(bill.freightCharge) || 0;
  if (freight > 0) {
    lines.push({
      DetailType: 'AccountBasedExpenseLineDetail',
      Amount: Math.round(freight * 100) / 100,
      Description: 'Freight',
      AccountBasedExpenseLineDetail: {
        AccountRef: { value: expenseAccountId }
      }
    });
  }

  // QBO bill expense lines must be positive, so spread the vendor discount across lines.
  const linesTotal = lines.reduce((sum, l) => sum + l.Amount, 0);
  const discount = Math.min(Math.abs(Number(bill.discountAmount) || 0), linesTotal);
  if (discount > 0 && linesTotal > 0) {
    let remainingCents = Math.round(discount * 100);
    lines.forEach((line, i) => {
      const cents = Math.round(line.Amount * 100);
      const share =
        i === lines.length - 1
          ? Math.min(remainingCents, cents)
          : Math.min(cents, Math.round((discount * 100 * cents) / Math.round(linesTotal * 100)));
      remainingCents -= share;
      line.Amount = (cents - share) / 100;
    });
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!(lines[i].Amount > 0)) lines.splice(i, 1);
    }
  }

  if (lines.length === 0) {
    const total = Number(bill.grandTotal) || Number(bill.subtotal) || 0;
    if (!(total > 0)) {
      throw Object.assign(
        new Error('This bill has no line items or total to push to QuickBooks.'),
        { status: 400 }
      );
    }
    lines.push({
      DetailType: 'AccountBasedExpenseLineDetail',
      Amount: Math.round(total * 100) / 100,
      Description: sanitizeQbString(bill.notes || bill.billNumber || 'Vendor bill', 4000),
      AccountBasedExpenseLineDetail: {
        AccountRef: { value: expenseAccountId }
      }
    });
  }

  const docNumber = sanitizeQbString(
    bill.vendorInvoiceNumber || bill.billNumber || '',
    21
  );
  const noteParts = [
    bill.billNumber ? `NurseryOS ${bill.billNumber}` : null,
    bill.poNumber ? `PO ${bill.poNumber}` : null,
    discount > 0 ? `Vendor discount $${discount.toFixed(2)} applied` : null,
    bill.notes ? String(bill.notes) : null
  ].filter(Boolean);
  const txnDate = toQboDate(bill.billDate) || new Date().toISOString().slice(0, 10);
  const dueDate = toQboDate(bill.dueDate);

  return {
    VendorRef: { value: vendorRefId },
    TxnDate: txnDate,
    ...(dueDate ? { DueDate: dueDate } : {}),
    ...(docNumber ? { DocNumber: docNumber } : {}),
    ...(noteParts.length
      ? { PrivateNote: sanitizeQbString(noteParts.join(' - '), 4000) }
      : {}),
    Line: lines
  };
}

async function findItemByExactName(tenantId: string, name: string): Promise<string | null> {
  const query = encodeURIComponent(
    `select * from Item where Name = '${escapeQboQueryValue(name)}' MAXRESULTS 1`
  );
  const search = await qboRequest<any>(
    tenantId,
    'GET',
    `/query?query=${query}&minorversion=65`
  );
  const existing = search?.QueryResponse?.Item?.[0];
  return existing?.Id ? String(existing.Id) : null;
}

/**
 * Use a real Product/Service per plant (so QBO Product column shows the plant name),
 * matching existing QB catalog names when possible, otherwise creating a Service item.
 */
async function findOrCreateItemForLine(
  tenantId: string,
  plantName: string,
  containerSize: string,
  incomeAccountId: string
): Promise<string> {
  const plant = String(plantName || '').trim();
  if (!plant) {
    throw new Error('Invoice line is missing a plant name.');
  }

  const candidates: string[] = [];
  for (const suffix of sizeToQbNameSuffix(containerSize)) {
    candidates.push(`${plant} ${suffix}`);
  }
  candidates.push(plant);

  for (const name of candidates) {
    try {
      const id = await findItemByExactName(tenantId, name.slice(0, 100));
      if (id) return id;
    } catch {
      // try next
    }
  }

  const createName = preferredQbItemName(plant, containerSize);
  // If create name was already tried and missing, create it now.
  try {
    const existing = await findItemByExactName(tenantId, createName);
    if (existing) return existing;
  } catch {
    // continue to create
  }

  const created = await qboRequest<any>(tenantId, 'POST', '/item?minorversion=65', {
    Name: createName,
    Type: 'Service',
    IncomeAccountRef: { value: incomeAccountId }
  });
  const id = created?.Item?.Id;
  if (!id) {
    throw new Error(`Could not create QuickBooks product “${createName}”.`);
  }
  return String(id);
}

const surchargeInfoCache = new Map<string, { at: number; info: any | null }>();
const SURCHARGE_CACHE_MS = 6 * 60 * 60 * 1000;

/**
 * QBO does not apply the company "pass card fee to customer" (surcharge) default to
 * API-created invoices, and Preferences doesn't expose it. Mirror the setting from the
 * most recent invoice that carries EnabledSurchargeInfo (minorversion 75+); null when
 * the company has never used surcharging.
 */
async function getCompanySurchargeInfo(tenantId: string): Promise<any | null> {
  const cached = surchargeInfoCache.get(tenantId);
  if (cached && Date.now() - cached.at < SURCHARGE_CACHE_MS) return cached.info;
  let info: any | null = null;
  try {
    const q = 'select * from Invoice ORDERBY MetaData.CreateTime DESC MAXRESULTS 100';
    const res = await qboRequest<any>(
      tenantId,
      'GET',
      `/query?query=${encodeURIComponent(q)}&minorversion=75`
    );
    const invoices: any[] = res?.QueryResponse?.Invoice || [];
    const source = invoices.find((inv) => inv?.EnabledSurchargeInfo);
    if (source) {
      const s = source.EnabledSurchargeInfo;
      info = {
        Enabled: Boolean(s.Enabled),
        Card: { Enabled: Boolean(s.Card?.Enabled) },
        ACH: { Enabled: Boolean(s.ACH?.Enabled) }
      };
    }
  } catch (err: any) {
    console.warn('[quickbooks] could not read surcharge setting', err?.message || err);
  }
  surchargeInfoCache.set(tenantId, { at: Date.now(), info });
  return info;
}

/**
 * QuickBooks Online has no native PO field on invoices — the "P.O. Number" that
 * appears on sales forms is a company-defined sales custom field. Look it up so we
 * can populate the matching CustomField (DefinitionId 1-3) on the transaction.
 */
async function getPoCustomFieldDefinition(
  tenantId: string
): Promise<{ definitionId: string; name: string } | null> {
  return findSalesCustomFieldDefinition(tenantId, (label) =>
    /\bp\.?\s*o\.?\b|purchase\s*order/i.test(label)
  );
}

/** Sales-form custom field used for the sales rep (e.g. "Sales Rep", "Rep", migrated tag group). */
async function getSalesRepCustomFieldDefinition(
  tenantId: string
): Promise<{ definitionId: string; name: string } | null> {
  return findSalesCustomFieldDefinition(tenantId, (label) =>
    /sales\s*rep|^rep\b|salesperson|sales\s*person/i.test(label.trim())
  );
}

async function findSalesCustomFieldDefinition(
  tenantId: string,
  matches: (label: string) => boolean
): Promise<{ definitionId: string; name: string } | null> {
  try {
    const prefs = await qboRequest<any>(
      tenantId,
      'GET',
      `/query?query=${encodeURIComponent('select * from Preferences')}&minorversion=65`
    );
    const pref = prefs?.QueryResponse?.Preferences?.[0];
    const groups = pref?.SalesFormsPrefs?.CustomField;
    if (!Array.isArray(groups)) return null;

    const entries: Array<{ Name?: string; StringValue?: string; BooleanValue?: boolean }> = [];
    for (const group of groups) {
      const inner = group?.CustomField;
      if (Array.isArray(inner)) entries.push(...inner);
    }

    const names = new Map<string, string>();
    const enabled = new Map<string, boolean>();
    for (const entry of entries) {
      const name = String(entry?.Name || '');
      const nameMatch = name.match(/SalesCustomName(\d)/i);
      if (nameMatch && entry?.StringValue) {
        names.set(nameMatch[1], String(entry.StringValue));
      }
      const useMatch = name.match(/UseSalesCustom(\d)/i);
      if (useMatch) {
        enabled.set(useMatch[1], entry?.BooleanValue === true || String(entry?.StringValue) === 'true');
      }
    }

    for (const [slot, label] of names) {
      if (enabled.get(slot) !== false && matches(label)) {
        return { definitionId: slot, name: label };
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchCompanyName(tenantId: string, realmId: string): Promise<string | null> {
  try {
    const info = await qboRequest<any>(
      tenantId,
      'GET',
      `/companyinfo/${realmId}?minorversion=65`
    );
    return info?.CompanyInfo?.CompanyName || info?.CompanyInfo?.LegalName || null;
  } catch {
    return null;
  }
}

async function fetchCompanyCountry(tenantId: string): Promise<string> {
  try {
    const integration = await loadIntegration(tenantId);
    if (!integration?.realmId) return 'US';
    const info = await qboRequest<any>(
      tenantId,
      'GET',
      `/companyinfo/${integration.realmId}?minorversion=65`
    );
    return String(info?.CompanyInfo?.Country || 'US').toUpperCase();
  } catch {
    return 'US';
  }
}

function taxRateFromCode(taxCode: any, rateById: Map<string, number>): number {
  const details = taxCode?.SalesTaxRateList?.TaxRateDetail || [];
  let sum = 0;
  for (const detail of details) {
    const id = String(detail?.TaxRateRef?.value || '');
    if (!id) continue;
    const value = rateById.get(id);
    if (typeof value === 'number' && Number.isFinite(value)) sum += value;
  }
  return sum;
}

async function findMatchingSalesTax(
  tenantId: string,
  ratePercent: number
): Promise<{ taxCodeId: string; taxRateId: string | null; percent: number } | null> {
  try {
    const [codesRes, ratesRes] = await Promise.all([
      qboRequest<any>(
        tenantId,
        'GET',
        `/query?query=${encodeURIComponent(
          'SELECT * FROM TaxCode MAXRESULTS 100'
        )}&minorversion=65`
      ),
      qboRequest<any>(
        tenantId,
        'GET',
        `/query?query=${encodeURIComponent(
          'SELECT * FROM TaxRate MAXRESULTS 100'
        )}&minorversion=65`
      )
    ]);
    const codes = codesRes?.QueryResponse?.TaxCode || [];
    const rates = ratesRes?.QueryResponse?.TaxRate || [];
    const rateById = new Map<string, number>();
    for (const rate of rates) {
      if (!rate?.Id) continue;
      const value = Number(rate.RateValue);
      if (Number.isFinite(value)) rateById.set(String(rate.Id), value);
    }

    const candidates = codes.filter((code: any) => {
      if (!code?.Id) return false;
      if (code.Active === false) return false;
      const name = String(code.Name || '').toUpperCase();
      if (name === 'NON' || name === 'EXEMPT') return false;
      return Boolean(code.SalesTaxRateList?.TaxRateDetail?.length);
    });
    if (candidates.length === 0) return null;

    let best: { taxCode: any; percent: number; distance: number } | null = null;
    for (const code of candidates) {
      const percent = taxRateFromCode(code, rateById);
      const distance = Math.abs(percent - ratePercent);
      if (!best || distance < best.distance) {
        best = { taxCode: code, percent, distance };
      }
    }
    if (!best) return null;
    const taxRateId = String(
      best.taxCode?.SalesTaxRateList?.TaxRateDetail?.[0]?.TaxRateRef?.value || ''
    );
    return {
      taxCodeId: String(best.taxCode.Id),
      taxRateId: taxRateId || null,
      percent: best.percent || ratePercent
    };
  } catch (err) {
    console.warn('[quickbooks] tax code lookup failed', (err as any)?.message || err);
    return null;
  }
}

function applyLineTaxCodes(
  lines: any[],
  params: { isUs: boolean; taxable: boolean; taxCodeId?: string | null }
) {
  for (const line of lines) {
    if (line?.DetailType !== 'SalesItemLineDetail' || !line.SalesItemLineDetail) continue;
    const isShipping = String(line.SalesItemLineDetail.ItemRef?.value || '') === 'SHIPPING_ITEM_ID';
    if (params.isUs) {
      line.SalesItemLineDetail.TaxCodeRef = {
        value: params.taxable && !isShipping ? 'TAX' : 'NON'
      };
    } else if (params.taxCodeId) {
      line.SalesItemLineDetail.TaxCodeRef = {
        value: params.taxable && !isShipping ? params.taxCodeId : params.taxCodeId
      };
    }
  }
}

async function applySalesTaxToPayload(
  tenantId: string,
  doc: Record<string, any>,
  payload: Record<string, any>
): Promise<void> {
  const lines = Array.isArray(payload.Line) ? payload.Line : [];
  const rate = Number(doc.taxRate) || 0;
  const discount = Number(doc.discount) || 0;
  const subtotal = Number(doc.subtotal) || 0;
  const taxableAmount = Math.max(0, subtotal - Math.min(subtotal, discount));
  const storedTax = Number(doc.salesTax);
  const totalTax =
    Number.isFinite(storedTax) && storedTax >= 0
      ? Math.round(storedTax * 100) / 100
      : Math.round(((taxableAmount * rate) / 100) * 100) / 100;
  const country = await fetchCompanyCountry(tenantId);
  const isUs = country === 'US' || country === 'USA';
  const taxable = rate > 0 || totalTax > 0.009;
  const match = taxable ? await findMatchingSalesTax(tenantId, rate || 0) : null;

  applyLineTaxCodes(lines, {
    isUs,
    taxable,
    taxCodeId: match?.taxCodeId || null
  });

  if (!taxable) return;

  const txnTax: Record<string, any> = { TotalTax: totalTax };
  if (match?.taxCodeId) {
    txnTax.TxnTaxCodeRef = { value: match.taxCodeId };
  }
  if (match?.taxRateId) {
    txnTax.TaxLine = [
      {
        Amount: totalTax,
        DetailType: 'TaxLineDetail',
        TaxLineDetail: {
          TaxRateRef: { value: match.taxRateId },
          PercentBased: true,
          TaxPercent: match.percent || rate,
          NetAmountTaxable: Math.round(taxableAmount * 100) / 100
        }
      }
    ];
  }
  payload.TxnTaxDetail = txnTax;
}

async function getBankAccountId(tenantId: string): Promise<string | null> {
  const queries = [
    "SELECT * FROM Account WHERE AccountType = 'Bank' AND Active = true MAXRESULTS 20",
    "SELECT * FROM Account WHERE AccountSubType = 'Checking' AND Active = true MAXRESULTS 10"
  ];
  for (const q of queries) {
    try {
      const accounts = await qboRequest<any>(
        tenantId,
        'GET',
        `/query?query=${encodeURIComponent(q)}&minorversion=65`
      );
      const list = accounts?.QueryResponse?.Account || [];
      const preferred =
        list.find((a: any) => /check|operating|business|payroll/i.test(String(a.Name || ''))) ||
        list[0];
      if (preferred?.Id) return String(preferred.Id);
    } catch {
      // try next query
    }
  }
  return null;
}

async function getCreditCardAccountId(tenantId: string): Promise<string | null> {
  try {
    const accounts = await qboRequest<any>(
      tenantId,
      'GET',
      `/query?query=${encodeURIComponent(
        "SELECT * FROM Account WHERE AccountType = 'Credit Card' AND Active = true MAXRESULTS 10"
      )}&minorversion=65`
    );
    const list = accounts?.QueryResponse?.Account || [];
    return list[0]?.Id ? String(list[0].Id) : null;
  } catch {
    return null;
  }
}

function linkedQboPaymentId(invoice: any): string | null {
  const linked = Array.isArray(invoice?.LinkedTxn) ? invoice.LinkedTxn : [];
  const payment = linked.find((lt: any) => lt?.TxnType === 'Payment' && lt?.TxnId);
  return payment ? String(payment.TxnId) : null;
}

/**
 * Create a QBO Payment (Receive Payment) for a NurseryOS invoice that is paid
 * and was previously pushed (`qboInvoiceId`). Safe to call multiple times.
 */
export async function syncPaidInvoicePaymentToQbo(
  tenantId: string,
  documentId: string,
  opts?: { uid?: string }
): Promise<{
  synced: boolean;
  skipped?: boolean;
  reason?: string;
  qboPaymentId?: string;
}> {
  if (!isFirebaseAdminConfigured()) {
    return { synced: false, skipped: true, reason: 'firebase_admin' };
  }

  let integration: QbIntegration | null = null;
  try {
    integration = await loadIntegration(tenantId);
  } catch {
    return { synced: false, skipped: true, reason: 'not_connected' };
  }
  if (!integration?.realmId) {
    return { synced: false, skipped: true, reason: 'not_connected' };
  }

  const docRef = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
  const snap = await docRef.get();
  if (!snap.exists) {
    return { synced: false, skipped: true, reason: 'missing_document' };
  }
  let doc = snap.data() || {};
  if (doc.type !== 'invoice') {
    return { synced: false, skipped: true, reason: 'not_invoice' };
  }
  let recordedInfo = recordedInvoiceCash(doc);
  if (recordedInfo.amount <= 0.009) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const retried = await docRef.get();
    doc = retried.data() || doc;
    recordedInfo = recordedInvoiceCash(doc);
  }
  if (recordedInfo.amount <= 0.009) {
    return { synced: false, skipped: true, reason: 'not_paid' };
  }

  let qboInvoiceId = String(doc.qboInvoiceId || '').trim();
  if (!qboInvoiceId && opts?.uid) {
    await pushDocumentToQboInternal(tenantId, documentId, opts.uid);
    const refreshed = await docRef.get();
    const refreshedDoc = refreshed.data() || {};
    qboInvoiceId = String(refreshedDoc.qboInvoiceId || '').trim();
  }
  if (!qboInvoiceId) {
    return { synced: false, skipped: true, reason: 'invoice_not_pushed' };
  }

  const invRes = await qboRequest<any>(
    tenantId,
    'GET',
    `/invoice/${qboInvoiceId}?minorversion=65`
  );
  const invoice = invRes?.Invoice;
  if (!invoice?.Id) {
    throw Object.assign(new Error('QuickBooks invoice not found for payment sync.'), {
      status: 404
    });
  }
  const customerId = String(invoice.CustomerRef?.value || '').trim();
  if (!customerId) {
    throw Object.assign(new Error('QuickBooks invoice is missing a customer.'), { status: 400 });
  }

  const linkedPaymentIds = (Array.isArray(invoice.LinkedTxn) ? invoice.LinkedTxn : [])
    .filter((linked: any) => linked?.TxnType === 'Payment' && linked?.TxnId)
    .map((linked: any) => String(linked.TxnId));
  const qboPayments = linkedPaymentIds.length
    ? await fetchQboEntitiesById(tenantId, 'Payment', linkedPaymentIds)
    : [];
  const qboCash = qboCashForInvoice(invoice, qboPayments as QboPaymentLike[]);
  const previouslySynced = previouslySyncedInvoiceCash(doc, recordedInfo.amount);
  const cash = unsyncedInvoiceCash({
    recorded: recordedInfo.amount,
    explicit: recordedInfo.explicit,
    previouslySynced,
    qboCash
  });
  const balance = invoice.Balance != null ? Number(invoice.Balance) : null;
  if (cash <= 0.009) {
    const existingPaymentId = linkedQboPaymentId(invoice);
    const alreadyThere = Boolean(
      doc.qboPaymentId || existingPaymentId || qboCash > 0.009 || previouslySynced > 0.009
    );
    if (!alreadyThere) return { synced: false, skipped: true, reason: 'not_paid' };
    const now = new Date().toISOString();
    const closed = balance != null && Number.isFinite(balance) && balance <= 0.009;
    await docRef.set(
      {
        ...(existingPaymentId && !doc.qboPaymentId ? { qboPaymentId: existingPaymentId } : {}),
        qboPaymentSyncedAt: now,
        ...(closed ? { qboPaymentNote: null } : {}),
        ...(recordedInfo.explicit
          ? { qboSyncedPaymentAmount: roundMoney(Math.max(previouslySynced, qboCash)) }
          : {}),
        updatedAt: now
      },
      { merge: true }
    );
    return {
      synced: true,
      skipped: true,
      reason: doc.qboPaymentId ? 'already_synced' : 'already_paid_in_qbo',
      ...((doc.qboPaymentId || existingPaymentId)
        ? { qboPaymentId: String(doc.qboPaymentId || existingPaymentId) }
        : {})
    };
  }

  const split = splitReceivePayment(cash, balance != null && Number.isFinite(balance) ? balance : null);
  if (split.total <= 0.009) {
    return { synced: false, skipped: true, reason: 'invalid_amount' };
  }

  const syncedCash = roundMoney(Math.max(previouslySynced, qboCash) + split.total);
  const invoiceTotal = roundMoney(Number(doc.grandTotal) || 0);
  const overpaidAmount = roundMoney(Math.max(0, syncedCash - invoiceTotal));

  // The invoice is already closed. Add the extra onto the payment QuickBooks
  // already has so it shows as credit, instead of a second payment.
  if (split.applied <= 0.009 && split.unapplied > 0.009 && qboPayments.length > 0) {
    const existing =
      qboPayments.find((payment) => String(payment.Id || '') === String(doc.qboPaymentId || '')) ||
      qboPayments.find((payment) => paymentOwnerInvoiceId(payment) === String(invoice.Id)) ||
      qboPayments[0];
    const currentTotal = roundMoney(Number(existing?.TotalAmt) || 0);
    if (existing?.Id && currentTotal > 0.009) {
      try {
        const raised = await qboRequest<any>(tenantId, 'POST', '/payment?minorversion=65', {
          Id: String(existing.Id),
          SyncToken: String((existing as { SyncToken?: string }).SyncToken ?? '0'),
          sparse: true,
          CustomerRef:
            (existing as { CustomerRef?: { value?: string } }).CustomerRef?.value
              ? (existing as { CustomerRef: { value: string } }).CustomerRef
              : { value: customerId },
          TotalAmt: roundMoney(currentTotal + split.unapplied),
          ...(Array.isArray(existing.Line) && existing.Line.length ? { Line: existing.Line } : {})
        });
        const paymentId = raised?.Payment?.Id ? String(raised.Payment.Id) : String(existing.Id);
        const now = new Date().toISOString();
        await docRef.set(
          {
            qboPaymentId: paymentId,
            qboPaymentSyncedAt: now,
            qboPaymentSyncedByUserId: opts?.uid || 'system',
            qboPaymentNote: null,
            qboSyncedPaymentAmount: syncedCash,
            overpaidAmount,
            updatedAt: now
          },
          { merge: true }
        );
        return { synced: true, qboPaymentId: paymentId };
      } catch (err) {
        console.warn(
          '[quickbooks] could not add the overpayment to the existing payment',
          err instanceof Error ? err.message : err
        );
      }
    }
  }

  const txnDate = String(doc.paidAt || new Date().toISOString()).slice(0, 10);
  const method = String(doc.paymentMethod || 'payment');
  const refNum = String(doc.paymentReference || doc.stripePaymentIntentId || '')
    .trim()
    .slice(0, 21);
  const privateNote = `NurseryOS · ${method}${
    doc.stripePaymentIntentId ? ` · ${doc.stripePaymentIntentId}` : ''
  }${split.unapplied > 0.009 ? ` · $${split.unapplied.toFixed(2)} credit` : ''}`.slice(0, 4000);

  const paymentBody: Record<string, unknown> = {
    TotalAmt: split.total,
    CustomerRef: { value: customerId },
    TxnDate: txnDate,
    PrivateNote: privateNote
  };
  if (split.applied > 0.009) {
    paymentBody.Line = [
      {
        Amount: split.applied,
        LinkedTxn: [
          {
            TxnId: qboInvoiceId,
            TxnType: 'Invoice'
          }
        ]
      }
    ];
  }
  let created: any;
  try {
    created = await qboRequest<any>(tenantId, 'POST', '/payment?minorversion=65', {
      ...paymentBody,
      ...(refNum ? { PaymentRefNum: refNum } : {})
    });
  } catch (err) {
    if (!refNum || !isDuplicateDocNumberError(err)) throw err;
    created = await qboRequest<any>(tenantId, 'POST', '/payment?minorversion=65', {
      ...paymentBody,
      PrivateNote: `${privateNote} · Ref ${refNum}`.slice(0, 4000)
    });
  }

  const paymentId = created?.Payment?.Id ? String(created.Payment.Id) : null;
  if (!paymentId) {
    throw new Error('QuickBooks did not return a payment id.');
  }

  const now = new Date().toISOString();
  await docRef.set(
    {
      qboPaymentId: paymentId,
      qboPaymentSyncedAt: now,
      qboPaymentSyncedByUserId: opts?.uid || 'system',
      qboPaymentNote: null,
      qboSyncedPaymentAmount: syncedCash,
      overpaidAmount,
      updatedAt: now
    },
    { merge: true }
  );

  return { synced: true, qboPaymentId: paymentId };
}

/**
 * One QuickBooks Receive Payment applied to several NurseryOS invoices
 * (one check or ACH covering more than one invoice).
 */
export async function syncPaidInvoicePaymentBatchToQbo(
  tenantId: string,
  documentIds: string[],
  opts?: { uid?: string }
): Promise<{
  synced: boolean;
  skipped?: boolean;
  reason?: string;
  qboPaymentId?: string;
}> {
  const ids = [...new Set(documentIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (ids.length <= 1) {
    return syncPaidInvoicePaymentToQbo(tenantId, ids[0] || '', opts);
  }

  type ReadyLine = {
    documentId: string;
    qboInvoiceId: string;
    amount: number;
    customerId: string;
    syncedBase: number;
  };
  const lines: ReadyLine[] = [];
  const ownPaymentIds: string[] = [];
  let txnDate = new Date().toISOString().slice(0, 10);
  let method = 'payment';
  let refNum = '';

  for (const documentId of ids) {
    const docRef = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
    let snap = await docRef.get();
    if (!snap.exists) {
      return { synced: false, skipped: true, reason: 'missing_document' };
    }
    let data = snap.data() || {};
    if (String(data.type || '') !== 'invoice') {
      return { synced: false, skipped: true, reason: 'not_invoice' };
    }
    if (String(data.paymentStatus || '') !== 'paid') {
      await new Promise((resolve) => setTimeout(resolve, 400));
      snap = await docRef.get();
      data = snap.data() || {};
      if (String(data.paymentStatus || '') !== 'paid') {
        return { synced: false, skipped: true, reason: 'not_paid' };
      }
    }
    let qboInvoiceId = String(data.qboInvoiceId || '').trim();
    if (!qboInvoiceId && opts?.uid) {
      await pushDocumentToQboInternal(tenantId, documentId, opts.uid);
      snap = await docRef.get();
      data = snap.data() || {};
      qboInvoiceId = String(data.qboInvoiceId || '').trim();
    }
    if (!qboInvoiceId) {
      return { synced: false, skipped: true, reason: 'invoice_not_pushed' };
    }
    const invRes = await qboRequest<any>(
      tenantId,
      'GET',
      `/invoice/${qboInvoiceId}?minorversion=65`
    );
    const invoice = invRes?.Invoice;
    if (!invoice?.Id) {
      throw Object.assign(new Error('QuickBooks invoice not found for payment sync.'), {
        status: 404
      });
    }
    const customerId = String(invoice.CustomerRef?.value || '').trim();
    if (!customerId) {
      throw Object.assign(new Error('QuickBooks invoice is missing a customer.'), { status: 400 });
    }
    const recordedInfo = recordedInvoiceCash(data);
    const linkedPaymentIds = (Array.isArray(invoice.LinkedTxn) ? invoice.LinkedTxn : [])
      .filter((linked: any) => linked?.TxnType === 'Payment' && linked?.TxnId)
      .map((linked: any) => String(linked.TxnId));
    const qboPayments = linkedPaymentIds.length
      ? await fetchQboEntitiesById(tenantId, 'Payment', linkedPaymentIds)
      : [];
    const qboCash = qboCashForInvoice(invoice, qboPayments as QboPaymentLike[]);
    const previouslySynced = previouslySyncedInvoiceCash(data, recordedInfo.amount);
    const cash = unsyncedInvoiceCash({
      recorded: recordedInfo.amount,
      explicit: recordedInfo.explicit,
      previouslySynced,
      qboCash
    });
    const balance = invoice.Balance != null ? Number(invoice.Balance) : null;
    const split = splitReceivePayment(cash, balance != null && Number.isFinite(balance) ? balance : null);
    if (split.total <= 0.009) {
      if (balance != null && Number.isFinite(balance) && balance <= 0.009) {
        const now = new Date().toISOString();
        const existingPaymentId = linkedQboPaymentId(invoice);
        await docRef.set(
          {
            ...(existingPaymentId ? { qboPaymentId: existingPaymentId } : {}),
            qboPaymentSyncedAt: now,
            qboPaymentNote: existingPaymentId ? null : 'Invoice already paid in QuickBooks',
            updatedAt: now
          },
          { merge: true }
        );
      }
      continue;
    }
    if (split.unapplied > 0.009) {
      ownPaymentIds.push(documentId);
      continue;
    }
    lines.push({
      documentId,
      qboInvoiceId,
      amount: split.applied,
      customerId,
      syncedBase: roundMoney(Math.max(previouslySynced, qboCash))
    });
    if (data.paidAt) txnDate = String(data.paidAt).slice(0, 10);
    if (data.paymentMethod) method = String(data.paymentMethod);
    if (!refNum && data.paymentReference) {
      refNum = String(data.paymentReference).trim().slice(0, 21);
    }
  }

  if (lines.length === 0) {
    if (ownPaymentIds.length === 0) {
      return { synced: true, skipped: true, reason: 'already_synced' };
    }
    let lastId: string | undefined;
    for (const documentId of ownPaymentIds) {
      const one = await syncPaidInvoicePaymentToQbo(tenantId, documentId, opts);
      if (!one.synced && one.reason !== 'already_synced' && one.reason !== 'already_paid_in_qbo') {
        return one;
      }
      lastId = one.qboPaymentId || lastId;
    }
    return { synced: true, qboPaymentId: lastId };
  }
  const customerIds = new Set(lines.map((line) => line.customerId));
  if (customerIds.size > 1 || ownPaymentIds.length > 0) {
    let lastId: string | undefined;
    for (const documentId of [...lines.map((line) => line.documentId), ...ownPaymentIds]) {
      const one = await syncPaidInvoicePaymentToQbo(tenantId, documentId, opts);
      if (!one.synced && one.reason !== 'already_synced' && one.reason !== 'already_paid_in_qbo') {
        return one;
      }
      lastId = one.qboPaymentId || lastId;
    }
    return { synced: true, qboPaymentId: lastId };
  }

  const roundedLines = lines.map((line) => ({
    ...line,
    amount: Math.round(line.amount * 100) / 100
  }));
  const total = Math.round(roundedLines.reduce((sum, line) => sum + line.amount, 0) * 100) / 100;
  const privateNote = `NurseryOS · ${method}${refNum ? ` · ${refNum}` : ''} · ${roundedLines.length} invoices`.slice(
    0,
    4000
  );
  const paymentBody = {
    TotalAmt: total,
    CustomerRef: { value: roundedLines[0].customerId },
    TxnDate: txnDate,
    PrivateNote: privateNote,
    Line: roundedLines.map((line) => ({
      Amount: line.amount,
      LinkedTxn: [{ TxnId: line.qboInvoiceId, TxnType: 'Invoice' }]
    }))
  };
  let created: any;
  try {
    created = await qboRequest<any>(tenantId, 'POST', '/payment?minorversion=65', {
      ...paymentBody,
      ...(refNum ? { PaymentRefNum: refNum } : {})
    });
  } catch (err) {
    if (!refNum || !isDuplicateDocNumberError(err)) throw err;
    created = await qboRequest<any>(tenantId, 'POST', '/payment?minorversion=65', {
      ...paymentBody,
      PrivateNote: `${privateNote} · Ref ${refNum}`.slice(0, 4000)
    });
  }
  const paymentId = created?.Payment?.Id ? String(created.Payment.Id) : null;
  if (!paymentId) {
    throw new Error('QuickBooks did not return a payment id.');
  }
  const now = new Date().toISOString();
  await Promise.all(
    roundedLines.map((line) =>
      getAdminDb().doc(`tenants/${tenantId}/documents/${line.documentId}`).set(
        {
          qboPaymentId: paymentId,
          qboPaymentSyncedAt: now,
          qboPaymentSyncedByUserId: opts?.uid || 'system',
          qboPaymentNote: null,
          qboSyncedPaymentAmount: roundMoney(line.syncedBase + line.amount),
          updatedAt: now
        },
        { merge: true }
      )
    )
  );
  return { synced: true, qboPaymentId: paymentId };
}

async function findOrCreateCustomer(
  tenantId: string,
  doc: Record<string, any>
): Promise<{ id: string; displayName: string }> {
  const displayName = sanitizeQbName(doc.billToName || doc.customerName || '', 100);
  if (!displayName) {
    throw Object.assign(new Error('Invoice is missing bill-to / customer name.'), {
      status: 400
    });
  }

  const query = encodeURIComponent(
    `select * from Customer where DisplayName = '${escapeQboQueryValue(displayName)}' MAXRESULTS 1`
  );
  try {
    const search = await qboRequest<any>(
      tenantId,
      'GET',
      `/query?query=${query}&minorversion=65`
    );
    const existing = search?.QueryResponse?.Customer?.[0];
    if (existing?.Id) {
      return { id: String(existing.Id), displayName: String(existing.DisplayName || displayName) };
    }
  } catch {
    // Fall through to create
  }

  const created = await qboRequest<any>(tenantId, 'POST', '/customer?minorversion=65', {
    DisplayName: displayName,
    CompanyName: displayName,
    PrimaryEmailAddr: doc.customerEmail ? { Address: String(doc.customerEmail) } : undefined,
    BillAddr: doc.billToAddress
      ? { Line1: String(doc.billToAddress).slice(0, 500) }
      : undefined
  });
  const id = created?.Customer?.Id;
  if (!id) throw new Error('QuickBooks did not return a customer id.');
  return { id: String(id), displayName };
}

function isQboShippingLine(line: any): boolean {
  if (line?.DetailType !== 'SalesItemLineDetail') return false;
  const ref = String(line?.SalesItemLineDetail?.ItemRef?.value || '').trim();
  const name = String(line?.SalesItemLineDetail?.ItemRef?.name || '').trim();
  const desc = String(line?.Description || '').trim();
  return (
    ref === 'SHIPPING_ITEM_ID' ||
    /^shipping$/i.test(name) ||
    /^freight$/i.test(name) ||
    /^shipping$/i.test(desc) ||
    /^freight$/i.test(desc)
  );
}

/**
 * QBO sparse updates ignore a new SHIPPING_ITEM_ID line unless it keeps the
 * existing shipping line Id. Reuse Ids for matching plant/discount lines too.
 */
function mergeLinesForQboUpdate(existingLines: any[], mappedLines: any[]): any[] {
  const existing = Array.isArray(existingLines) ? existingLines : [];
  const existingShipping = existing.find(isQboShippingLine);
  const existingDiscount = existing.find((l) => l?.DetailType === 'DiscountLineDetail');
  const existingSales = existing.filter(
    (l) => l?.DetailType === 'SalesItemLineDetail' && !isQboShippingLine(l)
  );
  const used = new Set<string>();
  const out: any[] = [];
  const mappedHasShipping = mappedLines.some(isQboShippingLine);

  for (const line of mappedLines) {
    if (isQboShippingLine(line)) {
      if (existingShipping?.Id) {
        out.push({
          ...line,
          Id: String(existingShipping.Id),
          ...(existingShipping.LineNum != null ? { LineNum: existingShipping.LineNum } : {}),
          SalesItemLineDetail: {
            ...line.SalesItemLineDetail,
            ItemRef:
              existingShipping.SalesItemLineDetail?.ItemRef ||
              line.SalesItemLineDetail?.ItemRef
          }
        });
      } else {
        out.push(line);
      }
      continue;
    }
    if (line?.DetailType === 'DiscountLineDetail') {
      if (existingDiscount?.Id) {
        out.push({
          ...line,
          Id: String(existingDiscount.Id),
          ...(existingDiscount.LineNum != null ? { LineNum: existingDiscount.LineNum } : {})
        });
      } else {
        out.push(line);
      }
      continue;
    }
    if (line?.DetailType === 'SalesItemLineDetail') {
      const itemId = String(line.SalesItemLineDetail?.ItemRef?.value || '');
      const match = existingSales.find((ex) => {
        const id = String(ex.Id || '');
        if (!id || used.has(id)) return false;
        return String(ex.SalesItemLineDetail?.ItemRef?.value || '') === itemId;
      });
      if (match?.Id) {
        used.add(String(match.Id));
        out.push({
          ...line,
          Id: String(match.Id),
          ...(match.LineNum != null ? { LineNum: match.LineNum } : {})
        });
      } else {
        out.push(line);
      }
      continue;
    }
    out.push(line);
  }

  if (!mappedHasShipping && existingShipping?.Id) {
    out.push({
      Id: String(existingShipping.Id),
      ...(existingShipping.LineNum != null ? { LineNum: existingShipping.LineNum } : {}),
      DetailType: 'SalesItemLineDetail',
      Amount: 0,
      Description: existingShipping.Description || 'Shipping',
      SalesItemLineDetail: {
        ItemRef:
          existingShipping.SalesItemLineDetail?.ItemRef || { value: 'SHIPPING_ITEM_ID' },
        Qty: 1,
        UnitPrice: 0
      }
    });
  }

  return out;
}

async function mapDocToInvoice(
  tenantId: string,
  doc: Record<string, any>,
  customerRefId: string,
  incomeAccountId: string
) {
  const rawItems = Array.isArray(doc.items) ? doc.items : [];
  if (rawItems.length === 0) {
    throw Object.assign(
      new Error(
        'This document has no plant line items saved. Save it to the customer again, then push.'
      ),
      { status: 400 }
    );
  }

  const lines = [];
  for (let index = 0; index < rawItems.length; index += 1) {
    const item = rawItems[index] || {};
    if (item.unavailable) continue;
    const plantName = String(item.plantName || item.name || '').trim();
    const containerSize = String(item.containerSize || item.size || '').trim();
    const qty = Number(item.quantity ?? item.qty) || 0;
    const unitPrice = Number(item.unitPrice ?? item.price) || 0;
    if (!plantName && qty === 0 && unitPrice === 0) continue;

    const itemRefId = await findOrCreateItemForLine(
      tenantId,
      plantName || `Line ${index + 1}`,
      containerSize,
      incomeAccountId
    );
    const safeQty = qty > 0 ? qty : 1;
    lines.push({
      DetailType: 'SalesItemLineDetail',
      Amount: Number((safeQty * unitPrice).toFixed(2)),
      Description: item.notes ? sanitizeQbString(item.notes, 4000) || undefined : undefined,
      SalesItemLineDetail: {
        ItemRef: { value: itemRefId },
        Qty: safeQty,
        UnitPrice: unitPrice
      }
    });
  }

  const freight = Number(doc.freightCharge) || 0;
  if (freight > 0 && doc.type !== 'credit_memo') {
    // SHIPPING_ITEM_ID maps to QBO's built-in Shipping field (not a product line),
    // when Company Settings → Sales → Shipping is enabled.
    lines.push({
      DetailType: 'SalesItemLineDetail',
      Amount: Number(freight.toFixed(2)),
      Description: 'Shipping',
      SalesItemLineDetail: {
        ItemRef: { value: 'SHIPPING_ITEM_ID' },
        Qty: 1,
        UnitPrice: freight
      }
    });
  }

  const discount = Number(doc.discount) || 0;
  if (discount > 0 && doc.type !== 'credit_memo') {
    lines.push({
      DetailType: 'DiscountLineDetail',
      Amount: Number(discount.toFixed(2)),
      DiscountLineDetail: {
        PercentBased: false
      }
    });
  }

  if (lines.length === 0) {
    throw Object.assign(
      new Error('No usable plant lines found on this document. Re-save it, then push again.'),
      { status: 400 }
    );
  }

  const poNumber = sanitizeQbString(doc.poNumber, 31);
  const salesRep = sanitizeQbString(doc.owner, 31);
  const customFields: Array<Record<string, any>> = [];
  if (poNumber) {
    const poDef = await getPoCustomFieldDefinition(tenantId);
    if (poDef) {
      customFields.push({
        DefinitionId: poDef.definitionId,
        Name: poDef.name,
        Type: 'StringType',
        StringValue: poNumber
      });
    }
  }
  if (salesRep) {
    const repDef = await getSalesRepCustomFieldDefinition(tenantId);
    if (repDef && !customFields.some((f) => f.DefinitionId === repDef.definitionId)) {
      customFields.push({
        DefinitionId: repDef.definitionId,
        Name: repDef.name,
        Type: 'StringType',
        StringValue: salesRep
      });
    }
  }
  const customField = customFields.length ? customFields : undefined;

  const paymentTerms = sanitizeQbString(doc.paymentTerms, 100);
  const memo = [
    paymentTerms ? `Terms: ${paymentTerms}` : '',
    poNumber ? `P.O. #: ${poNumber}` : ''
  ]
    .filter(Boolean)
    .join(' | ');

  const referencedInvoice = sanitizeQbString(doc.referencedInvoiceNumber, 21);
  const privateNote = sanitizeQbString(
    [
      doc.notes ? String(doc.notes) : '',
      poNumber ? `Customer PO #: ${poNumber}` : '',
      salesRep ? `Sales rep: ${salesRep}` : '',
      referencedInvoice ? `Applies to invoice ${referencedInvoice}` : '',
      `NurseryOS ${doc.type || 'invoice'} ${doc.documentNumber || ''}`.trim()
    ]
      .filter(Boolean)
      .join('\n'),
    4000
  );

  const payload: Record<string, any> = {
    DocNumber: sanitizeQbString(doc.documentNumber, 21) || undefined,
    TxnDate: String(doc.documentDate || new Date().toISOString()).slice(0, 10),
    DueDate: doc.type === 'credit_memo' ? undefined : doc.dueDate ? String(doc.dueDate).slice(0, 10) : undefined,
    PrivateNote: privateNote || undefined,
    CustomerRef: { value: customerRefId },
    Line: lines,
    CustomField: customField,
    CustomerMemo: memo ? { value: memo } : undefined,
    // Hosted pay link (invoiceLink) needs BillEmail + online payment flags.
    ...(doc.type === 'invoice' && doc.customerEmail
      ? { BillEmail: { Address: String(doc.customerEmail).slice(0, 100) } }
      : {}),
    ...(doc.type === 'invoice'
      ? {
          AllowOnlineCreditCardPayment: true,
          AllowOnlineACHPayment: true,
          AllowOnlinePayment: true
        }
      : {})
  };

  await applySalesTaxToPayload(tenantId, doc, payload);
  return payload;
}

/** Fetch QBO hosted invoice pay URL when Payments is enabled for the company. */
async function fetchQboInvoiceLink(
  tenantId: string,
  qboInvoiceId: string
): Promise<string | null> {
  try {
    const check = await qboRequest<any>(
      tenantId,
      'GET',
      `/invoice/${encodeURIComponent(qboInvoiceId)}?minorversion=65&include=invoiceLink`
    );
    const link = check?.Invoice?.InvoiceLink || check?.Invoice?.invoiceLink;
    return sanitizeCustomerPayLink(link ? String(link).trim() : null);
  } catch (err: any) {
    console.warn('[quickbooks] invoiceLink fetch failed:', err?.message || err);
    return null;
  }
}

/**
 * Sandbox InvoiceLinks 404 / redirect to Intuit "comingSoon" pages.
 * Never put those in customer emails.
 */
function sanitizeCustomerPayLink(link: string | null | undefined): string | null {
  const url = String(link || '').trim();
  if (!url) return null;
  const lower = url.toLowerCase();
  if (
    lower.includes('developer.intuit.com') ||
    lower.includes('comingssoon') ||
    lower.includes('comingsoon') ||
    lower.includes('/comingSoon') ||
    qbEnv() === 'sandbox'
  ) {
    return null;
  }
  if (!/^https:\/\//i.test(url)) return null;
  return url;
}

function sandboxPayLinkError(): Error {
  return Object.assign(
    new Error(
      'QuickBooks pay links do not work in Sandbox (customers get a 404). In Railway set QUICKBOOKS_ENVIRONMENT=production, reconnect QuickBooks in Team to your live company, turn on Payments, then create a new pay link.'
    ),
    { status: 400 }
  );
}

/**
 * Push NurseryOS invoice/estimate/credit memo to QBO (create or update), acting as the
 * tagged sales rep's own QuickBooks login when they've connected one.
 */
async function pushDocumentToQboInternal(
  tenantId: string,
  documentId: string,
  uid: string
): ReturnType<typeof pushDocumentToQboAsCurrentActor> {
  const snap = await getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`).get();
  const repLabel = String(snap.data()?.owner || '').trim();
  const actorUid = await resolveQbActorUid(tenantId, repLabel, uid);
  if (!actorUid) {
    return qbActor.exit(() => pushDocumentToQboAsCurrentActor(tenantId, documentId, uid));
  }
  return qbActor.run({ uid: actorUid }, () =>
    pushDocumentToQboAsCurrentActor(tenantId, documentId, uid)
  );
}

async function pushDocumentToQboAsCurrentActor(
  tenantId: string,
  documentId: string,
  uid: string
): Promise<{
  qboInvoiceId: string;
  qboDocType: string;
  qboDocNumber: string | null;
  documentNumber: string | null;
  qboInvoiceLink: string | null;
  qboOpenUrl: string | null;
  customerName: string | null;
  totalAmt: number | null;
  lineCount: number | null;
  linePreview: string[];
  environment: QbEnvironment;
  companyName: string | null;
  verified: boolean;
  reused: boolean;
  updated: boolean;
}> {
  const docRef = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
  const snap = await docRef.get();
  if (!snap.exists) {
    throw Object.assign(new Error('Document not found.'), { status: 404 });
  }
  const doc = snap.data() || {};
  const kind = salesDocKind(doc.type);
  if (!kind) {
    throw Object.assign(
      new Error('Only invoices, estimates, and credit memos can be synced.'),
      { status: 400 }
    );
  }
  const spec = qboTxnSpec(kind);

  const existingId = String(doc.qboInvoiceId || '').trim();
  let existing: any | null = null;
  if (existingId) {
    existing = await getQboSalesTxn(tenantId, kind, existingId);
    if (!existing) {
      console.warn(
        `[quickbooks] stored QBO ${kind} ${existingId} is gone; creating a new one`
      );
    }
  }

  const customer = await findOrCreateCustomer(tenantId, doc);
  const incomeAccountId = await getIncomeAccountId(tenantId);
  const payload = await mapDocToInvoice(tenantId, doc, customer.id, incomeAccountId);
  if (existing && Array.isArray(payload.Line)) {
    payload.Line = mergeLinesForQboUpdate(existing.Line, payload.Line);
  }
  const writeBody: Record<string, any> = existing
    ? {
        ...payload,
        Id: String(existing.Id),
        SyncToken: String(existing.SyncToken ?? '0'),
        sparse: true
      }
    : payload;
  if (kind === 'invoice') {
    const surcharge = await getCompanySurchargeInfo(tenantId);
    if (surcharge) {
      let alreadySet = false;
      if (existing) {
        try {
          const current = await qboRequest<any>(
            tenantId,
            'GET',
            `/invoice/${encodeURIComponent(String(existing.Id))}?minorversion=75`
          );
          alreadySet = Boolean(current?.Invoice?.EnabledSurchargeInfo);
        } catch {
          alreadySet = true;
        }
      }
      if (!alreadySet) writeBody.EnabledSurchargeInfo = surcharge;
    }
  }
  const attemptWrite = (body: any) =>
    qboRequest<any>(
      tenantId,
      'POST',
      `/${spec.path}?minorversion=${body?.EnabledSurchargeInfo ? 75 : 65}`,
      body
    );

  let written: any;
  let documentNumberOverride: string | null = null;
  const attemptWriteWithFallback = async (body: any): Promise<any> => {
    try {
      return await attemptWrite(body);
    } catch (err) {
      if (body?.EnabledSurchargeInfo) {
        const withoutSurcharge = { ...body };
        delete withoutSurcharge.EnabledSurchargeInfo;
        console.warn(
          '[quickbooks] push with surcharge setting failed, retrying without it',
          (err as any)?.message
        );
        return await attemptWriteWithFallback(withoutSurcharge);
      }
      if (body?.CustomField) {
        const withoutCustomField = { ...body };
        delete withoutCustomField.CustomField;
        console.warn(
          '[quickbooks] push with CustomField failed, retrying without it',
          (err as any)?.message
        );
        return await attemptWrite(withoutCustomField);
      }
      throw err;
    }
  };

  try {
    written = await attemptWriteWithFallback(writeBody);
  } catch (err) {
    // Create only: if QBO already used this DocNumber (invoice made in QBO),
    // bump to the next free number and retry once.
    if (!existing && isDuplicateDocNumberError(err)) {
      const qboMax = (await fetchHighestQboNumericDocNumber(tenantId, kind)) || 0;
      const localN = parseLooseNumericDocNumber(doc.documentNumber) || 0;
      const nextN = Math.max(qboMax, localN) + 1;
      documentNumberOverride = formatNurseryDocNumber(kind, nextN);
      console.warn(
        `[quickbooks] duplicate DocNumber “${doc.documentNumber}”; retrying as ${documentNumberOverride}`
      );
      const retryBody = { ...writeBody, DocNumber: sanitizeQbString(documentNumberOverride, 21) };
      written = await attemptWriteWithFallback(retryBody);
    } else {
      throw err;
    }
  }
  let entity = written?.[spec.entity];
  const qboId = entity?.Id ? String(entity.Id) : existing ? String(existing.Id) : null;
  if (!qboId) {
    throw new Error('QuickBooks did not return a document id.');
  }

  const requestedDocNumber = sanitizeQbString(
    documentNumberOverride || doc.documentNumber,
    21
  );
  if (requestedDocNumber) {
    const persisted = await persistQboDocNumber(tenantId, kind, qboId, requestedDocNumber);
    if (persisted.entity) entity = persisted.entity;
  }

  const qboRawDocNumber = entity?.DocNumber
    ? String(entity.DocNumber)
    : requestedDocNumber ||
      (existing?.DocNumber ? String(existing.DocNumber) : documentNumberOverride);

  const integration = await loadIntegration(tenantId);
  const env = integration?.environment || qbEnv();
  const companyName = integration?.realmId
    ? await fetchCompanyName(tenantId, integration.realmId)
    : null;

  let verifiedCustomer = customer.displayName;
  let totalAmt: number | null = null;
  let lineCount = 0;
  let linePreview: string[] = [];
  let verified = false;
  let qboInvoiceLink: string | null = null;
  try {
    const checked = await getQboSalesTxn(tenantId, kind, qboId);
    verified = Boolean(checked?.Id);
    if (checked?.CustomerRef?.name) verifiedCustomer = String(checked.CustomerRef.name);
    if (checked?.TotalAmt != null) totalAmt = Number(checked.TotalAmt);
    const checkedLines = Array.isArray(checked?.Line) ? checked.Line : [];
    lineCount = checkedLines.filter((l: any) => l?.DetailType === 'SalesItemLineDetail').length;
    linePreview = checkedLines
      .filter((l: any) => l?.DetailType === 'SalesItemLineDetail')
      .slice(0, 5)
      .map((l: any) => String(l.SalesItemLineDetail?.ItemRef?.name || l.Description || 'Line'));
    if (kind === 'invoice') {
      const link = checked?.InvoiceLink || checked?.invoiceLink;
      if (link) qboInvoiceLink = sanitizeCustomerPayLink(String(link).trim());
    }
  } catch {
    verified = false;
  }

  if (!qboInvoiceLink && kind === 'invoice') {
    qboInvoiceLink = await fetchQboInvoiceLink(tenantId, qboId);
  }

  if (verified && lineCount === 0) {
    throw new Error(
      'QuickBooks saved this document with no plant lines. Re-save it in NurseryOS (with prices), then push again.'
    );
  }

  const openUrl = qbTxnOpenUrl(env, kind, qboId, integration?.realmId);
  const now = new Date().toISOString();
  const updated = Boolean(existing);
  // When QuickBooks keeps a different invoice number (e.g. rename refused as a duplicate),
  // adopt it so the customer, NurseryOS, and the books all show the same number.
  const syncedDocumentNumber =
    documentNumberOverride ||
    (kind === 'invoice' &&
    qboRawDocNumber &&
    !qboDocNumbersEqual(qboRawDocNumber, doc.documentNumber)
      ? qboRawDocNumber
      : null);

  await docRef.set(
    {
      qboInvoiceId: qboId,
      qboDocType: kind,
      qboDocNumber: qboRawDocNumber || null,
      qboOpenUrl: openUrl,
      qboInvoiceLink: qboInvoiceLink || null,
      qboSyncedAt: now,
      qboSyncedByUserId: uid,
      ...(syncedDocumentNumber ? { documentNumber: syncedDocumentNumber } : {}),
      ...(existingId && existingId !== qboId
        ? { qboPaymentId: null, qboPaymentSyncedAt: null, qboPaymentNote: null }
        : {}),
      updatedAt: now
    },
    { merge: true }
  );

  return {
    qboInvoiceId: qboId,
    qboDocType: kind,
    qboDocNumber: qboRawDocNumber || null,
    documentNumber: syncedDocumentNumber || String(doc.documentNumber || '') || null,
    qboInvoiceLink,
    qboOpenUrl: openUrl,
    customerName: verifiedCustomer,
    totalAmt,
    lineCount,
    linePreview,
    environment: env,
    companyName,
    verified,
    reused: false,
    updated
  };
}

function httpError(res: Response, err: any) {
  const status = typeof err?.status === 'number' ? err.status : 500;
  console.error('[quickbooks]', err);
  res.status(status).json({
    error: err?.message || 'QuickBooks request failed.'
  });
}

async function withAuth(
  req: Request,
  res: Response,
  fn: (uid: string) => Promise<void>
) {
  try {
    const uid = await readBearerUid(req);
    await fn(uid);
  } catch (err: any) {
    httpError(res, err);
  }
}

export function isQuickbooksConfigured(): boolean {
  try {
    requireQbConfig();
    return true;
  } catch {
    return false;
  }
}

async function pushVendorBillToQboInternal(
  tenantId: string,
  billId: string,
  uid: string
): Promise<{
  qboBillId: string;
  qboDocNumber: string | null;
  vendorName: string | null;
  totalAmt: number | null;
  environment: QbEnvironment;
  companyName: string | null;
  openUrl: string | null;
  alreadySynced: boolean;
  updated: boolean;
}> {
  const billRef = getAdminDb().doc(`tenants/${tenantId}/vendorBills/${billId}`);
  const billSnap = await billRef.get();
  if (!billSnap.exists) {
    throw Object.assign(new Error('Vendor bill not found.'), { status: 404 });
  }
  const bill = billSnap.data() || {};
  const existingId = String(bill.qboBillId || '').trim();
  let existing: any | null = null;
  if (existingId) {
    existing = await getQboTxn(tenantId, 'bill', existingId);
    if (!existing) {
      console.warn(`[quickbooks] stored QBO bill ${existingId} is gone; creating a new one`);
    }
  }

  const vendorId = String(bill.vendorId || '').trim();
  let vendorData: Record<string, any> = {
    name: bill.vendorName,
    qboVendorId: null
  };
  if (vendorId) {
    const vendorSnap = await getAdminDb().doc(`tenants/${tenantId}/vendors/${vendorId}`).get();
    if (vendorSnap.exists) {
      vendorData = { id: vendorId, ...(vendorSnap.data() || {}) };
    }
  }

  const qbVendor = await findOrCreateVendor(tenantId, vendorData);
  if (vendorId && String(vendorData.qboVendorId || '') !== qbVendor.id) {
    await getAdminDb()
      .doc(`tenants/${tenantId}/vendors/${vendorId}`)
      .set(
        {
          qboVendorId: qbVendor.id,
          updatedAt: new Date().toISOString()
        },
        { merge: true }
      );
  }

  const expenseAccountId = await getExpenseAccountId(tenantId);
  const payload = mapVendorBillToQboBill({
    bill,
    vendorRefId: qbVendor.id,
    expenseAccountId
  });
  const writeBody = existing
    ? {
        ...payload,
        Id: String(existing.Id),
        SyncToken: String(existing.SyncToken ?? '0'),
        sparse: true
      }
    : payload;

  const written = await qboRequest<any>(tenantId, 'POST', '/bill?minorversion=65', writeBody);
  const entity = written?.Bill;
  const qboId = entity?.Id ? String(entity.Id) : existing ? String(existing.Id) : null;
  if (!qboId) {
    throw new Error('QuickBooks did not return a bill id.');
  }

  const integration = await loadIntegration(tenantId);
  const env = integration?.environment || qbEnv();
  const companyName = integration?.realmId
    ? await fetchCompanyName(tenantId, integration.realmId)
    : null;
  const openUrl = qbTxnOpenUrl(env, 'bill', qboId, integration?.realmId);
  const now = new Date().toISOString();
  const updated = Boolean(existing);

  await billRef.set(
    {
      qboBillId: qboId,
      qboDocNumber: entity?.DocNumber
        ? String(entity.DocNumber)
        : existing?.DocNumber
          ? String(existing.DocNumber)
          : null,
      qboVendorId: qbVendor.id,
      qboOpenUrl: openUrl,
      qboSyncedAt: now,
      qboSyncedByUserId: uid,
      ...(existingId && existingId !== qboId
        ? { qboBillPaymentId: null, qboBillPaymentSyncedAt: null, qboBillPaymentNote: null }
        : {}),
      updatedAt: now
    },
    { merge: true }
  );

  return {
    qboBillId: qboId,
    qboDocNumber: entity?.DocNumber
      ? String(entity.DocNumber)
      : existing?.DocNumber
        ? String(existing.DocNumber)
        : null,
    vendorName: qbVendor.displayName,
    totalAmt: entity?.TotalAmt != null ? Number(entity.TotalAmt) : null,
    environment: env,
    companyName,
    openUrl,
    alreadySynced: false,
    updated
  };
}

const billPaymentLocks = new Map<string, Promise<unknown>>();

/** Serialize syncs that share a check number so they land on one QBO BillPayment. */
async function withBillPaymentLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = billPaymentLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  billPaymentLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (billPaymentLocks.get(key) === run) billPaymentLocks.delete(key);
  }
}

/**
 * Create a QBO BillPayment for a NurseryOS vendor bill that is paid.
 * Bills for the same vendor paid with the same check number share one BillPayment.
 */
export async function syncPaidVendorBillPaymentToQbo(
  tenantId: string,
  billId: string,
  opts?: { uid?: string }
): Promise<{
  synced: boolean;
  skipped?: boolean;
  reason?: string;
  qboBillPaymentId?: string;
}> {
  if (!isFirebaseAdminConfigured()) {
    return { synced: false, skipped: true, reason: 'firebase_admin' };
  }
  const snap = await getAdminDb().doc(`tenants/${tenantId}/vendorBills/${billId}`).get();
  const ref = String(snap.data()?.paymentReference || '').trim().toLowerCase();
  const key = ref ? `${tenantId}|ref|${ref}` : `${tenantId}|bill|${billId}`;
  return withBillPaymentLock(key, () => syncPaidVendorBillPaymentUnlocked(tenantId, billId, opts));
}

/** Existing QBO BillPayment for the same vendor + method + check number, if any. */
async function findSharedQboBillPayment(
  tenantId: string,
  billId: string,
  bill: Record<string, any>,
  vendorId: string
): Promise<any | null> {
  const reference = String(bill.paymentReference || '').trim();
  if (!reference) return null;
  const siblings = await getAdminDb()
    .collection(`tenants/${tenantId}/vendorBills`)
    .where('paymentReference', '==', reference)
    .get();
  const paymentIds = new Set<string>();
  for (const doc of siblings.docs) {
    const other = doc.data();
    if (doc.id === billId || !other.qboBillPaymentId) continue;
    if (String(other.paymentMethod || '') !== String(bill.paymentMethod || '')) continue;
    paymentIds.add(String(other.qboBillPaymentId));
  }
  for (const paymentId of paymentIds) {
    try {
      const res = await qboRequest<any>(
        tenantId,
        'GET',
        `/billpayment/${encodeURIComponent(paymentId)}?minorversion=65`
      );
      const payment = res?.BillPayment;
      if (payment?.Id && String(payment.VendorRef?.value || '') === vendorId) return payment;
    } catch (err) {
      if (!isQboMissingError(err)) throw err;
    }
  }
  return null;
}

async function syncPaidVendorBillPaymentUnlocked(
  tenantId: string,
  billId: string,
  opts?: { uid?: string }
): Promise<{
  synced: boolean;
  skipped?: boolean;
  reason?: string;
  qboBillPaymentId?: string;
}> {
  if (!isFirebaseAdminConfigured()) {
    return { synced: false, skipped: true, reason: 'firebase_admin' };
  }

  let integration: QbIntegration | null = null;
  try {
    integration = await loadIntegration(tenantId);
  } catch {
    return { synced: false, skipped: true, reason: 'not_connected' };
  }
  if (!integration?.realmId) {
    return { synced: false, skipped: true, reason: 'not_connected' };
  }

  const billRef = getAdminDb().doc(`tenants/${tenantId}/vendorBills/${billId}`);
  const snap = await billRef.get();
  if (!snap.exists) {
    return { synced: false, skipped: true, reason: 'missing_bill' };
  }
  let bill = snap.data() || {};
  const grand = Number(bill.grandTotal) || 0;
  const recorded =
    typeof bill.amountPaid === 'number' && Number.isFinite(Number(bill.amountPaid))
      ? Number(bill.amountPaid)
      : String(bill.status || '') === 'paid'
        ? grand
        : 0;
  const previouslySynced = Number(bill.qboSyncedPaymentAmount) || 0;
  const legacyFullySynced =
    Boolean(bill.qboBillPaymentId) &&
    bill.amountPaid == null &&
    String(bill.status || '') === 'paid';
  if (legacyFullySynced) {
    return {
      synced: true,
      skipped: true,
      reason: 'already_synced',
      qboBillPaymentId: String(bill.qboBillPaymentId)
    };
  }
  if (recorded - previouslySynced <= 0.009) {
    if (bill.qboBillPaymentId || previouslySynced > 0.009) {
      return {
        synced: true,
        skipped: true,
        reason: 'already_synced',
        qboBillPaymentId: bill.qboBillPaymentId ? String(bill.qboBillPaymentId) : undefined
      };
    }
    return { synced: false, skipped: true, reason: 'not_paid' };
  }

  let qboBillId = String(bill.qboBillId || '').trim();
  if (qboBillId) {
    const stillThere = await getQboTxn(tenantId, 'bill', qboBillId);
    if (!stillThere) qboBillId = '';
  }
  if (!qboBillId) {
    try {
      const pushed = await pushVendorBillToQboInternal(
        tenantId,
        billId,
        opts?.uid || 'system'
      );
      qboBillId = pushed.qboBillId;
      const refreshed = await billRef.get();
      bill = refreshed.data() || bill;
    } catch (err) {
      console.warn('[quickbooks] bill recreate before payment failed', (err as any)?.message || err);
      return { synced: false, skipped: true, reason: 'bill_not_pushed' };
    }
  }

  const qboBill = await getQboTxn(tenantId, 'bill', qboBillId);
  if (!qboBill?.Id) {
    return { synced: false, skipped: true, reason: 'bill_not_pushed' };
  }
  const vendorId = String(qboBill.VendorRef?.value || '').trim();
  if (!vendorId) {
    throw Object.assign(new Error('QuickBooks bill is missing a vendor.'), { status: 400 });
  }

  let amount = Math.round((recorded - previouslySynced) * 100) / 100;
  const balance = qboBill.Balance != null ? Number(qboBill.Balance) : null;
  if (balance != null && Number.isFinite(balance)) {
    if (balance <= 0.009) {
      const now = new Date().toISOString();
      await billRef.set(
        {
          qboBillPaymentSyncedAt: now,
          qboBillPaymentNote: 'Bill already paid in QuickBooks',
          qboSyncedPaymentAmount: Math.round(recorded * 100) / 100,
          updatedAt: now
        },
        { merge: true }
      );
      return { synced: true, skipped: true, reason: 'already_paid_in_qbo' };
    }
    if (amount > balance + 0.01) amount = balance;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return { synced: false, skipped: true, reason: 'invalid_amount' };
  }

  const method = String(bill.paymentMethod || 'payment').toLowerCase();
  const useCard = method === 'cc' || method === 'card' || method === 'credit_card';
  const cardAccountId = useCard ? await getCreditCardAccountId(tenantId) : null;
  const bankAccountId = cardAccountId ? null : await getBankAccountId(tenantId);
  if (!cardAccountId && !bankAccountId) {
    throw Object.assign(
      new Error(
        'QuickBooks needs a Bank (or Credit Card) account to record a bill payment. Add one in the QuickBooks chart of accounts, then mark paid again.'
      ),
      { status: 400 }
    );
  }

  const rounded = Math.round(amount * 100) / 100;

  const shared = await findSharedQboBillPayment(tenantId, billId, bill, vendorId);
  const sharedLines: any[] = Array.isArray(shared?.Line) ? shared.Line : [];
  const alreadyLinked =
    shared != null &&
    sharedLines.some((line) =>
      (line?.LinkedTxn || []).some(
        (lt: any) => lt?.TxnType === 'Bill' && String(lt.TxnId) === qboBillId
      )
    );
  if (shared && !alreadyLinked) {
    const lines = sharedLines;
    let paymentId = String(shared.Id);
    const total = Math.round((Number(shared.TotalAmt || 0) + rounded) * 100) / 100;
    const updated = await qboRequest<any>(tenantId, 'POST', '/billpayment?minorversion=65', {
      ...shared,
      TotalAmt: total,
      Line: [...lines, { Amount: rounded, LinkedTxn: [{ TxnId: qboBillId, TxnType: 'Bill' }] }]
    });
    paymentId = updated?.BillPayment?.Id ? String(updated.BillPayment.Id) : paymentId;
    const now = new Date().toISOString();
    await billRef.set(
      {
        qboBillPaymentId: paymentId,
        qboBillPaymentSyncedAt: now,
        qboBillPaymentSyncedByUserId: opts?.uid || 'system',
        qboBillPaymentNote: null,
        qboSyncedPaymentAmount: Math.round((previouslySynced + rounded) * 100) / 100,
        updatedAt: now
      },
      { merge: true }
    );
    return { synced: true, qboBillPaymentId: paymentId };
  }

  const txnDate = String(bill.paidAt || new Date().toISOString()).slice(0, 10);
  const refNum = String(bill.paymentReference || bill.billNumber || '')
    .trim()
    .slice(0, 21);
  const privateNote = `NurseryOS · ${method}${
    bill.stripeOutboundPaymentId ? ` · ${bill.stripeOutboundPaymentId}` : ''
  }`.slice(0, 4000);

  const paymentBody: Record<string, any> = {
    TotalAmt: rounded,
    VendorRef: { value: vendorId },
    TxnDate: txnDate,
    PrivateNote: privateNote,
    Line: [
      {
        Amount: rounded,
        LinkedTxn: [
          {
            TxnId: qboBillId,
            TxnType: 'Bill'
          }
        ]
      }
    ]
  };
  if (cardAccountId) {
    paymentBody.PayType = 'CreditCard';
    paymentBody.CreditCardPayment = {
      CCAccountRef: { value: cardAccountId }
    };
  } else {
    paymentBody.PayType = 'Check';
    paymentBody.CheckPayment = {
      BankAccountRef: { value: bankAccountId },
      PrintStatus: 'NotSet'
    };
    if (refNum) paymentBody.DocNumber = refNum;
  }

  let created: any;
  try {
    created = await qboRequest<any>(tenantId, 'POST', '/billpayment?minorversion=65', paymentBody);
  } catch (err) {
    if (!paymentBody.DocNumber || !isDuplicateDocNumberError(err)) throw err;
    const { DocNumber: _dropped, ...withoutDoc } = paymentBody;
    created = await qboRequest<any>(tenantId, 'POST', '/billpayment?minorversion=65', {
      ...withoutDoc,
      PrivateNote: `${privateNote} · Ref ${refNum}`.slice(0, 4000)
    });
  }
  const paymentId = created?.BillPayment?.Id ? String(created.BillPayment.Id) : null;
  if (!paymentId) {
    throw new Error('QuickBooks did not return a bill payment id.');
  }

  const now = new Date().toISOString();
  await billRef.set(
    {
      qboBillPaymentId: paymentId,
      qboBillPaymentSyncedAt: now,
      qboBillPaymentSyncedByUserId: opts?.uid || 'system',
      qboBillPaymentNote: null,
      qboSyncedPaymentAmount: Math.round((previouslySynced + rounded) * 100) / 100,
      updatedAt: now
    },
    { merge: true }
  );

  return { synced: true, qboBillPaymentId: paymentId };
}

/** Payments QuickBooks has already applied to this vendor bill, with the date and the amount on this bill. */
export async function listVendorBillQboApplications(
  tenantId: string,
  billId: string
): Promise<Array<{ date: string; amount: number; reference: string }>> {
  if (!isFirebaseAdminConfigured()) return [];
  let integration: QbIntegration | null = null;
  try {
    integration = await loadIntegration(tenantId);
  } catch {
    return [];
  }
  if (!integration?.realmId) return [];

  const snap = await getAdminDb().doc(`tenants/${tenantId}/vendorBills/${billId}`).get();
  const qboBillId = String(snap.data()?.qboBillId || '').trim();
  if (!qboBillId) return [];
  const qboBill = await getQboTxn(tenantId, 'bill', qboBillId);
  const links = Array.isArray(qboBill?.LinkedTxn) ? qboBill.LinkedTxn : [];
  const rows: Array<{ date: string; amount: number; reference: string }> = [];
  for (const link of links) {
    const type = String(link?.TxnType || '');
    const txnId = String(link?.TxnId || '').trim();
    if (!txnId || !type.startsWith('BillPayment')) continue;
    const res = await qboRequest<any>(
      tenantId,
      'GET',
      `/billpayment/${encodeURIComponent(txnId)}?minorversion=65`
    );
    const payment = res?.BillPayment;
    if (!payment) continue;
    let amount = 0;
    for (const line of Array.isArray(payment.Line) ? payment.Line : []) {
      const onThisBill = (line?.LinkedTxn || []).some(
        (lt: any) => lt?.TxnType === 'Bill' && String(lt.TxnId) === qboBillId
      );
      if (onThisBill) amount += Number(line?.Amount) || 0;
    }
    amount = Math.round(amount * 100) / 100;
    if (amount <= 0.009) continue;
    rows.push({
      date: String(payment.TxnDate || '').slice(0, 10),
      amount,
      reference: String(payment.DocNumber || '').trim()
    });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.amount - b.amount);
  return rows;
}

/**
 * Change or void a saved vendor payment. QuickBooks is updated first when the
 * payment was already synced, then the bills are reopened or rewritten.
 */
export async function reviseVendorBillPayment(
  tenantId: string,
  lines: Array<{ billId: string; amount: number }>,
  uid: string
): Promise<{ qboUpdated: boolean; qboSkipped: boolean }> {
  if (!lines.length) {
    throw Object.assign(new Error('Choose a payment to edit.'), { status: 400 });
  }
  const db = getAdminDb();
  const loaded: Array<{ id: string; data: Record<string, any>; amount: number }> = [];
  for (const line of lines) {
    const billId = String(line.billId || '').trim();
    const amount = Number(line.amount);
    if (!billId || !Number.isFinite(amount) || amount < 0) {
      throw Object.assign(new Error('Each bill needs an amount of zero or more.'), { status: 400 });
    }
    const snap = await db.doc(`tenants/${tenantId}/vendorBills/${billId}`).get();
    if (!snap.exists) {
      throw Object.assign(new Error('One of these bills is no longer on file.'), { status: 404 });
    }
    const data = snap.data() || {};
    if (data.status === 'payment_pending' || data.melioPaymentId || data.stripeOutboundPaymentId) {
      throw Object.assign(
        new Error('A Melio or Stripe payment has to be voided in that service. This screen is for a recorded check.'),
        { status: 400 }
      );
    }
    loaded.push({ id: billId, data, amount: Math.round(amount * 100) / 100 });
  }

  let integration: QbIntegration | null = null;
  try {
    integration = await loadIntegration(tenantId);
  } catch {
    integration = null;
  }
  const qboOn = Boolean(integration?.realmId);
  const paymentIds = [
    ...new Set(loaded.map((row) => String(row.data.qboBillPaymentId || '').trim()).filter(Boolean))
  ];

  if (qboOn && paymentIds.length) {
    const amountByQboBill = new Map<string, number>();
    for (const row of loaded) {
      const qboBillId = String(row.data.qboBillId || '').trim();
      if (qboBillId) amountByQboBill.set(qboBillId, row.amount);
    }
    for (const paymentId of paymentIds) {
      let payment: any = null;
      try {
        const res = await qboRequest<any>(
          tenantId,
          'GET',
          `/billpayment/${encodeURIComponent(paymentId)}?minorversion=65`
        );
        payment = res?.BillPayment;
      } catch (err) {
        if (isQboMissingError(err)) continue;
        throw err;
      }
      if (!payment?.Id) continue;
      const rebuilt = rebuildBillPaymentLines(
        Array.isArray(payment.Line) ? payment.Line : [],
        amountByQboBill
      );
      if (rebuilt.lines.length === 0 || rebuilt.total <= 0.009) {
        await qboRequest<any>(tenantId, 'POST', '/billpayment?operation=delete&minorversion=65', {
          Id: String(payment.Id),
          SyncToken: String(payment.SyncToken ?? '0')
        });
      } else {
        await qboRequest<any>(tenantId, 'POST', '/billpayment?minorversion=65', {
          ...payment,
          TotalAmt: rebuilt.total,
          Line: rebuilt.lines
        });
      }
    }
  }

  const now = new Date().toISOString();
  const batch = db.batch();
  for (const row of loaded) {
    const patch = vendorBillPaymentPatch(Number(row.data.grandTotal) || 0, row.amount);
    const ref = db.doc(`tenants/${tenantId}/vendorBills/${row.id}`);
    if (patch.clearPayment) {
      batch.set(
        ref,
        {
          status: 'unpaid',
          amountPaid: 0,
          paymentMethod: FieldValue.delete(),
          paymentReference: FieldValue.delete(),
          paidAt: FieldValue.delete(),
          qboBillPaymentId: FieldValue.delete(),
          qboBillPaymentSyncedAt: FieldValue.delete(),
          qboBillPaymentSyncedByUserId: FieldValue.delete(),
          qboBillPaymentNote: FieldValue.delete(),
          qboSyncedPaymentAmount: FieldValue.delete(),
          updatedAt: now
        },
        { merge: true }
      );
    } else {
      batch.set(
        ref,
        {
          status: patch.status,
          amountPaid: patch.amountPaid,
          ...(row.data.qboBillPaymentId
            ? {
                qboSyncedPaymentAmount: patch.amountPaid,
                qboBillPaymentSyncedAt: now,
                qboBillPaymentSyncedByUserId: uid
              }
            : {}),
          updatedAt: now
        },
        { merge: true }
      );
    }
  }
  await batch.commit();
  return { qboUpdated: qboOn && paymentIds.length > 0, qboSkipped: !qboOn };
}

/** First invoice a QBO payment was applied to — its unapplied remainder counts as that invoice's overpayment. */
function paymentOwnerInvoiceId(payment: any): string | null {
  for (const line of Array.isArray(payment?.Line) ? payment.Line : []) {
    for (const lt of Array.isArray(line?.LinkedTxn) ? line.LinkedTxn : []) {
      if (lt?.TxnType === 'Invoice' && lt.TxnId) return String(lt.TxnId);
    }
  }
  return null;
}

async function fetchQboEntitiesById(tenantId: string, entity: 'Invoice' | 'Payment', ids: string[]) {
  const out: any[] = [];
  const clean = [...new Set(ids.map((id) => String(id).replace(/'/g, '')).filter(Boolean))];
  for (let i = 0; i < clean.length; i += 30) {
    const list = clean.slice(i, i + 30).map((id) => `'${id}'`).join(',');
    const q = await qboRequest<any>(
      tenantId,
      'GET',
      `/query?query=${encodeURIComponent(
        `select * from ${entity} where Id in (${list}) maxresults 30`
      )}&minorversion=65`
    );
    if (Array.isArray(q?.QueryResponse?.[entity])) out.push(...q.QueryResponse[entity]);
  }
  return out;
}

/** Overpaid amount per QBO invoice id, from unapplied amounts on the payments linked to each invoice. */
async function computeQboOverpayments(
  tenantId: string,
  invoices: any[],
  knownPayments: Map<string, any>
): Promise<Map<string, number>> {
  const neededPaymentIds: string[] = [];
  for (const inv of invoices) {
    for (const lt of Array.isArray(inv?.LinkedTxn) ? inv.LinkedTxn : []) {
      if (lt?.TxnType === 'Payment' && lt.TxnId && !knownPayments.has(String(lt.TxnId))) {
        neededPaymentIds.push(String(lt.TxnId));
      }
    }
  }
  for (const p of await fetchQboEntitiesById(tenantId, 'Payment', neededPaymentIds)) {
    if (p?.Id) knownPayments.set(String(p.Id), p);
  }
  const result = new Map<string, number>();
  for (const inv of invoices) {
    if (!inv?.Id) continue;
    let over = 0;
    for (const lt of Array.isArray(inv.LinkedTxn) ? inv.LinkedTxn : []) {
      if (lt?.TxnType !== 'Payment') continue;
      const p = knownPayments.get(String(lt.TxnId));
      const unapplied = Number(p?.UnappliedAmt) || 0;
      if (unapplied > 0.009 && paymentOwnerInvoiceId(p) === String(inv.Id)) over += unapplied;
    }
    result.set(String(inv.Id), Math.round(over * 100) / 100);
  }
  return result;
}

const QBO_CDC_MAX_LOOKBACK_MS = 29 * 24 * 60 * 60 * 1000;
const QBO_PAYMENT_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const paymentSyncInFlight = new Set<string>();

/**
 * Mark NurseryOS invoices paid when QuickBooks shows them fully paid.
 * Uses the QBO change feed (CDC), so only invoices changed since the last sync are read.
 */
export async function syncQboInvoicePayments(
  tenantId: string
): Promise<{ changed: number; markedPaid: number; skipped?: string }> {
  if (paymentSyncInFlight.has(tenantId)) return { changed: 0, markedPaid: 0, skipped: 'busy' };
  const integration = await loadIntegration(tenantId);
  if (!integration?.accessToken || !integration.realmId) {
    return { changed: 0, markedPaid: 0, skipped: 'not_connected' };
  }

  paymentSyncInFlight.add(tenantId);
  try {
    const startedAt = new Date();
    const last = Date.parse(String((integration as any).paymentSyncAt || ''));
    const oldest = startedAt.getTime() - QBO_CDC_MAX_LOOKBACK_MS;
    const since = new Date(
      Number.isFinite(last) ? Math.max(last - 5 * 60 * 1000, oldest) : oldest
    ).toISOString();

    const cdc = await qboRequest<any>(
      tenantId,
      'GET',
      `/cdc?entities=Invoice,Payment&changedSince=${encodeURIComponent(since)}&minorversion=65`
    );
    const invoiceById = new Map<string, any>();
    const knownPayments = new Map<string, any>();
    for (const block of cdc?.CDCResponse || []) {
      for (const qr of block?.QueryResponse || []) {
        for (const inv of Array.isArray(qr?.Invoice) ? qr.Invoice : []) {
          if (inv?.Id) invoiceById.set(String(inv.Id), inv);
        }
        for (const p of Array.isArray(qr?.Payment) ? qr.Payment : []) {
          if (p?.Id) knownPayments.set(String(p.Id), p);
        }
      }
    }

    const docs = getAdminDb().collection(`tenants/${tenantId}/documents`);
    const needInvoiceIds: string[] = [];
    // Payments changed (e.g. overpayment recorded, or the credit later applied elsewhere).
    for (const p of knownPayments.values()) {
      const owner = paymentOwnerInvoiceId(p);
      if (owner && !invoiceById.has(owner)) needInvoiceIds.push(owner);
    }
    const backfillPaid = !(integration as any).overpaymentBackfillAt;
    if (!Number.isFinite(last) || backfillPaid) {
      const linked = await docs.where('qboInvoiceId', '>', '').get();
      for (const d of linked.docs) {
        const data = d.data() || {};
        if (data.type !== 'invoice') continue;
        const isPaid = String(data.paymentStatus || '') === 'paid';
        if (backfillPaid || !isPaid) {
          needInvoiceIds.push(String(data.qboInvoiceId));
        }
      }
    }
    for (const inv of await fetchQboEntitiesById(
      tenantId,
      'Invoice',
      needInvoiceIds.filter((id) => !invoiceById.has(id))
    )) {
      if (inv?.Id) invoiceById.set(String(inv.Id), inv);
    }

    const invoices = [...invoiceById.values()].filter(
      (inv) => inv?.Id && inv.status !== 'Deleted'
    );
    await computeQboOverpayments(tenantId, invoices, knownPayments);

    let markedPaid = 0;
    for (const invoice of invoices) {
      const payments = (Array.isArray(invoice.LinkedTxn) ? invoice.LinkedTxn : [])
        .filter((linked: any) => linked?.TxnType === 'Payment' && knownPayments.has(String(linked.TxnId)))
        .map((linked: any) => knownPayments.get(String(linked.TxnId)) as QboPaymentLike);
      const matches = await docs.where('qboInvoiceId', '==', String(invoice.Id)).limit(5).get();
      for (const snap of matches.docs) {
        const doc = snap.data() || {};
        if (doc.type !== 'invoice') continue;
        const update = nurseryFieldsFromQboPayments(doc, invoice, payments);
        const link = invoice.InvoiceLink || invoice.invoiceLink;
        if (link && update.paymentStatus === 'paid') update.qboInvoiceLink = String(link).trim();
        if (update.paymentStatus === 'paid' && String(doc.paymentStatus || '') !== 'paid') {
          markedPaid += 1;
        }
        if (Object.keys(update).length > 0) {
          await snap.ref.set({ ...update, updatedAt: new Date().toISOString() }, { merge: true });
        }
      }
    }

    await integrationRef(tenantId).set(
      {
        paymentSyncAt: startedAt.toISOString(),
        ...(backfillPaid ? { overpaymentBackfillAt: startedAt.toISOString() } : {})
      },
      { merge: true }
    );
    if (markedPaid > 0) {
      console.log(`[quickbooks] marked ${markedPaid} invoice(s) paid from QBO for ${tenantId}`);
    }
    return { changed: invoices.length, markedPaid };
  } finally {
    paymentSyncInFlight.delete(tenantId);
  }
}

async function syncAllTenantsQboPayments() {
  if (!isQuickbooksConfigured() || !isFirebaseAdminConfigured()) return;
  const tenants = await getAdminDb().collection('tenants').select().get();
  for (const tenant of tenants.docs) {
    const qb = await integrationRef(tenant.id).get();
    if (!qb.exists || !qb.data()?.realmId) continue;
    try {
      await syncQboInvoicePayments(tenant.id);
    } catch (err: any) {
      console.warn('[quickbooks] payment sync failed', tenant.id, err?.message || err);
    }
  }
}

let paymentSyncTimerStarted = false;
function startQboPaymentSyncTimer() {
  if (paymentSyncTimerStarted) return;
  paymentSyncTimerStarted = true;
  setTimeout(() => void syncAllTenantsQboPayments(), 30 * 1000);
  setInterval(() => void syncAllTenantsQboPayments(), QBO_PAYMENT_SYNC_INTERVAL_MS);
}

function roundCreditMoney(amount: unknown): number {
  return Math.round((Number(amount) || 0) * 100) / 100;
}

function creditApplicationRows(data: any): any[] {
  return Array.isArray(data?.creditApplications) ? data.creditApplications : [];
}

function creditAppliedOnDoc(data: any): number {
  return roundCreditMoney(
    creditApplicationRows(data).reduce((sum, row) => sum + (Number(row?.amount) || 0), 0)
  );
}

function creditRefundedOnDoc(data: any): number {
  const rows = Array.isArray(data?.creditRefunds) ? data.creditRefunds : [];
  return roundCreditMoney(rows.reduce((sum, row) => sum + (Number(row?.amount) || 0), 0));
}

function creditRemainingOnDoc(data: any): number {
  return roundCreditMoney(
    Math.max(0, Math.abs(roundCreditMoney(data?.grandTotal)) - creditAppliedOnDoc(data) - creditRefundedOnDoc(data))
  );
}

/** Cash already recorded. A stored cent amount stays cash even when it is zero. */
function invoiceCashOnDoc(data: any): number {
  if (typeof data?.stripePaidAmountCents === 'number' && Number.isFinite(data.stripePaidAmountCents)) {
    return roundCreditMoney(data.stripePaidAmountCents / 100);
  }
  if (String(data?.paymentStatus || '') === 'paid') return roundCreditMoney(data?.grandTotal);
  return 0;
}

/**
 * Put a credit memo on an invoice. Both records share the same application.
 * When QuickBooks is connected, a $0 payment links the credit memo and the invoice.
 * If that payment fails, the local application is removed so it can be tried again.
 */
async function applyCreditMemoToInvoiceInternal(
  tenantId: string,
  invoiceId: string,
  creditMemoId: string,
  uid: string
): Promise<{
  amount: number;
  creditMemoNumber: string;
  invoiceNumber: string;
  qboPaymentId: string | null;
}> {
  if (!invoiceId || !creditMemoId || invoiceId === creditMemoId) {
    throw Object.assign(new Error('Choose a credit memo and an invoice.'), { status: 400 });
  }
  const db = getAdminDb();
  const invoiceRef = db.doc(`tenants/${tenantId}/documents/${invoiceId}`);
  const creditRef = db.doc(`tenants/${tenantId}/documents/${creditMemoId}`);

  const loadPair = async () => {
    const [invoiceSnap, creditSnap] = await Promise.all([invoiceRef.get(), creditRef.get()]);
    if (!invoiceSnap.exists || !creditSnap.exists) {
      throw Object.assign(new Error('Invoice or credit memo was not found.'), { status: 404 });
    }
    return { invoice: invoiceSnap.data() || {}, credit: creditSnap.data() || {} };
  };

  let { invoice, credit } = await loadPair();
  if (invoice.type !== 'invoice' || credit.type !== 'credit_memo') {
    throw Object.assign(new Error('Apply a credit memo to an invoice.'), { status: 400 });
  }
  if (String(invoice.customerId || '') !== String(credit.customerId || '')) {
    throw Object.assign(new Error('That credit memo belongs to a different customer.'), { status: 400 });
  }

  let integration: QbIntegration | null = null;
  try {
    integration = await loadIntegration(tenantId);
  } catch {
    integration = null;
  }
  const qboConnected = Boolean(integration?.realmId);

  if (qboConnected) {
    if (!String(invoice.qboInvoiceId || '').trim()) {
      await pushDocumentToQboInternal(tenantId, invoiceId, uid);
    }
    if (!String(credit.qboInvoiceId || '').trim()) {
      await pushDocumentToQboInternal(tenantId, creditMemoId, uid);
    }
    ({ invoice, credit } = await loadPair());
  }

  const invoiceNumber = String(invoice.documentNumber || invoiceId);
  const creditMemoNumber = String(credit.documentNumber || creditMemoId);
  const balance = roundCreditMoney(
    Math.max(0, roundCreditMoney(invoice.grandTotal) - invoiceCashOnDoc(invoice) - creditAppliedOnDoc(invoice))
  );
  const remaining = creditRemainingOnDoc(credit);
  const amount = roundCreditMoney(Math.min(balance, remaining));
  if (amount <= 0.009) {
    const already = creditApplicationRows(invoice).find(
      (row) => String(row?.creditMemoId || '') === creditMemoId
    );
    if (already) {
      return {
        amount: roundCreditMoney(already.amount),
        creditMemoNumber,
        invoiceNumber,
        qboPaymentId: already.qboPaymentId ? String(already.qboPaymentId) : null
      };
    }
    throw Object.assign(new Error('This credit memo has nothing left to apply to the invoice.'), {
      status: 400
    });
  }

  const invoiceQboId = String(invoice.qboInvoiceId || '').trim();
  const creditQboId = String(credit.qboInvoiceId || '').trim();
  if (qboConnected && (!invoiceQboId || !creditQboId)) {
    throw Object.assign(
      new Error('Push the invoice and the credit memo to QuickBooks before applying the credit.'),
      { status: 400 }
    );
  }

  const appliedAt = new Date().toISOString();
  const applicationId = `credapp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const application = {
    id: applicationId,
    creditMemoId,
    creditMemoNumber,
    invoiceId,
    invoiceNumber,
    amount,
    appliedAt,
    qboPaymentId: null as string | null
  };

  const writeApplication = async (qboPaymentId: string | null) => {
    const row = { ...application, qboPaymentId };
    await db.runTransaction(async (tx) => {
      const invoiceSnap = await tx.get(invoiceRef);
      const creditSnap = await tx.get(creditRef);
      const freshInvoice = invoiceSnap.data() || {};
      const freshCredit = creditSnap.data() || {};
      const freshBalance = roundCreditMoney(
        Math.max(
          0,
          roundCreditMoney(freshInvoice.grandTotal) -
            invoiceCashOnDoc(freshInvoice) -
            creditAppliedOnDoc(freshInvoice)
        )
      );
      const freshRemaining = creditRemainingOnDoc(freshCredit);
      if (freshBalance + 0.009 < amount || freshRemaining + 0.009 < amount) {
        throw Object.assign(new Error('That credit was already applied. Refresh and try again.'), {
          status: 409
        });
      }
      const cash = invoiceCashOnDoc(freshInvoice);
      const nextBalance = roundCreditMoney(
        roundCreditMoney(freshInvoice.grandTotal) - cash - creditAppliedOnDoc(freshInvoice) - amount
      );
      const invoicePatch: Record<string, unknown> = {
        creditApplications: [...creditApplicationRows(freshInvoice), row],
        updatedAt: appliedAt
      };
      if (nextBalance <= 0.009) {
        invoicePatch.paymentStatus = 'paid';
        if (typeof freshInvoice.stripePaidAmountCents !== 'number') {
          invoicePatch.stripePaidAmountCents = Math.round(cash * 100);
        }
        if (!freshInvoice.paidAt) invoicePatch.paidAt = appliedAt;
      }
      const creditPatch: Record<string, unknown> = {
        creditApplications: [...creditApplicationRows(freshCredit), row],
        updatedAt: appliedAt
      };
      if (!String(freshCredit.referencedInvoiceNumber || '').trim()) {
        creditPatch.referencedInvoiceNumber = invoiceNumber;
      }
      tx.set(invoiceRef, invoicePatch, { merge: true });
      tx.set(creditRef, creditPatch, { merge: true });
    });
  };

  const removeApplication = async () => {
    await db.runTransaction(async (tx) => {
      const invoiceSnap = await tx.get(invoiceRef);
      const creditSnap = await tx.get(creditRef);
      const freshInvoice = invoiceSnap.data() || {};
      const freshCredit = creditSnap.data() || {};
      const invoiceRows = creditApplicationRows(freshInvoice).filter((row) => row?.id !== applicationId);
      const creditRows = creditApplicationRows(freshCredit).filter((row) => row?.id !== applicationId);
      const cash = invoiceCashOnDoc({ ...freshInvoice, creditApplications: invoiceRows });
      const stillCovered = roundCreditMoney(
        roundCreditMoney(freshInvoice.grandTotal) - cash - creditAppliedOnDoc({ creditApplications: invoiceRows })
      );
      const invoicePatch: Record<string, unknown> = {
        creditApplications: invoiceRows,
        updatedAt: new Date().toISOString()
      };
      if (stillCovered > 0.009 && freshInvoice.paymentStatus === 'paid') {
        invoicePatch.paymentStatus = 'unpaid';
        if (cash <= 0.009) {
          invoicePatch.paidAt = null;
          invoicePatch.stripePaidAmountCents = 0;
        }
      }
      tx.set(invoiceRef, invoicePatch, { merge: true });
      tx.set(
        creditRef,
        { creditApplications: creditRows, updatedAt: new Date().toISOString() },
        { merge: true }
      );
    });
  };

  await writeApplication(null);

  let qboPaymentId: string | null = null;
  if (qboConnected) {
    try {
      const invRes = await qboRequest<any>(
        tenantId,
        'GET',
        `/invoice/${invoiceQboId}?minorversion=65`
      );
      const customerRef = String(invRes?.Invoice?.CustomerRef?.value || '').trim();
      if (!customerRef) {
        throw Object.assign(new Error('QuickBooks invoice is missing a customer.'), { status: 400 });
      }
      const created = await qboRequest<any>(tenantId, 'POST', '/payment?minorversion=65', {
        CustomerRef: { value: customerRef },
        TotalAmt: 0,
        PrivateNote: `Credit memo ${creditMemoNumber} applied to invoice ${invoiceNumber}`,
        Line: [
          { Amount: amount, LinkedTxn: [{ TxnId: invoiceQboId, TxnType: 'Invoice' }] },
          { Amount: amount, LinkedTxn: [{ TxnId: creditQboId, TxnType: 'CreditMemo' }] }
        ]
      });
      qboPaymentId = created?.Payment?.Id ? String(created.Payment.Id) : null;
      if (qboPaymentId) {
        const stamp = (rows: any[]) =>
          rows.map((row) => (row?.id === applicationId ? { ...row, qboPaymentId } : row));
        const [invoiceSnap, creditSnap] = await Promise.all([invoiceRef.get(), creditRef.get()]);
        await invoiceRef.set(
          { creditApplications: stamp(creditApplicationRows(invoiceSnap.data() || {})), updatedAt: new Date().toISOString() },
          { merge: true }
        );
        await creditRef.set(
          { creditApplications: stamp(creditApplicationRows(creditSnap.data() || {})), updatedAt: new Date().toISOString() },
          { merge: true }
        );
      }
    } catch (err) {
      try {
        await removeApplication();
      } catch (rollbackErr: any) {
        console.warn('[quickbooks] credit apply rollback failed', rollbackErr?.message || rollbackErr);
      }
      throw err;
    }
  }

  return { amount, creditMemoNumber, invoiceNumber, qboPaymentId };
}

export function registerQuickbooksRoutes(app: Express) {
  startQboPaymentSyncTimer();

  app.post('/api/quickbooks/sync-payments', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);
      res.json(await syncQboInvoicePayments(tenantId));
    })
  );

  app.get('/api/quickbooks/config-status', (_req, res) => {
    const quickbooks = isQuickbooksConfigured();
    const firebaseAdmin = isFirebaseAdminConfigured();
    let redirectUri: string | null = null;
    try {
      redirectUri = requireQbConfig().redirectUri;
    } catch {
      redirectUri = null;
    }
    res.json({
      configured: quickbooks && firebaseAdmin,
      quickbooks,
      firebaseAdmin,
      redirectUri,
      environment: qbEnv()
    });
  });

  app.get('/api/quickbooks/status', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.query.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertAdminOrOwner(tenantId, uid);
      const integration = await loadIntegration(tenantId);
      const connected = Boolean(integration?.realmId && integration?.refreshToken);
      let companyName: string | null = null;
      if (connected) {
        try {
          const info = await qboRequest<any>(
            tenantId,
            'GET',
            `/companyinfo/${integration!.realmId}?minorversion=65`
          );
          companyName =
            info?.CompanyInfo?.CompanyName ||
            info?.CompanyInfo?.LegalName ||
            null;
        } catch {
          companyName = null;
        }
      }
      res.json({
        connected,
        realmId: integration?.realmId || null,
        connectedAt: integration?.connectedAt || null,
        environment: integration?.environment || qbEnv(),
        configured: isQuickbooksConfigured() && isFirebaseAdminConfigured(),
        companyName
      });
    })
  );

  app.post('/api/quickbooks/connect', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      const mode = req.body?.mode === 'user' ? 'user' : 'company';
      if (mode === 'user') {
        await assertCanPushInvoice(tenantId, uid);
        const integration = await loadIntegration(tenantId);
        if (!integration?.realmId) {
          res.status(400).json({ error: 'Connect the company QuickBooks first (owner/admin).' });
          return;
        }
      } else {
        await assertAdminOrOwner(tenantId, uid);
      }
      const { clientId, redirectUri } = requireQbConfig();
      const state = signState({
        tenantId,
        uid,
        mode,
        exp: Date.now() + 15 * 60 * 1000
      });
      const url = new URL(INTUIT_AUTHORIZE);
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', QBO_SCOPE);
      url.searchParams.set('state', state);
      res.json({ authorizeUrl: url.toString() });
    })
  );

  app.get('/api/quickbooks/callback', async (req, res) => {
    try {
      const code = String(req.query.code || '');
      const state = String(req.query.state || '');
      const realmId = String(req.query.realmId || '');
      const error = String(req.query.error || '');
      if (error) {
        res.redirect(`${appOrigin()}/?qb=error&message=${encodeURIComponent(error)}`);
        return;
      }
      if (!code || !state || !realmId) {
        res.redirect(`${appOrigin()}/?qb=error&message=${encodeURIComponent('Missing OAuth fields')}`);
        return;
      }

      const { tenantId, uid, mode } = verifyState(state);
      if (mode === 'user') {
        await assertCanPushInvoice(tenantId, uid);
      } else {
        await assertAdminOrOwner(tenantId, uid);
      }
      const { redirectUri } = requireQbConfig();
      const token = await exchangeToken(
        new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri
        })
      );

      const now = new Date().toISOString();
      if (mode === 'user') {
        const integration = await loadIntegration(tenantId);
        if (!integration?.realmId || integration.realmId !== realmId) {
          res.redirect(
            `${appOrigin()}/?qb=error&message=${encodeURIComponent(
              'You picked a different QuickBooks company than the one NurseryOS is connected to.'
            )}`
          );
          return;
        }
        const conn: QbUserConnection = {
          uid,
          realmId,
          accessToken: token.access_token,
          refreshToken: token.refresh_token,
          accessTokenExpiresAt: Date.now() + token.expires_in * 1000,
          ...(token.x_refresh_token_expires_in
            ? { refreshTokenExpiresAt: Date.now() + token.x_refresh_token_expires_in * 1000 }
            : {}),
          connectedAt: now,
          updatedAt: now,
          error: null
        };
        await userConnectionRef(tenantId, uid).set(conn);
        res.redirect(`${appOrigin()}/?qb=user-connected`);
        return;
      }

      const doc: QbIntegration = {
        provider: 'quickbooks',
        realmId,
        accessToken: token.access_token,
        refreshToken: token.refresh_token,
        accessTokenExpiresAt: Date.now() + token.expires_in * 1000,
        refreshTokenExpiresAt: token.x_refresh_token_expires_in
          ? Date.now() + token.x_refresh_token_expires_in * 1000
          : undefined,
        connectedAt: now,
        connectedByUserId: uid,
        environment: qbEnv(),
        updatedAt: now
      };
      await integrationRef(tenantId).set(doc, { merge: true });
      res.redirect(`${appOrigin()}/?qb=connected`);
    } catch (err: any) {
      console.error('[quickbooks] callback failed', err);
      res.redirect(
        `${appOrigin()}/?qb=error&message=${encodeURIComponent(err?.message || 'Connect failed')}`
      );
    }
  });

  /** Which team members have linked their own QuickBooks login (no tokens returned). */
  app.get('/api/quickbooks/user-connections', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.query.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);
      const integration = await loadIntegration(tenantId);
      const snap = await getAdminDb().collection(`tenants/${tenantId}/integrations`).get();
      const connections = snap.docs
        .filter((d) => d.id.startsWith('quickbooks_user_'))
        .map((d) => {
          const c = d.data() as QbUserConnection;
          return {
            uid: c.uid,
            connectedAt: c.connectedAt,
            error: c.error || (integration?.realmId && c.realmId !== integration.realmId
              ? 'Connected to a different QuickBooks company.'
              : null)
          };
        });
      res.json({ connections });
    })
  );

  app.post('/api/quickbooks/user-disconnect', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const targetUid = String(req.body?.userId || uid);
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      if (targetUid === uid) await assertCanPushInvoice(tenantId, uid);
      else await assertAdminOrOwner(tenantId, uid);
      await userConnectionRef(tenantId, targetUid).delete();
      res.json({ success: true });
    })
  );

  app.post('/api/quickbooks/disconnect', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertAdminOrOwner(tenantId, uid);
      await integrationRef(tenantId).delete();
      res.json({ success: true });
    })
  );

  app.post('/api/quickbooks/push-invoice', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const documentId = String(req.body?.documentId || '');
      if (!tenantId || !documentId) {
        res.status(400).json({ error: 'tenantId and documentId are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);

      const result = await pushDocumentToQboInternal(tenantId, documentId, uid);

      res.json({
        success: true,
        qboInvoiceId: result.qboInvoiceId,
        qboDocType: result.qboDocType,
        qboDocNumber: result.qboDocNumber,
        documentNumber: result.documentNumber,
        qboInvoiceLink: result.qboInvoiceLink,
        customerName: result.customerName,
        totalAmt: result.totalAmt,
        lineCount: result.lineCount,
        linePreview: result.linePreview,
        environment: result.environment,
        companyName: result.companyName,
        verified: result.verified,
        reused: result.reused,
        updated: result.updated,
        openUrl: result.qboOpenUrl,
        sandboxUrl:
          result.environment === 'sandbox' ? `${qbAppBase('sandbox')}/app/invoices` : null
      });
    })
  );

  /**
   * Ensure invoice is in QBO and return the hosted pay link (Intuit invoiceLink).
   * Creates/pushes the invoice when needed. Stays in NurseryOS except the customer pay tab.
   */
  app.post('/api/quickbooks/ensure-pay-link', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const documentId = String(req.body?.documentId || '');
      if (!tenantId || !documentId) {
        res.status(400).json({ error: 'tenantId and documentId are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);

      const docRef = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
      const snap = await docRef.get();
      if (!snap.exists) {
        res.status(404).json({ error: 'Invoice document not found.' });
        return;
      }
      const doc = snap.data() || {};
      if (doc.type !== 'invoice') {
        res.status(400).json({ error: 'Pay links are only available for invoices.' });
        return;
      }

      let qboInvoiceId = String(doc.qboInvoiceId || '').trim();
      let qboInvoiceLink = sanitizeCustomerPayLink(
        doc.qboInvoiceLink ? String(doc.qboInvoiceLink).trim() : ''
      );

      if (qbEnv() === 'sandbox') {
        throw sandboxPayLinkError();
      }

      if (qboInvoiceId) {
        const stillThere = await getQboSalesTxn(tenantId, 'invoice', qboInvoiceId);
        if (!stillThere) {
          qboInvoiceId = '';
          qboInvoiceLink = null;
        }
      }

      if (!qboInvoiceId) {
        const pushed = await pushDocumentToQboInternal(tenantId, documentId, uid);
        qboInvoiceId = pushed.qboInvoiceId;
        qboInvoiceLink = pushed.qboInvoiceLink || null;
      } else if (!qboInvoiceLink) {
        qboInvoiceLink = await fetchQboInvoiceLink(tenantId, qboInvoiceId);
        if (qboInvoiceLink) {
          await docRef.set(
            { qboInvoiceLink, updatedAt: new Date().toISOString() },
            { merge: true }
          );
        }
      }

      if (!qboInvoiceLink) {
        res.status(400).json({
          error:
            'QuickBooks did not return a working pay link. In your live QuickBooks company: turn on Payments (card/ACH), make sure the customer email is on the invoice, push again, then copy the pay link.'
        });
        return;
      }

      res.json({
        success: true,
        url: qboInvoiceLink,
        qboInvoiceId,
        qboInvoiceLink
      });
    })
  );

  /**
   * Pull payment status from QBO into NurseryOS (Balance === 0 → mark paid).
   */
  app.post('/api/quickbooks/refresh-payment-status', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const documentId = String(req.body?.documentId || '');
      if (!tenantId || !documentId) {
        res.status(400).json({ error: 'tenantId and documentId are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);

      const docRef = getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`);
      const snap = await docRef.get();
      if (!snap.exists) {
        res.status(404).json({ error: 'Invoice document not found.' });
        return;
      }
      const doc = snap.data() || {};
      if (doc.type !== 'invoice') {
        res.status(400).json({ error: 'Only invoices have payment status.' });
        return;
      }

      let qboInvoiceId = String(doc.qboInvoiceId || '').trim();
      if (!qboInvoiceId) {
        res.status(400).json({
          error: 'Push this invoice to QuickBooks first (or create a QBO pay link).',
          paid: false
        });
        return;
      }

      const invRes = await qboRequest<any>(
        tenantId,
        'GET',
        `/invoice/${encodeURIComponent(qboInvoiceId)}?minorversion=65&include=invoiceLink`
      );
      const invoice = invRes?.Invoice;
      if (!invoice?.Id) {
        res.status(404).json({ error: 'QuickBooks invoice not found.', paid: false });
        return;
      }

      const balance = Number(invoice.Balance);
      const totalAmt = Number(invoice.TotalAmt);
      const link = invoice.InvoiceLink || invoice.invoiceLink;
      const qboInvoiceLink = link ? String(link).trim() : doc.qboInvoiceLink || null;
      const knownPayments = new Map<string, any>();
      await computeQboOverpayments(tenantId, [invoice], knownPayments);
      const payments = [...knownPayments.values()] as QboPaymentLike[];
      const fields = nurseryFieldsFromQboPayments(doc, invoice, payments);
      if (qboInvoiceLink && qboInvoiceLink !== doc.qboInvoiceLink) {
        fields.qboInvoiceLink = qboInvoiceLink;
      }
      if (Object.keys(fields).length > 0) {
        await docRef.set({ ...fields, updatedAt: new Date().toISOString() }, { merge: true });
      }
      const paymentStatus = String(fields.paymentStatus || doc.paymentStatus || 'unpaid');
      const overpaidAmount = Number(
        fields.overpaidAmount != null ? fields.overpaidAmount : doc.overpaidAmount || 0
      );

      res.json({
        overpaidAmount,
        paid: paymentStatus === 'paid',
        balance: Number.isFinite(balance) ? balance : null,
        totalAmt: Number.isFinite(totalAmt) ? totalAmt : null,
        qboInvoiceLink: qboInvoiceLink || null,
        paymentStatus
      });
    })
  );

  /**
   * Create a QuickBooks Receive Payment against a previously pushed invoice.
   * Used after Mark paid in NurseryOS (or legacy Stripe collect).
   */
  app.post('/api/quickbooks/push-payment', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const documentId = String(req.body?.documentId || '');
      const documentIds = Array.isArray(req.body?.documentIds)
        ? req.body.documentIds.map((id: unknown) => String(id || '').trim()).filter(Boolean)
        : [];
      const ids = documentIds.length > 0 ? documentIds : documentId ? [documentId] : [];
      if (!tenantId || ids.length === 0) {
        res.status(400).json({ error: 'tenantId and documentId are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);

      const result =
        ids.length > 1
          ? await syncPaidInvoicePaymentBatchToQbo(tenantId, ids, { uid })
          : await syncPaidInvoicePaymentToQbo(tenantId, ids[0], { uid });
      if (!result.synced && result.reason === 'invoice_not_pushed') {
        res.status(400).json({
          error:
            'Push this invoice to QuickBooks first, then sync the payment (or collect via QBO pay link).',
          reason: result.reason
        });
        return;
      }
      if (!result.synced && result.reason === 'not_paid') {
        res.status(400).json({
          error: 'Record the amount received on the invoice before syncing it to QuickBooks.',
          reason: result.reason
        });
        return;
      }
      if (!result.synced && result.reason === 'not_connected') {
        res.status(400).json({
          error: 'Connect QuickBooks in Team settings first.',
          reason: result.reason
        });
        return;
      }
      if (!result.synced && !result.skipped) {
        res.status(400).json({
          error: 'Could not sync payment to QuickBooks.',
          reason: result.reason || null
        });
        return;
      }

      res.json({
        success: true,
        ...result
      });
    })
  );

  /** Apply a credit memo onto one invoice, and link them in QuickBooks when connected. */
  app.post('/api/quickbooks/apply-credit', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '').trim();
      const invoiceId = String(req.body?.invoiceId || '').trim();
      const creditMemoId = String(req.body?.creditMemoId || '').trim();
      if (!tenantId || !invoiceId || !creditMemoId) {
        res.status(400).json({ error: 'tenantId, invoiceId, and creditMemoId are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);
      const result = await applyCreditMemoToInvoiceInternal(tenantId, invoiceId, creditMemoId, uid);
      res.json({ success: true, ...result });
    })
  );

  /**
   * Push a NurseryOS vendor bill to QuickBooks as an AP Bill (same connected company).
   */
  app.post('/api/quickbooks/push-bill', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const billId = String(req.body?.billId || '');
      if (!tenantId || !billId) {
        res.status(400).json({ error: 'tenantId and billId are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);

      const result = await pushVendorBillToQboInternal(tenantId, billId, uid);
      res.json({
        success: true,
        alreadySynced: result.alreadySynced,
        updated: result.updated,
        qboBillId: result.qboBillId,
        qboDocNumber: result.qboDocNumber,
        vendorName: result.vendorName,
        totalAmt: result.totalAmt,
        environment: result.environment,
        companyName: result.companyName,
        openUrl: result.openUrl
      });
    })
  );

  /** Payments already applied to one vendor bill in QuickBooks. */
  app.get('/api/quickbooks/bill-applications', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.query.tenantId || '');
      const billId = String(req.query.billId || '');
      if (!tenantId || !billId) {
        res.status(400).json({ error: 'tenantId and billId are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);
      const applications = await listVendorBillQboApplications(tenantId, billId);
      res.json({ applications });
    })
  );

  /**
   * Create a QuickBooks Bill Payment against a previously pushed vendor bill.
   */
  app.post('/api/quickbooks/push-bill-payment', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const billId = String(req.body?.billId || '');
      if (!tenantId || !billId) {
        res.status(400).json({ error: 'tenantId and billId are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);

      const result = await syncPaidVendorBillPaymentToQbo(tenantId, billId, { uid });
      if (!result.synced && result.reason === 'bill_not_pushed') {
        res.status(400).json({
          error:
            'Push this vendor bill to QuickBooks first, then mark it paid again to record the Bill Payment.',
          reason: result.reason
        });
        return;
      }
      if (!result.synced && result.reason === 'not_paid') {
        res.status(400).json({
          error: 'Mark the vendor bill paid before syncing the payment to QuickBooks.',
          reason: result.reason
        });
        return;
      }
      if (!result.synced && result.reason === 'not_connected') {
        res.status(400).json({
          error: 'Connect QuickBooks in Team settings first.',
          reason: result.reason
        });
        return;
      }
      if (!result.synced && !result.skipped) {
        res.status(400).json({
          error: 'Could not sync bill payment to QuickBooks.',
          reason: result.reason || null
        });
        return;
      }

      res.json({
        success: true,
        ...result
      });
    })
  );

  /** Edit the amount on each bill, or void the whole payment so the bills can be paid again. */
  app.post('/api/quickbooks/revise-bill-payment', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
      if (!tenantId || lines.length === 0) {
        res.status(400).json({ error: 'tenantId and lines are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);
      const result = await reviseVendorBillPayment(
        tenantId,
        lines.map((line: { billId?: string; amount?: number }) => ({
          billId: String(line?.billId || ''),
          amount: Number(line?.amount)
        })),
        uid
      );
      res.json({ success: true, ...result });
    })
  );

  // List recent invoices in the connected QBO company (debug / find-what-was-pushed)
  app.get('/api/quickbooks/recent-invoices', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.query.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertAdminOrOwner(tenantId, uid);
      const integration = await loadIntegration(tenantId);
      if (!integration?.realmId) {
        res.status(400).json({ error: 'QuickBooks is not connected.' });
        return;
      }
      const env = integration.environment || qbEnv();
      const companyName = await fetchCompanyName(tenantId, integration.realmId);
      const result = await qboRequest<any>(
        tenantId,
        'GET',
        `/query?query=${encodeURIComponent(
          'SELECT Id, DocNumber, TxnDate, TotalAmt, CustomerRef FROM Invoice ORDERBY MetaData.CreateTime DESC MAXRESULTS 10'
        )}&minorversion=65`
      );
      const invoices = (result?.QueryResponse?.Invoice || []).map((inv: any) => ({
        id: String(inv.Id),
        docNumber: inv.DocNumber ? String(inv.DocNumber) : null,
        txnDate: inv.TxnDate ? String(inv.TxnDate) : null,
        totalAmt: inv.TotalAmt != null ? Number(inv.TotalAmt) : null,
        customerName: inv.CustomerRef?.name ? String(inv.CustomerRef.name) : null,
        openUrl: qbTxnOpenUrl(env, 'invoice', String(inv.Id), integration.realmId)
      }));
      res.json({
        environment: env,
        companyName,
        realmId: integration.realmId,
        invoices
      });
    })
  );

  /**
   * Highest DocNumber used in QuickBooks for invoices/estimates/credit memos.
   * NurseryOS uses this when allocating the next local document number so QBO-only
   * invoices do not collide with the next NurseryOS invoice.
   */
  app.get('/api/quickbooks/highest-doc-number', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.query.tenantId || '');
      const typeRaw = String(req.query.type || 'invoice');
      const kind =
        typeRaw === 'estimate' || typeRaw === 'credit_memo' ? typeRaw : 'invoice';
      if (!tenantId) {
        res.status(400).json({ error: 'tenantId is required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);
      const integration = await loadIntegration(tenantId);
      if (!integration?.realmId) {
        res.json({ connected: false, highest: null, type: kind });
        return;
      }
      const highest = await fetchHighestQboNumericDocNumber(tenantId, kind);
      res.json({ connected: true, highest, type: kind });
    })
  );

  app.post('/api/quickbooks/delete-document', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const documentId = String(req.body?.documentId || '');
      if (!tenantId || !documentId) {
        res.status(400).json({ error: 'tenantId and documentId are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);

      const integration = await loadIntegration(tenantId);
      if (!integration?.realmId) {
        res.json({ skipped: true, reason: 'not_connected' });
        return;
      }

      const snap = await getAdminDb().doc(`tenants/${tenantId}/documents/${documentId}`).get();
      const doc = snap.exists ? snap.data() || {} : {};
      const qboId = String(doc.qboInvoiceId || req.body?.qboInvoiceId || '').trim();
      if (!qboId) {
        res.json({ skipped: true, reason: snap.exists ? 'not_synced' : 'not_found' });
        return;
      }
      const docType = salesDocKind(doc.type || req.body?.documentType) || 'invoice';
      const result = await deleteQboTxn(tenantId, docType, qboId);
      res.json({ success: true, ...result });
    })
  );

  app.post('/api/quickbooks/delete-bill', (req, res) =>
    withAuth(req, res, async (uid) => {
      const tenantId = String(req.body?.tenantId || '');
      const billId = String(req.body?.billId || '');
      if (!tenantId || !billId) {
        res.status(400).json({ error: 'tenantId and billId are required.' });
        return;
      }
      await assertCanPushInvoice(tenantId, uid);

      const integration = await loadIntegration(tenantId);
      if (!integration?.realmId) {
        res.json({ skipped: true, reason: 'not_connected' });
        return;
      }

      const snap = await getAdminDb().doc(`tenants/${tenantId}/vendorBills/${billId}`).get();
      if (!snap.exists) {
        res.json({ skipped: true, reason: 'not_found' });
        return;
      }
      const bill = snap.data() || {};
      const qboId = String(bill.qboBillId || '').trim();
      if (!qboId) {
        res.json({ skipped: true, reason: 'not_synced' });
        return;
      }
      const result = await deleteQboTxn(tenantId, 'bill', qboId);
      res.json({ success: true, ...result });
    })
  );
}
