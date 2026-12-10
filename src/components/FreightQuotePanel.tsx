import React, { useCallback, useEffect, useState } from 'react';
import { auth } from '../firebase';
import { FreightQuoteReply, FreightQuoteStop, FREIGHT_COMMODITIES, FREIGHT_QUOTE_LINK, cityState, formatQuoteDay, formatQuoteTime, freightCommodity, freightQuoteNotes, freightRequestEmail, needsTreeTarp, nextQuoteDay, sameAddress } from '../lib/freightQuote';
import { isDirectShipBoardTruckId } from '../lib/orderVisibility';

interface FreightQuoteRequest {
  token: string;
  url: string;
  truckName: string;
  truckType: string;
  loadingDate: string;
  pickup: string;
  pickups: string[];
  requestedPickupTime?: string;
  requestedDeliveryTime?: string;
  stops: FreightQuoteStop[];
  totalWeightLbs: number;
  commodity?: string;
  treeTarp?: boolean;
  notes?: string;
  quotes: FreightQuoteReply[];
  chosenQuoteId: string | null;
  emailedTo?: string[];
  coveredEmailedTo?: string[];
  requestEmailedTo?: string[];
}

async function authHeaders(): Promise<HeadersInit> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in required.');
  const token = await user.getIdToken();
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

function previewEmailText(text: string): string {
  return text
    .replace(/Do not reply to this email\.[^\n]*\n*/gi, '')
    .replace(/\n*Enter your rate here:\s*\n+\{\{quoteLink\}\}\s*/gi, '\n\n')
    .replace(/\n*Open this link and enter your rate:\s*\n+\{\{quoteLink\}\}\s*$/i, '')
    .trim();
}

function money(amount: number): string {
  return amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function equipmentLabel(truckType: string): string {
  const type = truckType.trim();
  if (!type || type.toLowerCase() === 'direct ship') return 'Not set';
  return type;
}

function pickupEtaLabel(date: string, time: string): string {
  const day = date ? formatQuoteDay(date) : '';
  const clock = time ? formatQuoteTime(time) : '';
  return [day, clock].filter(Boolean).join(' at ');
}

function TruckEtaBox({ tenantId, truckId }: { tenantId: string; truckId: string }) {
  const [eta, setEta] = useState<{
    carrierName: string;
    pickupDate: string;
    pickupTime: string;
  } | null>(null);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      const res = await fetch(
        `/api/freight/eta?tenantId=${encodeURIComponent(tenantId)}&truckId=${encodeURIComponent(truckId)}`,
        { headers: await authHeaders() }
      );
      const data = await res.json();
      if (!stop && res.ok) setEta(data.eta || null);
    };
    load().catch(() => undefined);
    const timer = window.setInterval(() => {
      load().catch(() => undefined);
    }, 10000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [tenantId, truckId]);

  if (!eta) return null;
  return (
    <div className="mt-4 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3">
      <p className="text-[10px] font-bold uppercase tracking-wide text-emerald-800">Truck booked</p>
      <p className="mt-1 text-sm font-semibold text-emerald-950">
        {eta.carrierName} · Pickup ETA {pickupEtaLabel(eta.pickupDate, eta.pickupTime)}
      </p>
    </div>
  );
}

export const FreightQuotePanel: React.FC<{
  tenantId: string;
  truckId: string;
  truckType: string;
  nurseryAddress: string;
  ready: boolean;
  blockedReason: string;
  canManage: boolean;
}> = ({ tenantId, truckId, truckType, nurseryAddress, ready, blockedReason, canManage }) => {
  const [request, setRequest] = useState<FreightQuoteRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [pickupOpen, setPickupOpen] = useState(false);
  const [pickupRows, setPickupRows] = useState<
    { id: string; address: string; nursery: boolean; included: boolean }[]
  >([]);
  const [pickupError, setPickupError] = useState('');
  const [commodity, setCommodity] = useState<string>(FREIGHT_COMMODITIES[0]);
  const [treeTarp, setTreeTarp] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [dropsLoading, setDropsLoading] = useState(false);
  const [dropRows, setDropRows] = useState<
    { customer: string; address: string; deliveryDate: string; deliveryTime: string; cutoffTime: string }[]
  >([]);
  const [pickupTime, setPickupTime] = useState('');
  const [notes, setNotes] = useState('');
  const [pendingReset, setPendingReset] = useState<'' | 'choice' | 'quotes'>('');
  const [rejectingId, setRejectingId] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [quoteMeta, setQuoteMeta] = useState<{
    to: string[];
    nurseryName: string;
    truckName: string;
    truckType: string;
    loadingDate: string;
    weightLabel: string;
  } | null>(null);
  const [emailPreview, setEmailPreview] = useState<{
    to: string[];
    nurseryName: string;
    truckName: string;
    truckType: string;
    loadingDate: string;
    commodity: string;
    treeTarp: boolean;
    weightLabel: string;
    pickups: string[];
    stops: { customer: string; address: string; deliveryDate: string; deliveryTime: string; cutoffTime: string }[];
    pickupTime: string;
    notes: string;
    subject: string;
    text: string;
  } | null>(null);

  const load = useCallback(async () => {
    if (!canManage || isDirectShipBoardTruckId(truckId)) return;
    const res = await fetch(
      `/api/freight/quotes?tenantId=${encodeURIComponent(tenantId)}&truckId=${encodeURIComponent(truckId)}`,
      { headers: await authHeaders() }
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || 'Could not load quotes.');
    setRequest(data.request || null);
  }, [tenantId, truckId, canManage]);

  useEffect(() => {
    let stop = false;
    load().catch((err) => {
      if (!stop) setError(err instanceof Error ? err.message : 'Could not load quotes.');
    });
    const timer = window.setInterval(() => {
      load().catch(() => undefined);
    }, 6000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [load]);

  if (isDirectShipBoardTruckId(truckId)) return null;
  if (!canManage) return <TruckEtaBox tenantId={tenantId} truckId={truckId} />;

  const nursery = nurseryAddress.trim();
  const equipment = equipmentLabel(truckType);

  const openPickupModal = () => {
    const saved = request?.pickups || [];
    const matchesNursery = (address: string) =>
      Boolean(nursery) && (sameAddress(address, nursery) || sameAddress(address, cityState(nursery)));
    let nextId = 0;
    const row = (address: string, nurseryRow: boolean, included: boolean) => {
      nextId += 1;
      return { id: `pickup-${nextId}`, address, nursery: nurseryRow, included };
    };
    const rows = saved.map((address) => {
      const nurseryRow = matchesNursery(address);
      return row(nurseryRow ? nursery : address, nurseryRow, true);
    });
    if (nursery && !rows.some((item) => item.nursery)) {
      rows.push(row(nursery, true, saved.length === 0));
    }
    setPickupRows(rows);
    setCommodity(freightCommodity(request?.commodity));
    setTreeTarp(needsTreeTarp(request?.commodity, request?.treeTarp));
    setPickupTime('');
    setNotes(freightQuoteNotes(request?.notes));
    setDropRows([]);
    setQuoteMeta(null);
    setPickupError('');
    setPickupOpen(true);
    const openingPickups = rows.filter((row) => row.included && row.address.trim()).map((row) => row.address.trim());
    void loadQuoteForm(openingPickups);
  };

  const loadQuoteForm = async (pickups: string[]) => {
    if (pickups.length === 0) {
      setPickupError('Choose a pickup address, or add one.');
      return;
    }
    setDropsLoading(true);
    setPickupError('');
    try {
      const res = await fetch('/api/freight/quotes/preview', {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({
          tenantId,
          truckId,
          pickups,
          commodity,
          treeTarp: needsTreeTarp(commodity, treeTarp)
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setPickupError(data?.error || 'Could not load the bill of lading drops.');
        return;
      }
      setQuoteMeta({
        to: Array.isArray(data.to) ? data.to.map((email: unknown) => String(email)) : [],
        nurseryName: String(data.nurseryName || ''),
        truckName: String(data.truckName || ''),
        truckType: String(data.truckType || truckType),
        loadingDate: String(data.loadingDate || ''),
        weightLabel: String(data.weightLabel || '')
      });
      const deliveryDate = nextQuoteDay(String(data.loadingDate || ''));
      setDropRows(
        Array.isArray(data.stops)
          ? data.stops.map((stop: { customer?: string; address?: string }, index: number) => ({
              customer: String(stop?.customer || 'Delivery'),
              address: String(stop?.address || ''),
              deliveryDate,
              deliveryTime: index === 0 ? '07:00' : '',
              cutoffTime: ''
            }))
          : []
      );
    } catch (err) {
      setPickupError(err instanceof Error ? err.message : 'Could not load the bill of lading drops.');
    } finally {
      setDropsLoading(false);
    }
  };

  const movePickup = (index: number, direction: -1 | 1) => {
    setPickupRows((current) => {
      const next = index + direction;
      if (next < 0 || next >= current.length) return current;
      const copy = current.slice();
      const [item] = copy.splice(index, 1);
      copy.splice(next, 0, item);
      return copy;
    });
  };

  const chosenPickups = () =>
    pickupRows.filter((row) => row.included && row.address.trim()).map((row) => row.address.trim());

  const mailFromPreview = (
    preview: NonNullable<typeof emailPreview>,
    url = FREIGHT_QUOTE_LINK
  ) =>
    freightRequestEmail({
      nurseryName: preview.nurseryName,
      truckName: preview.truckName,
      truckType: preview.truckType,
      loadingDate: preview.loadingDate,
      commodity: preview.commodity,
      treeTarp: preview.treeTarp,
      pickups: preview.pickups,
      stops: preview.stops,
      weightLabel: preview.weightLabel,
      pickupTime: preview.pickupTime,
      notes: preview.notes,
      url
    });

  const openPreview = () => {
    const pickups = chosenPickups();
    if (pickups.length === 0) {
      setPickupError('Choose a pickup address, or add one.');
      return;
    }
    if (!quoteMeta || dropsLoading) {
      setPickupError('The drops are still loading.');
      return;
    }
    if (dropRows.length === 0) {
      setPickupError('Add the delivery stops before requesting a quote.');
      return;
    }
    const preview = {
      ...quoteMeta,
      commodity: freightCommodity(commodity),
      treeTarp: needsTreeTarp(commodity, treeTarp),
      pickups,
      stops: dropRows,
      pickupTime,
      notes: freightQuoteNotes(notes),
      subject: '',
      text: ''
    };
    const mail = mailFromPreview(preview);
    setEmailPreview({ ...preview, subject: mail.subject, text: mail.text });
    setPreviewError('');
    setPreviewOpen(true);
  };

  const sendPreview = async () => {
    if (!emailPreview) return;
    const pickups = emailPreview.pickups.map((address) => address.trim()).filter(Boolean);
    if (pickups.length === 0) {
      setPreviewError('Choose a pickup address, or add one.');
      return;
    }
    setBusy(true);
    setError('');
    setPreviewError('');
    try {
      const res = await fetch('/api/freight/quotes', {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({
          tenantId,
          truckId,
          pickups,
          commodity: emailPreview.commodity,
          treeTarp: emailPreview.treeTarp,
          pickupTime: emailPreview.pickupTime,
          notes: emailPreview.notes,
          stops: emailPreview.stops,
          subject: emailPreview.subject,
          text: emailPreview.text
        })
      });
      const data = await res.json();
      if (data?.token) {
        setRequest(data);
        setPreviewOpen(false);
        setPickupOpen(false);
        setDetailsOpen(true);
      }
      if (!res.ok || data?.emailError) {
        const message = data?.emailError || data?.error || 'Could not email the quote link.';
        if (data?.token) setError(message);
        else setPreviewError(message);
      }
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Could not email the quote link.');
    } finally {
      setBusy(false);
    }
  };

  const resetQuotes = async (scope: 'choice' | 'quotes') => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/freight/quotes/reset', {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({ tenantId, truckId, scope })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not reset the quotes.');
      if (data?.token) setRequest(data);
      setPendingReset('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reset the quotes.');
    } finally {
      setBusy(false);
    }
  };

  const choose = async (quoteId: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/freight/quotes/choose', {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({ tenantId, truckId, quoteId })
      });
      const data = await res.json();
      if (data?.token) setRequest(data);
      if (!res.ok || data?.emailError) {
        throw new Error(data?.emailError || data?.error || 'Could not email the carriers.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not choose that quote.');
    } finally {
      setBusy(false);
    }
  };

  const reject = async (quoteId: string) => {
    const reason = rejectReason.trim();
    if (!reason) {
      setError('Enter why this truck is rejected.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/freight/quotes/reject', {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({ tenantId, truckId, quoteId, reason })
      });
      const data = await res.json();
      if (data?.token) setRequest(data);
      if (!res.ok || data?.emailError) {
        throw new Error(data?.emailError || data?.error || 'Could not email the carrier.');
      }
      setRejectingId('');
      setRejectReason('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reject that quote.');
    } finally {
      setBusy(false);
    }
  };

  const chosen = request?.quotes.find((quote) => quote.id === request.chosenQuoteId);
  const summary = chosen?.bookedAt
    ? `Booked · Pickup ETA ${pickupEtaLabel(chosen.pickupDate, chosen.pickupTime)}`
    : chosen
      ? `Using ${chosen.carrierName} · ${money(chosen.amount)}`
      : request?.quotes.length
        ? `${request.quotes.length} ${request.quotes.length === 1 ? 'rate' : 'rates'}`
        : request?.requestEmailedTo?.length
          ? 'Quote link emailed'
          : 'Open to get a carrier rate';

  return (
    <>
    <button
      type="button"
      onClick={() => setDetailsOpen(true)}
      className="mt-4 flex w-full items-center justify-between gap-3 rounded-2xl border border-white/20 bg-white px-4 py-2.5 text-left shadow-sm"
    >
      <span className="min-w-0">
        <span className="block text-[10px] font-bold uppercase tracking-wide text-ink-700">Freight quotes</span>
        <span className="mt-0.5 block truncate text-sm font-semibold text-gray-900">{summary}</span>
      </span>
      <span className="shrink-0 text-xs font-bold text-ink-800">Open</span>
    </button>
    {detailsOpen && (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/40 p-4">
    <div className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-xl">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wide text-ink-700">Freight quotes</p>
          <p className="mt-1 text-sm font-semibold text-gray-900">Truck type: {equipment}</p>
          <p className="mt-1 text-sm text-gray-600">
            Enter the pickup, the drops, and the times. Get quote shows the email. Send is what emails the carriers. Use this rate emails that carrier to book the truck, and tells the others who quoted that the load is covered. Undo clears a rate you picked. Reset quotes removes the rates so you can send again.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={busy || !ready}
            onClick={openPickupModal}
            className="rounded-xl bg-ink-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
          >
            Get quotes
          </button>
          <button
            type="button"
            onClick={() => setDetailsOpen(false)}
            className="rounded-xl px-3 py-2 text-xs font-bold text-gray-600"
          >
            Close
          </button>
        </div>
      </div>
      {!ready && <p className="mt-2 text-xs font-semibold text-amber-800">{blockedReason}</p>}
      {error && <p className="mt-2 text-xs font-semibold text-red-700">{error}</p>}
      {chosen && (
        <p className="mt-3 rounded-xl bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-900">
          Chosen rate {money(chosen.amount)} from {chosen.carrierName}.
          {(chosen.email || chosen.phone) && (
            <span className="mt-1 block font-medium">
              {[chosen.email, chosen.phone].filter(Boolean).join(' · ')}
            </span>
          )}
          {request?.emailedTo?.length ? ` Emailed ${request.emailedTo.join(', ')} to book the truck.` : ''}
          {request?.coveredEmailedTo?.length
            ? ` Told ${request.coveredEmailedTo.join(', ')} the load is covered.`
            : ''}
          {chosen.bookedAt
            ? ` Booked. Pickup ETA ${pickupEtaLabel(chosen.pickupDate, chosen.pickupTime)}.`
            : ' They open the link to mark the truck booked and enter the pickup time.'}
        </p>
      )}
      {request && (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={request.url}
              target="_blank"
              rel="noreferrer"
              className="truncate text-sm font-semibold text-ink-800 underline"
            >
              {request.url}
            </a>
            <button
              type="button"
              className="rounded-lg border border-ink-600/30 px-2 py-1 text-xs font-bold text-ink-800"
              onClick={() => {
                navigator.clipboard?.writeText(request.url).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                });
              }}
            >
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
          {request.requestEmailedTo?.length ? (
            <p className="text-xs font-semibold text-emerald-800">
              Emailed the quote link to {request.requestEmailedTo.join(', ')}.
            </p>
          ) : null}
          {(request.requestedPickupTime || request.requestedDeliveryTime) && (
            <div className="text-xs text-gray-600">
              {request.requestedPickupTime ? (
                <p>Pickup time: {formatQuoteTime(request.requestedPickupTime)}</p>
              ) : null}
              {request.requestedDeliveryTime ? (
                <p>Delivery time: {formatQuoteTime(request.requestedDeliveryTime)}</p>
              ) : null}
            </div>
          )}
          {pendingReset === 'choice' && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
              <p>Undo this rate? This clears the choice on the truck. It does not email the carrier.</p>
              <div className="mt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingReset('')}
                  className="rounded-lg px-2 py-1 text-xs font-bold text-gray-600"
                >
                  Keep it
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => resetQuotes('choice')}
                  className="rounded-lg bg-amber-800 px-2 py-1 text-xs font-bold text-white disabled:opacity-50"
                >
                  Undo rate
                </button>
              </div>
            </div>
          )}
          {pendingReset === 'quotes' && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
              <p>Reset quotes? This removes the rates on this truck. It does not email anyone. Send a new quote after you change the truck.</p>
              <div className="mt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingReset('')}
                  className="rounded-lg px-2 py-1 text-xs font-bold text-gray-600"
                >
                  Keep them
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => resetQuotes('quotes')}
                  className="rounded-lg bg-amber-800 px-2 py-1 text-xs font-bold text-white disabled:opacity-50"
                >
                  Reset quotes
                </button>
              </div>
            </div>
          )}
          {request.quotes.length === 0 ? (
            <p className="text-sm text-gray-500">No quotes yet. Open the link to enter one the way a carrier would.</p>
          ) : (
            <ul className="space-y-2">
              {request.quotes.map((quote) => (
                <li
                  key={quote.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-200 px-3 py-2"
                >
                  <div>
                    <p className="text-sm font-bold text-gray-900">
                      {quote.carrierName} · {money(quote.amount)}
                    </p>
                    {(quote.email || quote.phone) && (
                      <p className="text-xs font-semibold text-gray-800">
                        {[quote.email, quote.phone].filter(Boolean).join(' · ')}
                      </p>
                    )}
                    <p className="text-xs text-gray-500">
                      {quote.bookedAt
                        ? `Booked · Pickup ETA ${pickupEtaLabel(quote.pickupDate, quote.pickupTime)}`
                        : quote.rejectedAt
                          ? 'Rejected'
                          : quote.pickupDate
                            ? `Pickup ${formatQuoteDay(quote.pickupDate)} ${formatQuoteTime(quote.pickupTime)} · Delivery ${formatQuoteDay(quote.deliveryDate)} ${formatQuoteTime(quote.deliveryTime)}`
                            : quote.pickupWindow}
                      {quote.note ? ` · ${quote.note}` : ''}
                    </p>
                    {quote.rejectedAt && quote.rejectedReason ? (
                      <p className="mt-1 text-xs font-semibold text-red-800">{quote.rejectedReason}</p>
                    ) : null}
                  </div>
                  {quote.rejectedAt ? (
                    <span className="text-xs font-bold text-red-700">
                      {quote.email ? `Emailed ${quote.email}` : 'Rejected'}
                    </span>
                  ) : quote.id === request.chosenQuoteId ? (
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-emerald-700">Using this rate</span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setPendingReset('choice')}
                        className="rounded-lg border border-gray-200 px-2 py-1 text-xs font-bold text-gray-700 disabled:opacity-50"
                      >
                        Undo
                      </button>
                      {!quote.bookedAt && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setError('');
                            setRejectReason('');
                            setRejectingId(quote.id);
                          }}
                          className="rounded-lg border border-red-200 px-2 py-1 text-xs font-bold text-red-800 disabled:opacity-50"
                        >
                          Reject
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => choose(quote.id)}
                        className="rounded-lg bg-ink-50 px-2 py-1 text-xs font-bold text-ink-800"
                      >
                        Use this rate
                      </button>
                      {!quote.bookedAt && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setError('');
                            setRejectReason('');
                            setRejectingId(quote.id);
                          }}
                          className="rounded-lg border border-red-200 px-2 py-1 text-xs font-bold text-red-800 disabled:opacity-50"
                        >
                          Reject
                        </button>
                      )}
                    </div>
                  )}
                  {rejectingId === quote.id && (
                    <div className="mt-2 basis-full rounded-xl border border-red-200 bg-red-50 px-3 py-2">
                      <label className="text-xs font-bold text-red-950" htmlFor={`reject-${quote.id}`}>
                        Why is this truck rejected?
                      </label>
                      <textarea
                        id={`reject-${quote.id}`}
                        value={rejectReason}
                        onChange={(event) => setRejectReason(event.target.value)}
                        maxLength={500}
                        rows={3}
                        className="mt-1 w-full rounded-lg border border-red-200 bg-white px-2 py-1.5 text-sm text-gray-900"
                        placeholder="Rate is too high"
                      />
                      <div className="mt-2 flex justify-end gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setRejectingId('');
                            setRejectReason('');
                          }}
                          className="rounded-lg px-2 py-1 text-xs font-bold text-gray-600"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={busy || !rejectReason.trim()}
                          onClick={() => reject(quote.id)}
                          className="rounded-lg bg-red-800 px-2 py-1 text-xs font-bold text-white disabled:opacity-50"
                        >
                          Email carrier
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {request.quotes.length > 0 && pendingReset !== 'quotes' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setPendingReset('quotes')}
              className="text-xs font-bold text-gray-500 disabled:opacity-50"
            >
              Reset quotes
            </button>
          )}
        </div>
      )}

      {pickupOpen && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/40 p-4">
          <div className="max-h-[90vh] w-full max-w-md min-w-0 overflow-x-hidden overflow-y-auto rounded-2xl bg-white p-4 shadow-xl">
            <p className="text-[10px] font-bold uppercase tracking-wide text-ink-700">Pickup addresses</p>
            <h3 className="mt-1 text-lg font-bold text-gray-950">Where should the carrier pick up?</h3>
            <p className="mt-1 text-sm text-gray-600">Truck type: {equipment}</p>
            <div className="mt-4 space-y-3">
              {pickupRows.map((row, index) => {
                const quoteNumber = pickupRows
                  .slice(0, index + 1)
                  .filter((item) => item.included && item.address.trim()).length;
                return (
                  <div key={row.id} className="rounded-xl border border-gray-200 px-3 py-2">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-bold uppercase tracking-wide text-ink-700">
                        {row.included && row.address.trim() ? `Pickup ${quoteNumber}` : 'Not on the quote'}
                      </p>
                      <div className="flex gap-1">
                        <button
                          type="button"
                          disabled={index === 0}
                          onClick={() => movePickup(index, -1)}
                          className="rounded-lg border border-gray-200 px-2 py-1 text-xs font-bold text-gray-700 disabled:opacity-30"
                        >
                          Up
                        </button>
                        <button
                          type="button"
                          disabled={index === pickupRows.length - 1}
                          onClick={() => movePickup(index, 1)}
                          className="rounded-lg border border-gray-200 px-2 py-1 text-xs font-bold text-gray-700 disabled:opacity-30"
                        >
                          Down
                        </button>
                      </div>
                    </div>
                    {row.nursery ? (
                      <label className="flex items-start gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={row.included}
                          onChange={(event) =>
                            setPickupRows((current) =>
                              current.map((item) =>
                                item.id === row.id ? { ...item, included: event.target.checked } : item
                              )
                            )
                          }
                        />
                        <span className="whitespace-pre-line">
                          <span className="font-semibold text-gray-900">Our address</span>
                          {'\n'}
                          {row.address}
                        </span>
                      </label>
                    ) : (
                      <div className="flex items-start gap-2">
                        <textarea
                          value={row.address}
                          rows={2}
                          placeholder="Another pickup address"
                          onChange={(event) =>
                            setPickupRows((current) =>
                              current.map((item) =>
                                item.id === row.id ? { ...item, address: event.target.value } : item
                              )
                            )
                          }
                          className="min-w-0 flex-1 rounded-xl border border-gray-300 px-3 py-2 text-sm"
                        />
                        <button
                          type="button"
                          className="rounded-lg px-2 py-1 text-xs font-bold text-gray-500"
                          onClick={() => setPickupRows((current) => current.filter((item) => item.id !== row.id))}
                        >
                          Remove
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
              {!nursery && pickupRows.length === 0 && (
                <p className="text-sm text-amber-800">No nursery address is saved. Add a pickup below.</p>
              )}
              <button
                type="button"
                className="text-sm font-bold text-ink-800"
                onClick={() =>
                  setPickupRows((current) => [
                    ...current,
                    { id: `pickup-extra-${current.length}-${Date.now()}`, address: '', nursery: false, included: true }
                  ])
                }
              >
                Add pickup
              </button>
            </div>
            <label className="mt-4 block min-w-0 text-xs font-bold uppercase tracking-wide text-ink-700" htmlFor="freight-pickup-time">
              Pickup time
              <input
                id="freight-pickup-time"
                type="time"
                value={pickupTime}
                onChange={(event) => setPickupTime(event.target.value)}
                className="mt-1 box-border w-full min-w-0 max-w-full rounded-xl border border-gray-300 px-3 py-2 text-sm font-normal normal-case tracking-normal"
              />
            </label>
            <h3 className="mt-6 text-lg font-bold text-gray-950">Where should the carrier drop?</h3>
            <p className="mt-1 text-sm text-gray-600">Filled in from the bill of lading. Change an address if it looks wrong.</p>
            <div className="mt-3 space-y-3">
              {dropsLoading && <p className="text-sm text-gray-500">Loading the drops…</p>}
              {!dropsLoading && dropRows.length === 0 && (
                <p className="text-sm text-amber-800">No delivery addresses yet.</p>
              )}
              {dropRows.map((stop, index) => (
                <div key={`drop-${index}`} className="rounded-xl border border-gray-200 px-3 py-2">
                  <p className="text-xs font-bold uppercase tracking-wide text-ink-700">Drop {index + 1}</p>
                  <p className="mt-1 text-sm font-semibold text-gray-900">{stop.customer}</p>
                  <textarea
                    value={stop.address}
                    rows={3}
                    aria-label={`Drop ${index + 1} address`}
                    onChange={(event) => {
                      const value = event.target.value;
                      setDropRows((current) =>
                        current.map((item, itemIndex) => (itemIndex === index ? { ...item, address: value } : item))
                      );
                    }}
                    className="mt-2 w-full rounded-xl border border-gray-300 px-3 py-2 text-sm text-gray-900"
                  />
                  <div className="mt-2 grid grid-cols-1 gap-2">
                    <label className="block min-w-0 text-xs font-bold uppercase tracking-wide text-ink-700">
                      Delivery date
                      <input
                        type="date"
                        value={stop.deliveryDate}
                        onChange={(event) => {
                          const value = event.target.value;
                          setDropRows((current) =>
                            current.map((item, itemIndex) =>
                              itemIndex === index ? { ...item, deliveryDate: value } : item
                            )
                          );
                        }}
                        className="mt-1 box-border w-full min-w-0 max-w-full rounded-xl border border-gray-300 px-2 py-2 text-sm font-normal normal-case tracking-normal text-gray-900"
                      />
                    </label>
                    <label className="block min-w-0 text-xs font-bold uppercase tracking-wide text-ink-700">
                      Delivery time
                      <input
                        type="time"
                        value={stop.deliveryTime}
                        onChange={(event) => {
                          const value = event.target.value;
                          setDropRows((current) =>
                            current.map((item, itemIndex) =>
                              itemIndex === index ? { ...item, deliveryTime: value } : item
                            )
                          );
                        }}
                        className="mt-1 box-border w-full min-w-0 max-w-full rounded-xl border border-gray-300 px-2 py-2 text-sm font-normal normal-case tracking-normal text-gray-900"
                      />
                    </label>
                  </div>
                  <label className="mt-2 block text-xs font-bold uppercase tracking-wide text-ink-700">
                    Receiver cutoff <span className="font-normal normal-case tracking-normal text-gray-500">optional</span>
                    <input
                      type="time"
                      value={stop.cutoffTime}
                      onChange={(event) => {
                        const value = event.target.value;
                        setDropRows((current) =>
                          current.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, cutoffTime: value } : item
                          )
                        );
                      }}
                      className="mt-1 w-full rounded-xl border border-gray-300 px-2 py-2 text-sm font-normal normal-case tracking-normal text-gray-900"
                    />
                  </label>
                </div>
              ))}
            </div>
            <fieldset className="mt-4 min-w-0">
              <legend className="text-xs font-bold uppercase tracking-wide text-ink-700">Commodity</legend>
              <div className="mt-2 space-y-2">
                {FREIGHT_COMMODITIES.map((option) => (
                  <label
                    key={option}
                    className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-sm ${
                      commodity === option ? 'border-ink-600 bg-ink-50' : 'border-gray-300 bg-white'
                    }`}
                  >
                    <input
                      type="radio"
                      name="freight-commodity"
                      value={option}
                      checked={commodity === option}
                      onChange={() => {
                        setCommodity(option);
                        if (option !== 'Trees') setTreeTarp(false);
                      }}
                    />
                    <span className="font-semibold text-gray-900">{option}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            {commodity === 'Trees' && (
              <label className="mt-3 flex items-start gap-2 text-sm text-gray-800">
                <input
                  id="freight-tree-tarp"
                  type="checkbox"
                  className="mt-1"
                  checked={treeTarp}
                  onChange={(event) => setTreeTarp(event.target.checked)}
                />
                <span>
                  <span className="font-semibold text-gray-900">Driver needs a tree tarp</span>
                  <span className="block text-gray-500">Carriers will see this on the quote.</span>
                </span>
              </label>
            )}
            <label className="mt-4 block text-xs font-bold uppercase tracking-wide text-ink-700" htmlFor="freight-quote-notes">
              Notes <span className="font-normal normal-case tracking-normal text-gray-500">optional</span>
              <textarea
                id="freight-quote-notes"
                rows={4}
                maxLength={1000}
                value={notes}
                placeholder="Anything the carrier needs to know before they quote"
                onChange={(event) => setNotes(event.target.value)}
                className="mt-1 w-full rounded-xl border border-gray-300 px-3 py-2 text-sm font-normal normal-case tracking-normal text-gray-900"
              />
              <span className="mt-1 block font-normal normal-case tracking-normal text-gray-500">
                Carriers see this on the quote.
              </span>
            </label>
            {pickupError && <p className="mt-3 text-xs font-semibold text-red-700">{pickupError}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                className="rounded-xl px-3 py-2 text-sm font-bold text-gray-600"
                onClick={() => setPickupOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy || dropsLoading}
                onClick={openPreview}
                className="rounded-xl bg-ink-700 px-3 py-2 text-sm font-bold text-white disabled:opacity-50"
              >
                Get quote
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    </div>
    )}
    {previewOpen && emailPreview && (
      <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/40 p-4">
        <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-xl">
          <p className="text-[10px] font-bold uppercase tracking-wide text-ink-700">Email preview</p>
          <h3 className="mt-1 text-lg font-bold text-gray-950">Check this before it sends</h3>
          <p className="mt-1 text-sm text-gray-600">To: {emailPreview.to.join(', ') || 'No carrier emails saved'}</p>
          <p className="mt-4 text-xs font-bold uppercase tracking-wide text-ink-700">Subject</p>
          <p className="mt-1 text-sm font-semibold text-gray-900">{emailPreview.subject}</p>
          <pre className="mt-4 whitespace-pre-wrap rounded-xl border border-gray-200 bg-gray-50 px-3 py-3 font-sans text-sm text-gray-900">{previewEmailText(emailPreview.text)}</pre>
          {previewError && <p className="mt-3 text-xs font-semibold text-red-700">{previewError}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              className="rounded-xl px-3 py-2 text-sm font-bold text-gray-600"
              onClick={() => setPreviewOpen(false)}
            >
              Back
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={sendPreview}
              className="rounded-xl bg-ink-700 px-3 py-2 text-sm font-bold text-white disabled:opacity-50"
            >
              Send
            </button>
          </div>
        </div>
      </div>
    )}
    </>
  );
};
