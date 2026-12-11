import type { Express, Request, Response } from 'express';
import crypto from 'crypto';
import admin from 'firebase-admin';
import type { DocumentReference } from 'firebase-admin/firestore';
import {
  getAdminDb,
  isFirebaseAdminConfigured,
  verifyFirebaseIdToken
} from './firebaseAdmin';
import { OWNER_INVITE_TTL_MS } from '../src/lib/securityPolicy';
import { resetTokenDocId } from './securityReset';
import { sendSecurityNotice } from './securityMail';

/** Mirror of client DEFAULT_CONTAINER_WEIGHTS — keep in sync with src/data/defaultWeights.ts */
const DEFAULT_CONTAINER_WEIGHTS = [
  { id: '#1', name: '#1 / 1-Gallon Pot', label: '#1', weightLbs: 3 },
  { id: '#3', name: '#3 / 3-Gallon Pot', label: '#3', weightLbs: 13 },
  { id: '#5', name: '#5 / 5-Gallon Pot', label: '#5', weightLbs: 25 },
  { id: '#7', name: '#7 / 7-Gallon Pot', label: '#7', weightLbs: 30 },
  { id: '#10', name: '#10 / 10-Gallon Pot', label: '#10', weightLbs: 45 },
  { id: '#15', name: '#15 / 15-Gallon Pot', label: '#15', weightLbs: 60 },
  { id: '#30', name: '#30 / 30-Gallon Pot', label: '#30', weightLbs: 150 },
  { id: '#45', name: '#45 / 45-Gallon Pot', label: '#45', weightLbs: 225 },
  { id: '#65', name: '#65 / 65-Gallon Pot', label: '#65', weightLbs: 325 },
  { id: '#100', name: '#100 / 100-Gallon Pot', label: '#100', weightLbs: 500 },
  { id: 'B&B', name: 'Balled & Burlapped (B&B)', label: 'B&B', weightLbs: 250 },
  { id: '4 inch', name: '4-inch Pot', label: '4 inch', weightLbs: 0.44 },
  { id: '6 inch', name: '6-inch Pot', label: '6 inch', weightLbs: 2 },
  { id: 'Tray', name: '18 ct flat / Tray', label: 'Tray', weightLbs: 8 },
  { id: 'Other', name: 'Other / Custom Size', label: 'Other', weightLbs: 0 }
];

const ALL_MODULE_IDS = new Set([
  'orders',
  'trucks',
  'customers',
  'inventory',
  'invoicing',
  'reports',
  'tasks',
  'bol',
  'vendors',
  'textVendors',
  'profit',
  'payments',
  'quickbooks',
  'purchasing',
  'billPay',
  'melioBillPay'
]);

type AccessRequestStatus = 'pending' | 'approved' | 'declined';

export interface AccessRequestDoc {
  displayName: string;
  nurseryName: string;
  email: string;
  phone?: string;
  message: string;
  locale: string;
  status: AccessRequestStatus;
  createdAt: string;
  updatedAt: string;
  approvedTenantId?: string | null;
  approvedAt?: string | null;
  approvedByUserId?: string | null;
  declinedAt?: string | null;
  declinedByUserId?: string | null;
}

function httpError(res: Response, err: any) {
  const status = typeof err?.status === 'number' ? err.status : 500;
  console.error('[platform]', err);
  res.status(status).json({
    error: err?.message || 'Platform request failed.'
  });
}

function looksLikeEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function slugifyNurseryName(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${base || 'nursery'}-${suffix}`;
}

function appBaseUrl(req: Request): string {
  const fromEnv =
    process.env.APP_URL?.trim() ||
    process.env.PUBLIC_APP_URL?.trim() ||
    process.env.VITE_APP_URL?.trim();
  if (fromEnv) return fromEnv.replace(/\/$/, '');

  // Prefer the public product domain — never use Railway's *.up.railway.app host
  // for Firebase action links (that domain is usually not Auth-allowlisted).
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .trim()
    .toLowerCase();
  if (
    host &&
    !host.includes('railway.app') &&
    !host.includes('localhost') &&
    !host.startsWith('127.0.0.1')
  ) {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https');
    return `${proto}://${host}`.replace(/\/$/, '');
  }

  return 'https://nurseryos.app';
}

async function createOwnerSetPasswordLink(
  email: string,
  continueUrl: string,
  tenantId: string
): Promise<string> {
  const normalized = email.trim().toLowerCase();
  const user = await admin.auth().getUserByEmail(normalized);
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenId = await resetTokenDocId(rawToken);
  const now = Date.now();
  await getAdminDb().doc(`securityResetTokens/${tokenId}`).set({
    uid: user.uid,
    email: normalized,
    tenantId: tenantId.trim(),
    expiresAt: now + OWNER_INVITE_TTL_MS,
    usedAt: null,
    createdAt: now,
    purpose: 'owner_invite'
  });
  const base = continueUrl.replace(/\/$/, '');
  return `${base}/?melioReset=${encodeURIComponent(rawToken)}`;
}

async function sendOwnerWelcomeEmail(params: {
  email: string;
  displayName?: string;
  nurseryName: string;
  continueUrl: string;
  tenantId: string;
}): Promise<{ resetLink: string; messageId: string }> {
  const resetLink = await createOwnerSetPasswordLink(
    params.email,
    params.continueUrl,
    params.tenantId
  );
  const displayName = (params.displayName || '').trim();
  const nurseryName = params.nurseryName.trim();

  const text = [
    `Hi${displayName ? ` ${displayName}` : ''},`,
    '',
    `Your NurseryOS workspace for ${nurseryName} is ready.`,
    '',
    'Set your password and sign in here:',
    resetLink,
    '',
    'This link works for 7 days and can be used once.',
    '',
    'If you did not request access, you can ignore this email.',
    '',
    '— NurseryOS'
  ].join('\n');

  const html = `
    <p>Hi${displayName ? ` ${escapeHtml(displayName)}` : ''},</p>
    <p>Your NurseryOS workspace for <strong>${escapeHtml(nurseryName)}</strong> is ready.</p>
    <p><a href="${escapeHtml(resetLink)}">Set your password and sign in</a></p>
    <p>This link works for 7 days and can be used once.</p>
    <p style="color:#64748b;font-size:12px;">If the button does not work, copy this link:<br/>${escapeHtml(resetLink)}</p>
    <p>— NurseryOS</p>
  `;

  const messageId = await sendViaResend({
    fromName: 'NurseryOS',
    to: params.email,
    subject: `Your NurseryOS workspace is ready — ${nurseryName}`,
    text,
    html
  });

  return { resetLink, messageId };
}

/** After an owner sets a password from the seller-console link. Never throws to the caller. */
export async function recordOwnerAccountReady(input: {
  uid: string;
  email: string;
  tenantId?: string;
}): Promise<void> {
  const email = input.email.trim().toLowerCase();
  const uid = input.uid.trim();
  if (!uid || !email) return;
  const db = getAdminDb();
  const explicitId = String(input.tenantId || '').trim();
  const matches = explicitId
    ? [explicitId]
    : (
        await db.collection('tenants').where('ownerId', '==', uid).limit(5).get()
      ).docs.map((doc) => doc.id);
  if (matches.length === 0) return;

  const at = new Date().toISOString();
  const names: string[] = [];
  for (const tenantId of matches) {
    const ref = db.doc(`tenants/${tenantId}`);
    const snap = await ref.get();
    if (!snap.exists) continue;
    names.push(String(snap.data()?.name || tenantId).trim() || tenantId);
    await ref.set(
      { ownerAccountReadyAt: at, ownerAccountReadyEmail: email },
      { merge: true }
    );
  }
  if (names.length === 0) return;

  const admins = await db.collection('users').where('isPlatformAdmin', '==', true).get();
  const seen = new Set<string>();
  const nurseryList = names.join(', ');
  const text = `${email} set a password for ${nurseryList}. They can sign in now.`;
  for (const adminDoc of admins.docs) {
    const to = String(adminDoc.data()?.email || '').trim().toLowerCase();
    if (!to || to === email || seen.has(to)) continue;
    seen.add(to);
    await sendSecurityNotice(to, `NurseryOS owner account ready — ${nurseryList}`, text);
  }
}

async function resolveNurseryOwner(tenantId: string): Promise<{
  uid: string;
  email: string;
  displayName: string;
  nurseryName: string;
}> {
  const db = getAdminDb();
  const tenantSnap = await db.doc(`tenants/${tenantId}`).get();
  if (!tenantSnap.exists) {
    throw Object.assign(new Error('Nursery not found.'), { status: 404 });
  }
  const tenant = tenantSnap.data() || {};
  const nurseryName = String(tenant.name || tenantId).trim();
  const ownerId = String(tenant.ownerId || '').trim();
  if (!ownerId) {
    throw Object.assign(new Error('This nursery has no owner on file.'), { status: 400 });
  }

  const memberSnap = await db.doc(`tenants/${tenantId}/members/${ownerId}`).get();
  const member = memberSnap.exists ? memberSnap.data() || {} : {};
  let email = String(member.email || '').trim().toLowerCase();
  let displayName = String(member.displayName || '').trim();

  try {
    const authUser = await admin.auth().getUser(ownerId);
    if (!email && authUser.email) email = authUser.email.toLowerCase();
    if (!displayName && authUser.displayName) displayName = authUser.displayName;
  } catch {
    // Auth user missing — fall through
  }

  if (!email || !looksLikeEmail(email)) {
    throw Object.assign(
      new Error('Could not find a valid owner email for this nursery.'),
      { status: 400 }
    );
  }

  return { uid: ownerId, email, displayName, nurseryName };
}

async function setNurseryOwnerEmail(
  tenantId: string,
  owner: { uid: string; email: string; displayName: string; nurseryName: string },
  nextEmail: string
): Promise<{ uid: string; email: string; displayName: string; nurseryName: string }> {
  const email = nextEmail.trim().toLowerCase();
  if (!looksLikeEmail(email) || email.length > 200) {
    throw Object.assign(new Error('Please enter a valid owner email.'), { status: 400 });
  }
  if (email === owner.email) return owner;

  let taken: admin.auth.UserRecord | null = null;
  try {
    taken = await admin.auth().getUserByEmail(email);
  } catch (err: any) {
    if (err?.code !== 'auth/user-not-found') throw err;
  }
  if (taken && taken.uid !== owner.uid) {
    throw Object.assign(new Error('That email already has a NurseryOS login.'), { status: 409 });
  }

  try {
    await admin.auth().updateUser(owner.uid, { email, emailVerified: true });
  } catch (err: any) {
    if (err?.code === 'auth/email-already-exists') {
      throw Object.assign(new Error('That email already has a NurseryOS login.'), { status: 409 });
    }
    throw err;
  }

  const db = getAdminDb();
  const memberRef = db.doc(`tenants/${tenantId}/members/${owner.uid}`);
  const memberSnap = await memberRef.get();
  if (memberSnap.exists) {
    await memberRef.set({ email }, { merge: true });
  } else {
    await memberRef.set({
      userId: owner.uid,
      email,
      role: 'owner',
      roles: ['owner'],
      joinedAt: new Date().toISOString()
    });
  }
  await db.doc(`users/${owner.uid}`).set({ uid: owner.uid, email }, { merge: true });
  return { ...owner, email };
}

function platformFromAddress(): string {
  const raw = process.env.RESEND_FROM_EMAIL?.trim();
  if (raw) return raw;
  return 'NurseryOS <onboarding@resend.dev>';
}

async function sendViaResend(params: {
  fromName: string;
  replyTo?: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<string> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    throw Object.assign(
      new Error(
        'Email sending is not configured. Add RESEND_API_KEY (and optionally RESEND_FROM_EMAIL) in Railway.'
      ),
      { status: 503 }
    );
  }

  const safeName = params.fromName.replace(/"/g, '').trim() || 'NurseryOS';
  const platform = platformFromAddress();
  const match = platform.match(/<([^>]+)>/);
  const fromAddress = match?.[1] || (looksLikeEmail(platform) ? platform : 'onboarding@resend.dev');
  const fromHeader = `${safeName} <${fromAddress}>`;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: fromHeader,
      to: [params.to],
      reply_to: params.replyTo || undefined,
      subject: params.subject,
      text: params.text,
      html: params.html
    })
  });

  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    message?: string;
    error?: { message?: string };
  };

  if (!res.ok) {
    const detail = data?.error?.message || data?.message || `Resend error (${res.status})`;
    throw Object.assign(new Error(detail), { status: 502 });
  }

  return data.id || 'sent';
}

async function readBearerUid(req: Request): Promise<string> {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw Object.assign(new Error('Missing Authorization bearer token.'), { status: 401 });
  }
  const decoded = await verifyFirebaseIdToken(match[1]);
  return decoded.uid;
}

async function assertPlatformAdmin(uid: string): Promise<void> {
  const snap = await getAdminDb().doc(`users/${uid}`).get();
  if (!snap.exists || snap.data()?.isPlatformAdmin !== true) {
    throw Object.assign(new Error('Platform admin access required.'), { status: 403 });
  }
}

function withPlatformAdmin(req: Request, res: Response, fn: (uid: string) => Promise<void>) {
  void (async () => {
    try {
      if (!isFirebaseAdminConfigured()) {
        throw Object.assign(
          new Error('Firebase Admin is not configured on the server.'),
          { status: 503 }
        );
      }
      const uid = await readBearerUid(req);
      await assertPlatformAdmin(uid);
      await fn(uid);
    } catch (err: any) {
      httpError(res, err);
    }
  })();
}

function normalizeModules(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const id = String(item || '').trim();
    if (ALL_MODULE_IDS.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

async function ensureUniqueTenantId(nurseryName: string): Promise<string> {
  const db = getAdminDb();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = slugifyNurseryName(nurseryName);
    const snap = await db.doc(`tenants/${id}`).get();
    if (!snap.exists) return id;
  }
  return `nursery-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

async function resolveOrCreateOwnerUser(params: {
  email: string;
  displayName: string;
}): Promise<{ uid: string; created: boolean }> {
  const email = params.email.trim().toLowerCase();
  try {
    const existing = await admin.auth().getUserByEmail(email);
    if (params.displayName.trim() && !existing.displayName) {
      await admin.auth().updateUser(existing.uid, {
        displayName: params.displayName.trim()
      });
    }
    return { uid: existing.uid, created: false };
  } catch (err: any) {
    if (err?.code !== 'auth/user-not-found') throw err;
  }

  const password = crypto.randomBytes(24).toString('base64url');
  const created = await admin.auth().createUser({
    email,
    password,
    displayName: params.displayName.trim() || undefined,
    // The random password is never shared; the owner can only get in through the welcome
    // email link, which proves they control this inbox. Two-step login setup needs it verified.
    emailVerified: true
  });
  return { uid: created.uid, created: true };
}

/** Persist a public access request (called from request-access route). */
export async function createAccessRequestDoc(input: {
  displayName: string;
  nurseryName: string;
  email: string;
  phone: string;
  message: string;
  locale: string;
}): Promise<string> {
  const db = getAdminDb();
  const now = new Date().toISOString();
  const ref = db.collection('accessRequests').doc();
  const doc: AccessRequestDoc = {
    displayName: input.displayName,
    nurseryName: input.nurseryName,
    email: input.email.toLowerCase(),
    phone: input.phone,
    message: input.message || '',
    locale: input.locale || '',
    status: 'pending',
    createdAt: now,
    updatedAt: now
  };
  await ref.set(doc);
  return ref.id;
}

export function registerPlatformRoutes(app: Express) {
  app.get('/api/platform/access-requests', (req, res) => {
    withPlatformAdmin(req, res, async () => {
      const statusFilter = String(req.query.status || 'pending').trim().toLowerCase();
      const snap = await getAdminDb()
        .collection('accessRequests')
        .orderBy('createdAt', 'desc')
        .limit(100)
        .get();

      const requests = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as AccessRequestDoc) }))
        .filter((r) => (statusFilter === 'all' ? true : r.status === statusFilter));

      res.json({ requests });
    });
  });

  app.post('/api/platform/access-requests/:id/decline', (req, res) => {
    withPlatformAdmin(req, res, async (uid) => {
      const id = String(req.params.id || '').trim();
      if (!id) {
        res.status(400).json({ error: 'Missing request id.' });
        return;
      }
      const ref = getAdminDb().doc(`accessRequests/${id}`);
      const snap = await ref.get();
      if (!snap.exists) {
        res.status(404).json({ error: 'Access request not found.' });
        return;
      }
      const data = snap.data() as AccessRequestDoc;
      if (data.status !== 'pending') {
        res.status(400).json({ error: `Request is already ${data.status}.` });
        return;
      }
      const now = new Date().toISOString();
      await ref.update({
        status: 'declined',
        declinedAt: now,
        declinedByUserId: uid,
        updatedAt: now
      });
      res.json({ success: true });
    });
  });

  app.post('/api/platform/provision-nursery', (req, res) => {
    withPlatformAdmin(req, res, async (adminUid) => {
      const displayName = String(req.body?.displayName || '').trim();
      const nurseryName = String(req.body?.nurseryName || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const locale = String(req.body?.locale || 'en').trim() || 'en';
      const accessRequestId = String(req.body?.accessRequestId || '').trim();
      const modules = normalizeModules(req.body?.modules);
      const sendWelcome = req.body?.sendWelcomeEmail !== false;

      if (!nurseryName || nurseryName.length > 160) {
        res.status(400).json({ error: 'Please enter a nursery name.' });
        return;
      }
      if (!looksLikeEmail(email) || email.length > 200) {
        res.status(400).json({ error: 'Please enter a valid owner email.' });
        return;
      }
      if (displayName.length > 120) {
        res.status(400).json({ error: 'Owner name is too long.' });
        return;
      }

      getAdminDb(); // ensure admin app initialized for Auth

      let requestRef: DocumentReference | null = null;
      if (accessRequestId) {
        requestRef = getAdminDb().doc(`accessRequests/${accessRequestId}`);
        const requestSnap = await requestRef.get();
        if (!requestSnap.exists) {
          res.status(404).json({ error: 'Access request not found.' });
          return;
        }
        const requestData = requestSnap.data() as AccessRequestDoc;
        if (requestData.status !== 'pending') {
          res.status(400).json({ error: `Request is already ${requestData.status}.` });
          return;
        }
      }

      const { uid: ownerUid, created: userCreated } = await resolveOrCreateOwnerUser({
        email,
        displayName: displayName || nurseryName
      });

      const tenantId = await ensureUniqueTenantId(nurseryName);
      const now = new Date().toISOString();
      const db = getAdminDb();

      const existingProfile = await db.doc(`users/${ownerUid}`).get();
      const prev = existingProfile.exists ? existingProfile.data() || {} : {};

      const batch = db.batch();
      batch.set(db.doc(`tenants/${tenantId}`), {
        name: nurseryName,
        createdAt: now,
        ownerId: ownerUid,
        modules
      });
      batch.set(db.doc(`tenants/${tenantId}/members/${ownerUid}`), {
        userId: ownerUid,
        email,
        role: 'owner',
        roles: ['owner'],
        displayName: displayName || undefined,
        joinedAt: now
      });
      batch.set(
        db.doc(`users/${ownerUid}`),
        {
          uid: ownerUid,
          email,
          displayName: displayName || prev.displayName || undefined,
          activeTenantId: tenantId,
          createdAt: prev.createdAt || now,
          locale: locale === 'es' ? 'es' : prev.locale || 'en',
          ...(prev.isPlatformAdmin === true ? { isPlatformAdmin: true } : {})
        },
        { merge: true }
      );

      for (const cw of DEFAULT_CONTAINER_WEIGHTS) {
        batch.set(db.doc(`tenants/${tenantId}/containerWeights/${cw.id}`), cw);
      }

      if (requestRef) {
        batch.update(requestRef, {
          status: 'approved',
          approvedTenantId: tenantId,
          approvedAt: now,
          approvedByUserId: adminUid,
          updatedAt: now
        });
      }

      await batch.commit();

      let resetLink: string | null = null;
      let welcomeEmailId: string | null = null;
      let welcomeWarning: string | null = null;
      if (sendWelcome) {
        try {
          const welcome = await sendOwnerWelcomeEmail({
            email,
            displayName,
            nurseryName,
            continueUrl: appBaseUrl(req),
            tenantId
          });
          resetLink = welcome.resetLink;
          welcomeEmailId = welcome.messageId;
        } catch (welcomeErr: any) {
          console.error('[platform] nursery created but welcome email failed', welcomeErr);
          welcomeWarning =
            welcomeErr?.message ||
            'Nursery was created, but the welcome / password email failed.';
        }
      }

      res.json({
        success: true,
        tenantId,
        ownerUid,
        ownerEmail: email,
        userCreated,
        modules,
        welcomeEmailId,
        resetLinkSent: Boolean(resetLink && welcomeEmailId),
        warning: welcomeWarning
      });
    });
  });

  app.get('/api/platform/nursery-owner', (req, res) => {
    withPlatformAdmin(req, res, async () => {
      const tenantId = String(req.query.tenantId || '').trim();
      if (!tenantId) {
        res.status(400).json({ error: 'Missing nursery id.' });
        return;
      }
      const owner = await resolveNurseryOwner(tenantId);
      res.json({
        tenantId,
        ownerEmail: owner.email,
        displayName: owner.displayName || null
      });
    });
  });

  app.post('/api/platform/resend-owner-password', (req, res) => {
    withPlatformAdmin(req, res, async () => {
      const tenantId = String(req.body?.tenantId || '').trim();
      if (!tenantId) {
        res.status(400).json({ error: 'Missing nursery id.' });
        return;
      }

      getAdminDb();
      const current = await resolveNurseryOwner(tenantId);
      const requested = String(req.body?.email || '').trim();
      const owner = requested
        ? await setNurseryOwnerEmail(tenantId, current, requested)
        : current;
      const welcome = await sendOwnerWelcomeEmail({
        email: owner.email,
        displayName: owner.displayName,
        nurseryName: owner.nurseryName,
        continueUrl: appBaseUrl(req),
        tenantId
      });

      res.json({
        success: true,
        tenantId,
        ownerEmail: owner.email,
        emailUpdated: owner.email !== current.email,
        messageId: welcome.messageId
      });
    });
  });

  app.post('/api/platform/mfa', (req, res) => {
    withPlatformAdmin(req, res, async () => {
      const tenantId = String(req.body?.tenantId || '').trim();
      const required = req.body?.required !== false;
      if (!tenantId || tenantId.length > 120) {
        res.status(400).json({ error: 'Missing nursery id.' });
        return;
      }
      const db = getAdminDb();
      const tenantRef = db.doc(`tenants/${tenantId}`);
      const tenantSnap = await tenantRef.get();
      if (!tenantSnap.exists) {
        res.status(404).json({ error: 'Nursery not found.' });
        return;
      }
      await tenantRef.set({ mfaRequired: required }, { merge: true });
      let cleared = 0;
      if (!required) {
        const members = await db.collection(`tenants/${tenantId}/members`).get();
        for (const member of members.docs) {
          try {
            const user = await admin.auth().getUser(member.id);
            if ((user.multiFactor?.enrolledFactors?.length || 0) === 0) continue;
            await admin.auth().updateUser(member.id, {
              multiFactor: { enrolledFactors: null }
            });
            cleared += 1;
          } catch (err) {
            const code = (err as { code?: string }).code || '';
            if (code === 'auth/user-not-found') continue;
            throw err;
          }
        }
      }
      res.json({ ok: true, required, cleared });
    });
  });

  app.post('/api/platform/delete-nursery', (req, res) => {
    withPlatformAdmin(req, res, async () => {
      const tenantId = String(req.body?.tenantId || '').trim();
      const confirmName = String(req.body?.confirmName || '').trim();
      if (!tenantId) {
        res.status(400).json({ error: 'Missing nursery id.' });
        return;
      }

      const db = getAdminDb();
      const tenantRef = db.doc(`tenants/${tenantId}`);
      const tenantSnap = await tenantRef.get();
      if (!tenantSnap.exists) {
        res.status(404).json({ error: 'Nursery not found.' });
        return;
      }

      const tenantName = String(tenantSnap.data()?.name || '').trim();
      if (confirmName && confirmName !== tenantName) {
        res.status(400).json({
          error: `Name does not match. Type "${tenantName}" exactly to delete.`
        });
        return;
      }

      // Clear activeTenantId for any users pointing at this nursery
      const usersSnap = await db.collection('users').where('activeTenantId', '==', tenantId).get();
      if (!usersSnap.empty) {
        let batch = db.batch();
        let ops = 0;
        for (const userDoc of usersSnap.docs) {
          batch.update(userDoc.ref, { activeTenantId: null });
          ops += 1;
          if (ops >= 400) {
            await batch.commit();
            batch = db.batch();
            ops = 0;
          }
        }
        if (ops > 0) await batch.commit();
      }

      // Remove invite code index docs for this nursery
      const inviteCodesSnap = await db
        .collection('inviteCodes')
        .where('tenantId', '==', tenantId)
        .get();
      if (!inviteCodesSnap.empty) {
        let batch = db.batch();
        let ops = 0;
        for (const codeDoc of inviteCodesSnap.docs) {
          batch.delete(codeDoc.ref);
          ops += 1;
          if (ops >= 400) {
            await batch.commit();
            batch = db.batch();
            ops = 0;
          }
        }
        if (ops > 0) await batch.commit();
      }

      // Recursive delete of tenant doc + all subcollections
      await db.recursiveDelete(tenantRef);

      res.json({ success: true, tenantId, name: tenantName });
    });
  });
}
