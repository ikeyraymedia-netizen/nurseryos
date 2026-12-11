import crypto from 'crypto';
import express from 'express';
import {
  FREIGHT_QUOTE_LINK,
  freightAcceptanceEmail,
  freightCoveredEmail,
  freightCoveredRecipients,
  freightRejectionEmail,
  freightRejectionReason,
  freightQuoteNotes,
  freightRequestEmail,
  freightCarrierDrafts,
  freightCommodity,
  needsTreeTarp,
  FreightQuoteReply,
  FreightQuoteStop,
  cleanPickupAddresses,
  dropDeliveryAddress,
  formatQuoteDay,
  formatQuoteTime,
  freightStop,
  isQuoteDate,
  isQuoteTime,
  freightRepNotice,
  quoteEmail,
  quotePhone,
  collapseSameCarrierQuotes,
  sameCarrierOffer,
  quoteRequestRecipient,
  recordCarrierQuote,
  quoteWeightLabel,
  salesRepsForTruck,
  totalStopWeight
} from '../src/lib/freightQuote';
import { deliveryOrderIds } from '../src/lib/loadSequence';
import { sendTenantInvoiceEmail } from './email';
import { sendPushToUserIds } from './pushNotifications';
import {
  getAdminDb,
  getMemberRoles,
  hasAnyRole,
  isFirebaseAdminConfigured,
  verifyFirebaseIdToken
} from './firebaseAdmin';

const QUOTE_ROLES = ['owner', 'admin'] as const;

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function originFrom(req: express.Request): string {
  const host = req.get('host');
  if (!host) return 'http://localhost:3000';
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  return `${proto}://${host}`;
}

async function requireQuoteUser(
  req: express.Request,
  tenantId: string
): Promise<{ uid: string; email: string }> {
  if (!isFirebaseAdminConfigured()) {
    throw Object.assign(new Error('Firebase Admin is not configured on the server.'), { status: 503 });
  }
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) throw Object.assign(new Error('Sign in required.'), { status: 401 });
  const decoded = await verifyFirebaseIdToken(match[1]);
  const roles = await getMemberRoles(tenantId, decoded.uid);
  if (!hasAnyRole(roles, [...QUOTE_ROLES])) {
    throw Object.assign(new Error('Only an owner or admin can manage truck booking.'), {
      status: 403
    });
  }
  let email = quoteEmail(decoded.email);
  if (!email) {
    const user = await getAdminDb().doc(`users/${decoded.uid}`).get();
    email = quoteEmail(user.data()?.email);
  }
  if (!email) {
    const member = await getAdminDb().doc(`tenants/${tenantId}/members/${decoded.uid}`).get();
    email = quoteEmail(member.data()?.email);
  }
  return { uid: decoded.uid, email };
}

async function requireTenantMember(req: express.Request, tenantId: string): Promise<void> {
  if (!isFirebaseAdminConfigured()) {
    throw Object.assign(new Error('Firebase Admin is not configured on the server.'), { status: 503 });
  }
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) throw Object.assign(new Error('Sign in required.'), { status: 401 });
  const decoded = await verifyFirebaseIdToken(match[1]);
  const roles = await getMemberRoles(tenantId, decoded.uid);
  if (!roles.length) {
    throw Object.assign(new Error('You do not have access to this nursery.'), { status: 403 });
  }
}

function carriersRef(tenantId: string) {
  return getAdminDb().doc(`tenants/${tenantId}/integrations/freightCarriers`);
}

async function loadFreightCarriers(tenantId: string) {
  const snap = await carriersRef(tenantId).get();
  const parsed = freightCarrierDrafts(snap.data()?.carriers);
  return 'error' in parsed ? [] : parsed.carriers;
}

function sendAuthError(res: express.Response, err: unknown): boolean {
  const status = typeof (err as { status?: number })?.status === 'number' ? (err as { status: number }).status : 0;
  if (status === 401 || status === 403 || status === 503) {
    res.status(status).json({ error: (err as { message?: string }).message || 'Unauthorized.' });
    return true;
  }
  return false;
}

function asReplies(value: unknown): FreightQuoteReply[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((row) => {
      const quote = row as Partial<FreightQuoteReply>;
      const amount = Number(quote.amount);
      if (!quote.id || !quote.carrierName || !Number.isFinite(amount)) return null;
      return {
        id: String(quote.id),
        carrierName: String(quote.carrierName).slice(0, 80),
        amount: Math.round(amount * 100) / 100,
        pickupWindow: String(quote.pickupWindow || '').slice(0, 80),
        pickupDate: String(quote.pickupDate || '').slice(0, 10),
        pickupTime: String(quote.pickupTime || '').slice(0, 5),
        deliveryDate: String(quote.deliveryDate || '').slice(0, 10),
        deliveryTime: String(quote.deliveryTime || '').slice(0, 5),
        note: String(quote.note || '').slice(0, 240),
        email: quoteEmail(quote.email),
        phone: quotePhone(quote.phone),
        submittedAt: String(quote.submittedAt || ''),
        bookedAt: String(quote.bookedAt || ''),
        etaDate: String(quote.etaDate || '').slice(0, 10),
        etaTime: String(quote.etaTime || '').slice(0, 5),
        rejectedAt: String(quote.rejectedAt || ''),
        rejectedReason: freightRejectionReason(quote.rejectedReason)
      };
    })
    .filter((row): row is FreightQuoteReply => Boolean(row));
}

async function loadSnapshot(tenantId: string, truckId: string) {
  const db = getAdminDb();
  const tenantSnap = await db.doc(`tenants/${tenantId}`).get();
  const truckSnap = await db.doc(`tenants/${tenantId}/trucks/${truckId}`).get();
  if (!tenantSnap.exists || !truckSnap.exists) {
    throw Object.assign(new Error('That truck was not found.'), { status: 404 });
  }
  const tenant = tenantSnap.data() || {};
  const truck = truckSnap.data() || {};
  const loadingDate = String(truck.loadingDate || '');
  // Same drop order as the truck: last loaded is drop 1.
  const orderIds = deliveryOrderIds(Array.isArray(truck.orderIds) ? truck.orderIds.map(String) : []);
  if (!loadingDate || orderIds.length === 0) {
    throw Object.assign(
      new Error('Add the delivery stops and a loading date before requesting quotes.'),
      { status: 400 }
    );
  }

  const stops: FreightQuoteStop[] = [];
  for (const orderId of orderIds) {
    const orderSnap = await db.doc(`tenants/${tenantId}/orders/${orderId}`).get();
    if (!orderSnap.exists) continue;
    const order = orderSnap.data() || {};
    let shipping = '';
    const customerId = String(order.customerId || '');
    if (customerId) {
      const customerSnap = await db.doc(`tenants/${tenantId}/customers/${customerId}`).get();
      const customer = customerSnap.data() || {};
      shipping = String(customer.shippingAddress || customer.receiverAddress || '');
    }
    const bolDraft = truck.bolDraft && typeof truck.bolDraft === 'object' ? truck.bolDraft : {};
    const bolAddresses =
      bolDraft.receiverAddresses && typeof bolDraft.receiverAddresses === 'object'
        ? (bolDraft.receiverAddresses as Record<string, unknown>)
        : {};
    const fromBol = String(bolAddresses[orderId] || '');
    stops.push(
      freightStop({
        customerName: String(order.customerName || 'Delivery'),
        shippingAddress: dropDeliveryAddress(fromBol, shipping),
        weightLbs: 0
      })
    );
  }
  if (stops.length === 0) {
    throw Object.assign(new Error('Add the delivery stops before requesting quotes.'), { status: 400 });
  }

  return {
    truckName: String(truck.name || 'Truck'),
    truckType: String(truck.truckType || ''),
    loadingDate,
    nurseryName: String(tenant.name || 'Nursery'),
    stops,
    totalWeightLbs: totalStopWeight(stops)
  };
}

function quoteCollection(tenantId: string) {
  return getAdminDb().collection(`tenants/${tenantId}/freightQuotes`);
}

async function findRequest(tenantId: string, truckId: string) {
  const snap = await quoteCollection(tenantId).where('truckId', '==', truckId).get();
  const docs = snap.docs.sort((a, b) =>
    String(b.data().createdAt || '').localeCompare(String(a.data().createdAt || ''))
  );
  return docs[0] || null;
}

function publicPayload(docId: string, data: Record<string, unknown>, url: string) {
  const pickups = cleanPickupAddresses(data.pickups);
  const fallback = String(data.pickup || '').trim();
  const shown = pickups.length ? pickups : fallback ? [fallback] : [];
  return {
    token: docId,
    url,
    truckId: String(data.truckId || ''),
    truckName: String(data.truckName || ''),
    truckType: String(data.truckType || ''),
    loadingDate: String(data.loadingDate || ''),
    commodity: freightCommodity(data.commodity),
    treeTarp: needsTreeTarp(data.commodity, data.treeTarp),
    notes: freightQuoteNotes(data.notes),
    nurseryName: String(data.nurseryName || ''),
    pickup: shown[0] || '',
    pickups: shown,
    requestedPickupTime: optionalQuoteTime(data.requestedPickupTime),
    requestedDeliveryTime: optionalQuoteTime(data.requestedDeliveryTime),
    stops: Array.isArray(data.stops) ? data.stops : [],
    totalWeightLbs: Number(data.totalWeightLbs) || 0,
    quotes: collapseSameCarrierQuotes(asReplies(data.quotes), String(data.chosenQuoteId || '')),
    chosenQuoteId: data.chosenQuoteId ? String(data.chosenQuoteId) : null,
    emailedTo: Array.isArray(data.acceptanceEmailedTo)
      ? data.acceptanceEmailedTo.map((email) => String(email || '').trim()).filter(Boolean)
      : [],
    coveredEmailedTo: Array.isArray(data.coveredEmailedTo)
      ? data.coveredEmailedTo.map((email) => String(email || '').trim()).filter(Boolean)
      : [],
    requestEmailedTo: Array.isArray(data.quoteRequestedEmailedTo)
      ? data.quoteRequestedEmailedTo.map((email) => String(email || '').trim()).filter(Boolean)
      : []
  };
}

function plainEmailHtml(text: string): string {
  return `<div style="font-family:Arial,sans-serif;max-width:560px;color:#142126;">${text
    .split('\n\n')
    .map((part) => `<p style="margin:0 0 12px;line-height:1.45;">${escapeHtml(part)}</p>`)
    .join('')}</div>`;
}

function quoteEmailHtml(text: string, url: string, buttonLabel = 'Enter your rate here'): string {
  const linked = escapeHtml(url);
  const label = escapeHtml(buttonLabel);
  const button = `<p style="margin:18px 0;"><a href="${linked}" style="display:inline-block;background:#0e7490;color:#ffffff;text-decoration:none;font-weight:800;font-size:18px;padding:16px 22px;border-radius:12px;">${label}</a></p>`;
  const note = `<p style="margin:0 0 16px;font-size:15px;font-weight:700;color:#9a3412;">Do not reply to this email. A reply does not send your quote. Use the button.</p>`;
  const body = text
    .split('\n\n')
    .map((part) => {
      const html = escapeHtml(part).replaceAll('\n', '<br />').replaceAll(linked, `<a href="${linked}">${linked}</a>`);
      return `<p style="margin:0 0 12px;line-height:1.45;">${html}</p>`;
    })
    .join('');
  return `<div style="font-family:Arial,sans-serif;max-width:560px;color:#142126;">${note}${button}${body}${button}</div>`;
}

function optionalQuoteTime(value: unknown): string {
  const time = String(value || '').trim();
  return isQuoteTime(time) ? time : '';
}

function cleanClientStops(value: unknown, fallback: FreightQuoteStop[]): FreightQuoteStop[] {
  if (!Array.isArray(value) || value.length === 0) return fallback;
  const stops = value.slice(0, 20).map((row) => {
    const record = row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
    const stop = freightStop({
      customerName: String(record.customer || ''),
      shippingAddress: String(record.address || ''),
      weightLbs: 0
    });
    const time = optionalQuoteTime(record.time);
    const deliveryDate = String(record.deliveryDate || '').trim();
    const deliveryTime = optionalQuoteTime(record.deliveryTime);
    const cutoffTime = optionalQuoteTime(record.cutoffTime);
    return {
      ...stop,
      ...(time ? { time } : {}),
      ...(isQuoteDate(deliveryDate) ? { deliveryDate } : {}),
      ...(deliveryTime ? { deliveryTime } : {}),
      ...(cutoffTime ? { cutoffTime } : {})
    };
  });
  return stops.some((stop) => stop.address || stop.customer !== 'Delivery') ? stops : fallback;
}

function requestMailFrom(input: {
  nurseryName: string;
  truckName: string;
  truckType: string;
  loadingDate: string;
  commodity: string;
  treeTarp: boolean;
  pickups: string[];
  stops: FreightQuoteStop[];
  pickupTime: string;
  notes?: string;
  url: string;
}): { subject: string; text: string } {
  return freightRequestEmail({
    nurseryName: input.nurseryName,
    truckName: input.truckName,
    truckType: input.truckType,
    loadingDate: input.loadingDate,
    commodity: input.commodity,
    treeTarp: input.treeTarp,
    pickups: input.pickups,
    stops: input.stops,
    weightLabel: quoteWeightLabel(input.truckType),
    pickupTime: input.pickupTime,
    notes: input.notes,
    url: input.url
  });
}

function emailToSend(input: {
  subject: unknown;
  text: unknown;
  fallback: { subject: string; text: string };
  url: string;
}): { subject: string; text: string } {
  const subject = String(input.subject || '').trim().slice(0, 180) || input.fallback.subject;
  let text = String(input.text || '').replace(/\u0000/g, '').trim().slice(0, 12000);
  if (!text) return { subject, text: input.fallback.text };
  text = text.split(FREIGHT_QUOTE_LINK).join(input.url);
  if (!text.includes(input.url)) {
    text = `${text}\n\nOpen this link and enter your rate:\n\n${input.url}`;
  }
  return { subject, text };
}

const recentSubmits = new Map<string, number[]>();

function allowSubmit(token: string): boolean {
  const now = Date.now();
  const recent = (recentSubmits.get(token) || []).filter((at) => now - at < 60 * 60 * 1000);
  if (recent.length >= 20) return false;
  recent.push(now);
  recentSubmits.set(token, recent);
  return true;
}

function quotePage(input: {
  token: string;
  nurseryName: string;
  truckName: string;
  truckType: string;
  loadingDate: string;
  commodity: string;
  treeTarp: boolean;
  notes?: string;
  pickups: string[];
  pickupTime?: string;
  deliveryTime?: string;
  stops: FreightQuoteStop[];
  totalWeightLbs: number;
  chosen: FreightQuoteReply | null;
  error?: string;
  sent?: boolean;
  booked?: boolean;
}): string {
  if (input.sent) {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Quote submitted</title>
  <style>
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji"; background: #f4f7f8; color: #142126; }
    main { max-width: 34rem; margin: 0 auto; padding: 4.5rem 1rem 3rem; text-align: center; }
    .kicker { letter-spacing: 0.08em; text-transform: uppercase; font-size: 0.72rem; color: #0e7490; font-weight: 700; }
    h1 { font-size: 1.7rem; margin: 0.45rem 0 0.6rem; }
    p { color: #3d5156; font-size: 1.05rem; line-height: 1.45; }
  </style>
</head>
<body>
  <main>
    <p class="kicker">${escapeHtml(input.nurseryName)}</p>
    <h1>Quote submitted</h1>
    <p>Thank you. ${escapeHtml(input.nurseryName)} has your rate.</p>
  </main>
</body>
</html>`;
  }
  const dateLabel = input.loadingDate
    ? new Date(`${input.loadingDate}T00:00:00`).toLocaleDateString('en-US', {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        year: 'numeric'
      })
    : '';
  const addressHtml = (address: string) => escapeHtml(address).replace(/\n/g, '<br />');
  const pickupClock = input.pickupTime && isQuoteTime(input.pickupTime) ? formatQuoteTime(input.pickupTime) : '';
  const deliveryClock =
    input.deliveryTime && isQuoteTime(input.deliveryTime) ? formatQuoteTime(input.deliveryTime) : '';
  const pickups = input.pickups
    .map(
      (address, index) =>
        `<li><strong>Pickup ${index + 1}.</strong><span>${addressHtml(address)}</span></li>`
    )
    .join('');
  const stops = input.stops
    .map((stop, index) => {
      const address = String(stop.address || '').trim();
      const deliveryDay = stop.deliveryDate && isQuoteDate(stop.deliveryDate) ? formatQuoteDay(stop.deliveryDate) : '';
      const deliveryClock =
        stop.deliveryTime && isQuoteTime(stop.deliveryTime) ? formatQuoteTime(stop.deliveryTime) : '';
      const cutoff = stop.cutoffTime && isQuoteTime(stop.cutoffTime) ? formatQuoteTime(stop.cutoffTime) : '';
      const deliveryLine = deliveryDay
        ? `Delivery: ${deliveryDay}${deliveryClock ? ` at ${deliveryClock}` : ''}`
        : deliveryClock
          ? `Delivery time: ${deliveryClock}`
          : '';
      return `<li><strong>Drop ${index + 1}.</strong> ${escapeHtml(stop.customer)}
        <span>${address ? addressHtml(address) : 'No delivery address on the bill of lading'}</span>
        ${deliveryLine ? `<span>${escapeHtml(deliveryLine)}</span>` : ''}
        ${cutoff ? `<span>Receiver cutoff: ${escapeHtml(cutoff)}</span>` : ''}</li>`;
    })
    .join('');
  const weightLabel = quoteWeightLabel(input.truckType);
  const banner = input.booked
    ? '<p class="ok">Booked. The nursery can see the ETA on this truck.</p>'
    : input.sent
      ? '<p class="ok">Quote received. The nursery can see it on this truck.</p>'
      : input.error
        ? `<p class="err">${escapeHtml(input.error)}</p>`
        : '';
  const chosen = input.chosen;
  const truckBooked = Boolean(chosen?.bookedAt);
  const booking = !chosen
    ? ''
    : chosen.bookedAt
      ? `<section class="card" id="book"><p class="kicker">Truck booked</p><p>We need this truck, and ${escapeHtml(chosen.carrierName)} marked it booked. Pickup ETA ${escapeHtml(formatQuoteDay(chosen.pickupDate))} at ${escapeHtml(formatQuoteTime(chosen.pickupTime))}.</p></section>`
      : `<section class="card" id="book"><p class="kicker">We need this truck</p><p>We accepted the rate from ${escapeHtml(chosen.carrierName)}. Confirm the truck is booked, enter the pickup time, and enter the ETA.</p>
      <form method="post" action="/quote/${encodeURIComponent(input.token)}/book">
        <label>Pickup date</label>
        <p class="locked">${escapeHtml(dateLabel || 'Load date not set')}</p>
        <label for="bookPickupTime">Pickup time</label>
        <input id="bookPickupTime" name="pickupTime" type="time" required value="${escapeHtml(chosen.pickupTime || '')}" />
        <div class="when">
          <div><label for="etaDate">ETA date</label><input id="etaDate" name="etaDate" type="date" required /></div>
          <div><label for="etaTime">ETA time</label><input id="etaTime" name="etaTime" type="time" required /></div>
        </div>
        <button type="submit">Truck is booked</button>
      </form></section>`;
  const quoteForm = truckBooked
    ? ''
    : `<form class="card" id="rate" method="post" action="/quote/${encodeURIComponent(input.token)}" onsubmit="var b=this.querySelector('button'); if(!b||b.dataset.sent) return false; b.dataset.sent='1'; b.disabled=true; b.textContent='Sending…';">
      <p class="kicker">Send your quote here</p>
      <p class="warn">Fill this out and press Send quote. Do not email the rate back.</p>
      <label for="carrierName">Carrier</label>
      <input id="carrierName" name="carrierName" required maxlength="80" placeholder="Cajun Freight" />
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required maxlength="120" placeholder="dispatch@carrier.com" />
      <label for="phone">Cell number</label>
      <input id="phone" name="phone" type="tel" required inputmode="tel" maxlength="20" placeholder="(318) 555-0100" />
      <label for="amount">Rate</label>
      <input id="amount" name="amount" required inputmode="decimal" placeholder="1850" />
      <div class="when">
        <div>
          <label>Pickup date</label>
          <p class="locked">${escapeHtml(dateLabel || 'Load date not set')}</p>
        </div>
        <div>
          <label for="pickupTime">Pickup time</label>
          <input id="pickupTime" name="pickupTime" type="time" required />
        </div>
      </div>
      <div class="when">
        <div>
          <label for="deliveryDate">Delivery date</label>
          <input id="deliveryDate" name="deliveryDate" type="date" required />
        </div>
        <div>
          <label for="deliveryTime">Delivery time</label>
          <input id="deliveryTime" name="deliveryTime" type="time" required />
        </div>
      </div>
      <label for="note">Note</label>
      <textarea id="note" name="note" maxlength="240" rows="3"></textarea>
      <button type="submit">Send quote</button>
    </form>`;
  const rateJump = truckBooked
    ? ''
    : `<a class="go" href="#rate">Enter your rate here</a><p class="warn">Do not reply to the email. A reply does not send a quote. Press the button, fill out the form, and press Send quote.</p>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Freight quote</title>
  <style>
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji"; background: #f4f7f8; color: #142126; }
    main { max-width: 34rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
    h1 { font-size: 1.45rem; margin: 0.2rem 0; font-weight: 700; }
    .kicker { letter-spacing: 0.08em; text-transform: uppercase; font-size: 0.72rem; color: #0e7490; font-weight: 700; }
    .card { background: white; border: 1px solid #d7e3e6; border-radius: 16px; padding: 1rem 1.1rem; margin-top: 1rem; }
    li { margin: 0.7rem 0; }
    li span { display: block; color: #52666c; font-size: 0.92rem; margin-top: 0.15rem; }
    label { display: block; font-size: 0.82rem; font-weight: 700; margin: 0.8rem 0 0.3rem; }
    input, textarea, select { width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box; border: 1px solid #c5d4d8; border-radius: 10px; padding: 0.7rem 0.75rem; font: inherit; display: block; }
    .when { display: grid; gap: 0.75rem; }
    input[type="date"], input[type="time"] { min-width: 0; max-width: 100%; }
    button { margin-top: 1rem; background: #0e7490; color: white; border: 0; border-radius: 12px; padding: 1rem 1rem; font: inherit; font-size: 1.15rem; font-weight: 800; width: 100%; }
    a.go { display: block; text-align: center; background: #0e7490; color: white; text-decoration: none; font-weight: 800; font-size: 1.2rem; padding: 1rem 1.1rem; border-radius: 14px; margin: 1rem 0 0.6rem; }
    .warn { background: #fff7ed; color: #9a3412; border: 1px solid #fdba74; border-radius: 12px; padding: 0.8rem 0.9rem; font-weight: 700; }
    .ok { background: #ecfdf3; color: #166534; padding: 0.7rem 0.8rem; border-radius: 10px; }
    .err { background: #fef2f2; color: #991b1b; padding: 0.7rem 0.8rem; border-radius: 10px; }
    .meta { color: #3d5156; }
    .type { font-size: 1.05rem; margin: 0.35rem 0 0; }
    .weight { margin: 0.4rem 0 0; font-weight: 700; }
    .locked { margin: 0.3rem 0 0; padding: 0.7rem 0.75rem; border: 1px solid #c5d4d8; border-radius: 10px; background: #eef3f4; }
  </style>
</head>
<body>
  <main>
    <p class="kicker">${escapeHtml(input.nurseryName)}</p>
    <h1>Freight quote</h1>
    ${rateJump}
    ${truckBooked ? '' : `<p class="meta">We need a truck for this load. Pickup is ${escapeHtml(dateLabel || 'the load date')}. Choose the pickup time, and the delivery day and time.</p>`}
    <p class="meta">${escapeHtml(input.truckName)}${dateLabel ? `<br />Loading ${escapeHtml(dateLabel)}` : ''}</p>
    <p class="type"><span class="kicker">Truck type</span><br />${escapeHtml(input.truckType || 'Not set')}</p>
    <p class="type"><span class="kicker">Commodity</span><br />${escapeHtml(input.commodity)}</p>
    ${input.treeTarp ? '<p class="type"><span class="kicker">Tree tarp</span><br />Driver needs a tree tarp</p>' : ''}
    ${banner}
    <section class="card">
      <p class="kicker">Pickups</p>
      ${pickupClock ? `<p class="meta">Pickup time: ${escapeHtml(pickupClock)}</p>` : ''}
      <ol>${pickups || '<li>Pickup address not on file</li>'}</ol>
    </section>
    <section class="card">
      <p class="kicker">Drops</p>
      <p class="meta">${input.stops.length} ${input.stops.length === 1 ? 'drop' : 'drops'}</p>
      <ol>${stops}</ol>
      ${deliveryClock ? `<p class="meta">Delivery time: ${escapeHtml(deliveryClock)}</p>` : ''}
      ${weightLabel ? `<p class="weight">${escapeHtml(weightLabel)}</p>` : ''}
    </section>
    ${input.notes ? `<section class="card"><p class="kicker">Notes</p><p class="meta">${escapeHtml(input.notes).replaceAll('\n', '<br />')}</p></section>` : ''}
    ${booking}
    ${quoteForm}
  </main>
</body>
</html>`;
}

export function registerFreightQuoteRoutes(app: express.Express): void {
  app.post('/api/freight/quotes/preview', async (req, res) => {
    try {
      const tenantId = String(req.body?.tenantId || '');
      const truckId = String(req.body?.truckId || '');
      if (!tenantId || !truckId) {
        res.status(400).json({ error: 'Missing truck.' });
        return;
      }
      await requireQuoteUser(req, tenantId);
      const pickups = cleanPickupAddresses(req.body?.pickups);
      if (pickups.length === 0) {
        res.status(400).json({ error: 'Choose at least one pickup address.' });
        return;
      }
      const carriers = await loadFreightCarriers(tenantId);
      if (carriers.length === 0) {
        res.status(400).json({
          error: 'Add carrier and broker emails in Settings → Nursery before getting quotes.'
        });
        return;
      }
      const snapshot = await loadSnapshot(tenantId, truckId);
      const commodity = freightCommodity(req.body?.commodity);
      const treeTarp = needsTreeTarp(req.body?.commodity, req.body?.treeTarp);
      const mail = requestMailFrom({
        nurseryName: snapshot.nurseryName,
        truckName: snapshot.truckName,
        truckType: snapshot.truckType,
        loadingDate: snapshot.loadingDate,
        commodity,
        treeTarp,
        pickups,
        stops: snapshot.stops,
        pickupTime: '',
        url: FREIGHT_QUOTE_LINK
      });
      res.json({
        to: carriers.map((carrier) => carrier.email),
        nurseryName: snapshot.nurseryName,
        truckName: snapshot.truckName,
        truckType: snapshot.truckType,
        loadingDate: snapshot.loadingDate,
        commodity,
        treeTarp,
        weightLabel: quoteWeightLabel(snapshot.truckType),
        pickups,
        stops: snapshot.stops,
        subject: mail.subject,
        text: mail.text
      });
    } catch (err) {
      if (sendAuthError(res, err)) return;
      const status = (err as { status?: number }).status || 500;
      res.status(status).json({ error: (err as Error).message || 'Could not preview the quote email.' });
    }
  });

  app.post('/api/freight/quotes', async (req, res) => {
    try {
      const tenantId = String(req.body?.tenantId || '');
      const truckId = String(req.body?.truckId || '');
      if (!tenantId || !truckId) {
        res.status(400).json({ error: 'Missing truck.' });
        return;
      }
      const sender = await requireQuoteUser(req, tenantId);
      const pickups = cleanPickupAddresses(req.body?.pickups);
      if (pickups.length === 0) {
        res.status(400).json({ error: 'Choose at least one pickup address.' });
        return;
      }
      const carriers = await loadFreightCarriers(tenantId);
      if (carriers.length === 0) {
        res.status(400).json({
          error: 'Add carrier and broker emails in Settings → Nursery before getting quotes.'
        });
        return;
      }
      const snapshot = await loadSnapshot(tenantId, truckId);
      const commodity = freightCommodity(req.body?.commodity);
      const treeTarp = needsTreeTarp(req.body?.commodity, req.body?.treeTarp);
      const pickupTime = optionalQuoteTime(req.body?.pickupTime);
      const deliveryTime = optionalQuoteTime(req.body?.deliveryTime);
      if (String(req.body?.pickupTime || '').trim() && !pickupTime) {
        res.status(400).json({ error: 'Enter a pickup time like 8:30 AM, or leave it blank.' });
        return;
      }
      if (String(req.body?.deliveryTime || '').trim() && !deliveryTime) {
        res.status(400).json({ error: 'Enter a delivery time like 2:00 PM, or leave it blank.' });
        return;
      }
      const stops = cleanClientStops(req.body?.stops, snapshot.stops);
      const existing = await findRequest(tenantId, truckId);
      const token = existing?.id || crypto.randomBytes(18).toString('base64url');
      const now = new Date().toISOString();
      await quoteCollection(tenantId).doc(token).set(
        {
          ...snapshot,
          truckId,
          pickups,
          pickup: pickups[0],
          stops,
          requestedPickupTime: pickupTime,
          requestedDeliveryTime: deliveryTime,
          commodity,
          treeTarp,
          notes: freightQuoteNotes(req.body?.notes),
          createdAt: existing?.data()?.createdAt || now,
          updatedAt: now,
          quotes: asReplies(existing?.data()?.quotes),
          chosenQuoteId: existing?.data()?.chosenQuoteId || null
        },
        { merge: true }
      );
      await getAdminDb().doc(`freightQuoteTokens/${token}`).set({ tenantId, truckId }, { merge: true });
      const url = `${originFrom(req)}/quote/${token}`;
      const quoteRef = quoteCollection(tenantId).doc(token);
      try {
        const mail = emailToSend({
          subject: req.body?.subject,
          text: req.body?.text,
          url,
          fallback: requestMailFrom({
            nurseryName: snapshot.nurseryName,
            truckName: snapshot.truckName,
            truckType: snapshot.truckType,
            loadingDate: snapshot.loadingDate,
            commodity,
            treeTarp,
            pickups,
            stops,
            pickupTime,
            notes: freightQuoteNotes(req.body?.notes),
            url
          })
        });
        await sendTenantInvoiceEmail({
          tenantId,
          to: carriers[0].email,
          bcc: carriers.map((carrier) => carrier.email),
          blindCopy: true,
          subject: mail.subject,
          text: mail.text,
          html: quoteEmailHtml(mail.text, url),
          fromNameOverride: snapshot.nurseryName,
          replyToOverride: sender.email || undefined
        });
        await quoteRef.set(
          {
            quoteRequestedEmailedAt: now,
            quoteRequestedEmailedTo: carriers.map((carrier) => carrier.email),
            quoteRequestedByUid: sender.uid,
            quoteRequestedByEmail: sender.email || null
          },
          { merge: true }
        );
      } catch (err) {
        const saved = await quoteRef.get();
        res.status(502).json({
          ...publicPayload(token, saved.data() || {}, url),
          emailError: (err as Error).message || 'The link was saved, but the email could not be sent.'
        });
        return;
      }
      const saved = await quoteRef.get();
      res.json(publicPayload(token, saved.data() || {}, url));
    } catch (err) {
      if (sendAuthError(res, err)) return;
      const status = (err as { status?: number }).status || 500;
      res.status(status).json({ error: (err as Error).message || 'Could not open a quote link.' });
    }
  });

  app.get('/api/freight/quotes', async (req, res) => {
    try {
      const tenantId = String(req.query.tenantId || '');
      const truckId = String(req.query.truckId || '');
      if (!tenantId || !truckId) {
        res.status(400).json({ error: 'Missing truck.' });
        return;
      }
      await requireQuoteUser(req, tenantId);
      const existing = await findRequest(tenantId, truckId);
      if (!existing) {
        res.json({ request: null });
        return;
      }
      res.json({
        request: publicPayload(existing.id, existing.data() || {}, `${originFrom(req)}/quote/${existing.id}`)
      });
    } catch (err) {
      if (sendAuthError(res, err)) return;
      res.status(500).json({ error: (err as Error).message || 'Could not load quotes.' });
    }
  });

  app.post('/api/freight/quotes/choose', async (req, res) => {
    try {
      const tenantId = String(req.body?.tenantId || '');
      const truckId = String(req.body?.truckId || '');
      const quoteId = String(req.body?.quoteId || '');
      if (!tenantId || !truckId || !quoteId) {
        res.status(400).json({ error: 'Missing quote.' });
        return;
      }
      await requireQuoteUser(req, tenantId);
      const existing = await findRequest(tenantId, truckId);
      const quotes = asReplies(existing?.data()?.quotes);
      if (!existing || !quotes.some((quote) => quote.id === quoteId)) {
        res.status(404).json({ error: 'That quote is not on this truck.' });
        return;
      }
      const chosen = quotes.find((quote) => quote.id === quoteId);
      if (chosen?.rejectedAt) {
        res.status(400).json({ error: 'That quote was rejected.' });
        return;
      }
      if (!chosen?.email) {
        res.status(400).json({
          error: 'This carrier did not leave an email, so the booking email cannot be sent.'
        });
        return;
      }
      const now = new Date().toISOString();
      await existing.ref.set({ chosenQuoteId: quoteId, updatedAt: now }, { merge: true });
      const url = `${originFrom(req)}/quote/${existing.id}#book`;
      const nurseryName = String(existing.data()?.nurseryName || 'Nursery');
      const truckName = String(existing.data()?.truckName || 'Truck');
      const pageUrl = url.replace(/#book$/, '');
      try {
        const mail = freightAcceptanceEmail({
          nurseryName,
          truckName,
          loadingDate: String(existing.data()?.loadingDate || ''),
          carrierName: chosen.carrierName || 'the carrier',
          amount: chosen.amount || 0,
          url
        });
        await sendTenantInvoiceEmail({
          tenantId,
          to: chosen.email,
          subject: mail.subject,
          text: mail.text,
          html: quoteEmailHtml(mail.text, url, 'Open and book the truck'),
          fromNameOverride: nurseryName
        });
      } catch (err) {
        const saved = await existing.ref.get();
        res.status(502).json({
          ...publicPayload(existing.id, saved.data() || {}, pageUrl),
          emailError: (err as Error).message || 'The rate was saved, but the booking email could not be sent.'
        });
        return;
      }
      const coveredSent: string[] = [];
      const coveredFailed: string[] = [];
      for (const carrier of freightCoveredRecipients(quotes, quoteId)) {
        const covered = freightCoveredEmail({
          nurseryName,
          truckName,
          carrierName: carrier.carrierName
        });
        try {
          await sendTenantInvoiceEmail({
            tenantId,
            to: carrier.email,
            subject: covered.subject,
            text: covered.text,
            html: plainEmailHtml(covered.text),
            fromNameOverride: nurseryName
          });
          coveredSent.push(carrier.email);
        } catch {
          coveredFailed.push(carrier.email);
        }
      }
      await existing.ref.set(
        {
          acceptanceEmailedAt: now,
          acceptanceEmailedTo: [chosen.email],
          coveredEmailedAt: coveredSent.length ? now : null,
          coveredEmailedTo: coveredSent
        },
        { merge: true }
      );
      if (coveredFailed.length) {
        const saved = await existing.ref.get();
        res.status(502).json({
          ...publicPayload(existing.id, saved.data() || {}, pageUrl),
          emailError: `The booking email was sent, but the covered note could not be sent to ${coveredFailed.join(', ')}.`
        });
        return;
      }
      const saved = await existing.ref.get();
      res.json(publicPayload(existing.id, saved.data() || {}, url.replace(/#book$/, '')));
    } catch (err) {
      if (sendAuthError(res, err)) return;
      res.status(500).json({ error: (err as Error).message || 'Could not choose that quote.' });
    }
  });

  app.post('/api/freight/quotes/reject', async (req, res) => {
    try {
      const tenantId = String(req.body?.tenantId || '');
      const truckId = String(req.body?.truckId || '');
      const quoteId = String(req.body?.quoteId || '');
      const reason = freightRejectionReason(req.body?.reason);
      if (!tenantId || !truckId || !quoteId) {
        res.status(400).json({ error: 'Missing quote.' });
        return;
      }
      if (!reason) {
        res.status(400).json({ error: 'Enter why this truck is rejected.' });
        return;
      }
      await requireQuoteUser(req, tenantId);
      const existing = await findRequest(tenantId, truckId);
      const quotes = asReplies(existing?.data()?.quotes);
      const quote = quotes.find((row) => row.id === quoteId);
      if (!existing || !quote) {
        res.status(404).json({ error: 'That quote is not on this truck.' });
        return;
      }
      if (quote.bookedAt) {
        res.status(400).json({ error: 'This truck is already booked.' });
        return;
      }
      if (quote.rejectedAt) {
        res.status(400).json({ error: 'That quote was already rejected.' });
        return;
      }
      if (!quote.email) {
        res.status(400).json({ error: 'This carrier did not leave an email, so the rejection cannot be sent.' });
        return;
      }
      const nurseryName = String(existing.data()?.nurseryName || 'Nursery');
      const truckName = String(existing.data()?.truckName || 'Truck');
      const mail = freightRejectionEmail({
        nurseryName,
        truckName,
        carrierName: quote.carrierName,
        reason
      });
      const url = `${originFrom(req)}/quote/${existing.id}`;
      try {
        await sendTenantInvoiceEmail({
          tenantId,
          to: quote.email,
          subject: mail.subject,
          text: mail.text,
          html: `<div style="font-family:Arial,sans-serif;max-width:560px;color:#142126;">${mail.text
            .split('\n\n')
            .map((part) => `<p style="margin:0 0 12px;line-height:1.45;">${escapeHtml(part)}</p>`)
            .join('')}</div>`,
          fromNameOverride: nurseryName
        });
      } catch (err) {
        res.status(502).json({
          ...publicPayload(existing.id, existing.data() || {}, url),
          emailError: (err as Error).message || 'The rejection email could not be sent.'
        });
        return;
      }
      const now = new Date().toISOString();
      const next = quotes.map((row) =>
        row.id === quote.id || (!row.bookedAt && !row.rejectedAt && sameCarrierOffer(row, quote))
          ? { ...row, rejectedAt: now, rejectedReason: reason }
          : row
      );
      const chosenQuoteId = String(existing.data()?.chosenQuoteId || '');
      const chosen = quotes.find((row) => row.id === chosenQuoteId);
      const clearChosen = Boolean(chosen && (chosen.id === quote.id || sameCarrierOffer(chosen, quote)));
      await existing.ref.set(
        {
          quotes: next,
          ...(clearChosen ? { chosenQuoteId: null } : {}),
          updatedAt: now
        },
        { merge: true }
      );
      const saved = await existing.ref.get();
      res.json(publicPayload(existing.id, saved.data() || {}, url));
    } catch (err) {
      if (sendAuthError(res, err)) return;
      res.status(500).json({ error: (err as Error).message || 'Could not reject that quote.' });
    }
  });

  app.post('/api/freight/quotes/reset', async (req, res) => {
    try {
      const tenantId = String(req.body?.tenantId || '');
      const truckId = String(req.body?.truckId || '');
      const scope = String(req.body?.scope || '');
      if (!tenantId || !truckId) {
        res.status(400).json({ error: 'Missing truck.' });
        return;
      }
      if (scope !== 'choice' && scope !== 'quotes') {
        res.status(400).json({ error: 'Choose undo or reset quotes.' });
        return;
      }
      await requireQuoteUser(req, tenantId);
      const existing = await findRequest(tenantId, truckId);
      if (!existing) {
        res.status(404).json({ error: 'This truck has no quotes to reset.' });
        return;
      }
      const patch =
        scope === 'quotes'
          ? { quotes: [], chosenQuoteId: null, updatedAt: new Date().toISOString() }
          : { chosenQuoteId: null, updatedAt: new Date().toISOString() };
      await existing.ref.set(patch, { merge: true });
      const saved = await existing.ref.get();
      res.json(publicPayload(existing.id, saved.data() || {}, `${originFrom(req)}/quote/${existing.id}`));
    } catch (err) {
      if (sendAuthError(res, err)) return;
      res.status(500).json({ error: (err as Error).message || 'Could not reset the quotes.' });
    }
  });

  app.get('/api/freight/carriers', async (req, res) => {
    try {
      const tenantId = String(req.query.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'Missing nursery.' });
        return;
      }
      await requireQuoteUser(req, tenantId);
      res.json({ carriers: await loadFreightCarriers(tenantId) });
    } catch (err) {
      if (sendAuthError(res, err)) return;
      res.status(500).json({ error: (err as Error).message || 'Could not load carrier emails.' });
    }
  });

  app.put('/api/freight/carriers', async (req, res) => {
    try {
      const tenantId = String(req.body?.tenantId || '');
      if (!tenantId) {
        res.status(400).json({ error: 'Missing nursery.' });
        return;
      }
      await requireQuoteUser(req, tenantId);
      const parsed = freightCarrierDrafts(req.body?.carriers);
      if ('error' in parsed) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      await carriersRef(tenantId).set(
        { carriers: parsed.carriers, updatedAt: new Date().toISOString() },
        { merge: true }
      );
      res.json({ carriers: parsed.carriers });
    } catch (err) {
      if (sendAuthError(res, err)) return;
      res.status(500).json({ error: (err as Error).message || 'Could not save carrier emails.' });
    }
  });

  app.get('/api/freight/eta', async (req, res) => {
    try {
      const tenantId = String(req.query.tenantId || '');
      const truckId = String(req.query.truckId || '');
      if (!tenantId || !truckId) {
        res.status(400).json({ error: 'Missing truck.' });
        return;
      }
      await requireTenantMember(req, tenantId);
      const existing = await findRequest(tenantId, truckId);
      const data = existing?.data() || {};
      const chosen = asReplies(data.quotes).find((quote) => quote.id === String(data.chosenQuoteId || ''));
      if (!chosen?.bookedAt || !isQuoteTime(chosen.pickupTime)) {
        res.json({ eta: null });
        return;
      }
      res.json({
        eta: {
          carrierName: chosen.carrierName,
          pickupDate: chosen.pickupDate,
          pickupTime: chosen.pickupTime,
          etaDate: chosen.etaDate,
          etaTime: chosen.etaTime
        }
      });
    } catch (err) {
      if (sendAuthError(res, err)) return;
      res.status(500).json({ error: (err as Error).message || 'Could not load the truck ETA.' });
    }
  });

  app.get('/quote/:token', async (req, res) => {
    try {
      const token = String(req.params.token || '');
      const found = await findQuoteByToken(token);
      if (!found) {
        res.status(404).type('html').send('<p>This quote link is not active.</p>');
        return;
      }
      const data = found.data() || {};
      res.type('html').send(
        quotePage({
          token,
          nurseryName: String(data.nurseryName || 'Nursery'),
          truckName: String(data.truckName || 'Truck'),
          truckType: String(data.truckType || ''),
          loadingDate: String(data.loadingDate || ''),
          commodity: freightCommodity(data.commodity),
          treeTarp: needsTreeTarp(data.commodity, data.treeTarp),
          notes: freightQuoteNotes(data.notes),
          pickups: publicPayload(token, data, '').pickups,
          pickupTime: optionalQuoteTime(data.requestedPickupTime),
          deliveryTime: optionalQuoteTime(data.requestedDeliveryTime),
          stops: Array.isArray(data.stops) ? (data.stops as FreightQuoteStop[]) : [],
          totalWeightLbs: Number(data.totalWeightLbs) || 0,
          chosen: asReplies(data.quotes).find((quote) => quote.id === String(data.chosenQuoteId || '')) || null,
          sent: req.query.sent === '1',
          booked: req.query.booked === '1'
        })
      );
    } catch (err) {
      res.status(500).type('html').send('<p>This quote link could not be opened.</p>');
    }
  });

  app.post('/quote/:token', async (req, res) => {
    const token = String(req.params.token || '');
    try {
      const found = await findQuoteByToken(token);
      if (!found) {
        res.status(404).type('html').send('<p>This quote link is not active.</p>');
        return;
      }
      const data = found.data() || {};
      const page = (error?: string) =>
        quotePage({
          token,
          nurseryName: String(data.nurseryName || 'Nursery'),
          truckName: String(data.truckName || 'Truck'),
          truckType: String(data.truckType || ''),
          loadingDate: String(data.loadingDate || ''),
          commodity: freightCommodity(data.commodity),
          treeTarp: needsTreeTarp(data.commodity, data.treeTarp),
          notes: freightQuoteNotes(data.notes),
          pickups: publicPayload(token, data, '').pickups,
          pickupTime: optionalQuoteTime(data.requestedPickupTime),
          deliveryTime: optionalQuoteTime(data.requestedDeliveryTime),
          stops: Array.isArray(data.stops) ? (data.stops as FreightQuoteStop[]) : [],
          totalWeightLbs: Number(data.totalWeightLbs) || 0,
          chosen: asReplies(data.quotes).find((quote) => quote.id === String(data.chosenQuoteId || '')) || null,
          error
        });
      const chosenQuote = asReplies(data.quotes).find((quote) => quote.id === String(data.chosenQuoteId || ''));
      if (chosenQuote?.bookedAt) {
        res.type('html').send(page());
        return;
      }
      if (!allowSubmit(token)) {
        res.status(429).type('html').send(page('Too many quotes on this link. Try again later.'));
        return;
      }
      const carrierName = String(req.body?.carrierName || '').trim().slice(0, 80);
      const email = quoteEmail(req.body?.email);
      const phone = quotePhone(req.body?.phone);
      const pickupDate = String(data.loadingDate || '').trim();
      const pickupTime = String(req.body?.pickupTime || '').trim();
      const deliveryDate = String(req.body?.deliveryDate || '').trim();
      const deliveryTime = String(req.body?.deliveryTime || '').trim();
      const note = String(req.body?.note || '').trim().slice(0, 240);
      const amount = Number(String(req.body?.amount || '').replace(/[$,]/g, ''));
      if (
        !carrierName ||
        !email ||
        !phone ||
        !isQuoteDate(pickupDate) ||
        !isQuoteTime(pickupTime) ||
        !isQuoteDate(deliveryDate) ||
        !isQuoteTime(deliveryTime) ||
        !Number.isFinite(amount) ||
        amount <= 0 ||
        amount > 1000000
      ) {
        res.status(400).type('html').send(page('Enter the carrier, an email, a cell number, a rate, a pickup time, and a delivery day and time.'));
        return;
      }
      const incoming: FreightQuoteReply = {
        id: `q_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        carrierName,
        amount: Math.round(amount * 100) / 100,
        pickupWindow: '',
        pickupDate,
        pickupTime,
        deliveryDate,
        deliveryTime,
        note,
        email,
        phone,
        submittedAt: new Date().toISOString(),
        bookedAt: '',
        etaDate: '',
        etaTime: '',
        rejectedAt: '',
        rejectedReason: ''
      };
      let saved: FreightQuoteReply | null = null;
      let duplicate = false;
      await getAdminDb().runTransaction(async (tx) => {
        const snap = await tx.get(found.ref);
        const fresh = snap.data() || {};
        const current = asReplies(fresh.quotes);
        const chosen = current.find((quote) => quote.id === String(fresh.chosenQuoteId || ''));
        if (chosen?.bookedAt) return;
        const recorded = recordCarrierQuote(current, incoming);
        saved = recorded.saved;
        duplicate = recorded.duplicate;
        tx.set(found.ref, { quotes: recorded.quotes, updatedAt: new Date().toISOString() }, { merge: true });
      });
      if (saved && !duplicate) {
        void notifyTruckSalesReps({
          tenantId: found.ref.parent.parent?.id || '',
          truckId: String(data.truckId || ''),
          nurseryName: String(data.nurseryName || ''),
          kind: 'quote',
          direct: quoteRequestRecipient({
            userId: String(data.quoteRequestedByUid || ''),
            email: String(data.quoteRequestedByEmail || '')
          }),
          notice: freightRepNotice({
            kind: 'quote',
            truckName: String(data.truckName || 'Truck'),
            carrierName: saved.carrierName,
            amount: saved.amount,
            phone: saved.phone,
            email: saved.email
          })
        }).catch((err) => console.warn('[freight] quote alert failed', err));
      }
      res.redirect(`/quote/${encodeURIComponent(token)}?sent=1`);
    } catch {
      res.status(500).type('html').send('<p>The quote could not be saved.</p>');
    }
  });

  app.post('/quote/:token/book', async (req, res) => {
    const token = String(req.params.token || '');
    try {
      const found = await findQuoteByToken(token);
      if (!found) {
        res.status(404).type('html').send('<p>This quote link is not active.</p>');
        return;
      }
      const data = found.data() || {};
      const quotes = asReplies(data.quotes);
      const chosenId = String(data.chosenQuoteId || '');
      const chosen = quotes.find((quote) => quote.id === chosenId);
      const pickupTime = String(req.body?.pickupTime || '').trim();
      const etaDate = String(req.body?.etaDate || '').trim();
      const etaTime = String(req.body?.etaTime || '').trim();
      if (!chosen || !isQuoteTime(pickupTime) || !isQuoteDate(etaDate) || !isQuoteTime(etaTime)) {
        res.status(400).type('html').send('<p>Enter the pickup time and the ETA day and time.</p>');
        return;
      }
      const alreadyBooked = Boolean(chosen.bookedAt);
      const next = quotes.map((quote) =>
        quote.id === chosen.id
          ? { ...quote, bookedAt: quote.bookedAt || new Date().toISOString(), pickupTime, etaDate, etaTime }
          : quote
      );
      await found.ref.set({ quotes: next, updatedAt: new Date().toISOString() }, { merge: true });
      if (!alreadyBooked) {
        const booked = next.find((quote) => quote.id === chosen.id);
        if (booked) {
          void notifyTruckSalesReps({
            tenantId: found.ref.parent.parent?.id || '',
            truckId: String(data.truckId || ''),
            nurseryName: String(data.nurseryName || ''),
            kind: 'booked',
            notice: freightRepNotice({
              kind: 'booked',
              truckName: String(data.truckName || 'Truck'),
              carrierName: booked.carrierName,
              amount: booked.amount,
              phone: booked.phone,
              email: booked.email,
              pickupDate: booked.pickupDate,
              pickupTime: booked.pickupTime,
              etaDate: booked.etaDate,
              etaTime: booked.etaTime
            })
          }).catch((err) => console.warn('[freight] booking alert failed', err));
        }
      }
      res.redirect(`/quote/${encodeURIComponent(token)}?booked=1`);
    } catch {
      res.status(500).type('html').send('<p>The booking could not be saved.</p>');
    }
  });
}

async function notifyTruckSalesReps(input: {
  tenantId: string;
  truckId: string;
  nurseryName: string;
  kind: 'quote' | 'booked';
  direct?: { userId: string; email: string; name: string } | null;
  notice: ReturnType<typeof freightRepNotice>;
}): Promise<void> {
  if (!input.tenantId || !input.truckId || !isFirebaseAdminConfigured()) return;
  const db = getAdminDb();
  let recipients = input.direct?.email ? [input.direct] : [];
  if (!recipients.length) {
    const truckSnap = await db.doc(`tenants/${input.tenantId}/trucks/${input.truckId}`).get();
    const truck = truckSnap.data() || {};
    const names = [String(truck.owner || '')];
    const orderIds = Array.isArray(truck.orderIds)
      ? truck.orderIds.map((id) => String(id || '')).filter(Boolean)
      : [];
    const orderSnaps = await Promise.all(
      orderIds.map((orderId) => db.doc(`tenants/${input.tenantId}/orders/${orderId}`).get())
    );
    for (const snap of orderSnaps) names.push(String(snap.data()?.owner || ''));
    const membersSnap = await db.collection(`tenants/${input.tenantId}/members`).get();
    const members = await Promise.all(
      membersSnap.docs.map(async (doc) => {
        const data = doc.data() || {};
        let email = String(data.email || '');
        let displayName = String(data.displayName || '');
        if (!email || !displayName) {
          const user = await db.doc(`users/${doc.id}`).get();
          const userData = user.data() || {};
          email = email || String(userData.email || '');
          displayName = displayName || String(userData.displayName || '');
        }
        return {
          userId: doc.id,
          email,
          displayName,
          role: String(data.role || ''),
          roles: Array.isArray(data.roles) ? data.roles.map((role) => String(role || '')) : []
        };
      })
    );
    recipients = salesRepsForTruck(members, names);
  }
  if (!recipients.length) return;
  const url = `/?tab=trucks&truck=${encodeURIComponent(input.truckId)}`;
  const kind = input.kind === 'booked' ? 'freight_booked' : 'freight_quote';
  try {
    await sendPushToUserIds({
      userIds: recipients.map((person) => person.userId),
      tenantId: input.tenantId,
      type: kind,
      title: input.notice.title,
      body: input.notice.body,
      url
    });
  } catch (err) {
    console.warn('[freight] push failed', err);
  }
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#0f172a;">
      <h2 style="color:#0e7490;margin:0 0 12px;">${escapeHtml(input.notice.title)}</h2>
      ${input.notice.text
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => `<p style="margin:0 0 8px;">${escapeHtml(line)}</p>`)
        .join('')}
    </div>`;
  for (const person of recipients) {
    if (!person.email) continue;
    try {
      await sendTenantInvoiceEmail({
        tenantId: input.tenantId,
        to: person.email,
        subject: input.notice.subject,
        text: input.notice.text,
        html,
        fromNameOverride: input.nurseryName || undefined
      });
    } catch (err) {
      console.warn('[freight] sales rep email failed', err);
    }
  }
}

async function findQuoteByToken(token: string) {
  if (!token || token.length < 8 || !isFirebaseAdminConfigured()) return null;
  const db = getAdminDb();
  const pointer = await db.doc(`freightQuoteTokens/${token}`).get();
  const tenantId = String(pointer.data()?.tenantId || '');
  if (!pointer.exists || !tenantId) return null;
  const doc = await db.doc(`tenants/${tenantId}/freightQuotes/${token}`).get();
  return doc.exists ? doc : null;
}
