import React, { useCallback, useEffect, useState } from 'react';
import { auth } from '../firebase';
import { FreightQuoteReply, FreightQuoteStop, FREIGHT_COMMODITIES, cityState, formatQuoteDay, formatQuoteTime, freightCommodity, needsTreeTarp, quoteWeightLabel, sameAddress } from '../lib/freightQuote';
import { isDirectShipBoardTruckId } from '../lib/orderVisibility';

interface FreightQuoteRequest {
  token: string;
  url: string;
  truckName: string;
  truckType: string;
  loadingDate: string;
  pickup: string;
  pickups: string[];
  stops: FreightQuoteStop[];
  totalWeightLbs: number;
  commodity?: string;
  treeTarp?: boolean;
  quotes: FreightQuoteReply[];
  chosenQuoteId: string | null;
  emailedTo?: string[];
  requestEmailedTo?: string[];
}

async function authHeaders(): Promise<HeadersInit> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in required.');
  const token = await user.getIdToken();
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

function money(amount: number): string {
  return amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function equipmentLabel(truckType: string): string {
  const type = truckType.trim();
  if (!type || type.toLowerCase() === 'direct ship') return 'Not set';
  return type;
}

function TruckEtaBox({ tenantId, truckId }: { tenantId: string; truckId: string }) {
  const [eta, setEta] = useState<{
    carrierName: string;
    pickupTime: string;
    etaDate: string;
    etaTime: string;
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
    <div className="mx-4 mt-4 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3">
      <p className="text-[10px] font-bold uppercase tracking-wide text-emerald-800">Truck booked</p>
      <p className="mt-1 text-sm font-semibold text-emerald-950">
        {eta.carrierName} · ETA {formatQuoteDay(eta.etaDate)} at {formatQuoteTime(eta.etaTime)}
        {eta.pickupTime ? ` · Pickup ${formatQuoteTime(eta.pickupTime)}` : ''}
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
    setPickupError('');
    setPickupOpen(true);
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

  const confirmQuotes = async () => {
    const pickups = pickupRows
      .filter((row) => row.included && row.address.trim())
      .map((row) => row.address.trim());
    if (pickups.length === 0) {
      setPickupError('Choose a pickup address, or add one.');
      return;
    }
    setBusy(true);
    setError('');
    setPickupError('');
    try {
      const res = await fetch('/api/freight/quotes', {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({ tenantId, truckId, pickups, commodity, treeTarp: needsTreeTarp(commodity, treeTarp) })
      });
      const data = await res.json();
      if (data?.token) {
        setRequest(data);
        setPickupOpen(false);
        setDetailsOpen(true);
      }
      if (!res.ok || data?.emailError) {
        const message = data?.emailError || data?.error || 'Could not email the quote link.';
        if (data?.token) setError(message);
        else setPickupError(message);
      }
    } catch (err) {
      setPickupError(err instanceof Error ? err.message : 'Could not open a quote link.');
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

  const chosen = request?.quotes.find((quote) => quote.id === request.chosenQuoteId);
  const shownPickups = request?.pickups?.length ? request.pickups : request?.pickup ? [request.pickup] : [];
  const summary = chosen?.bookedAt
    ? `Booked · ETA ${formatQuoteDay(chosen.etaDate)} ${formatQuoteTime(chosen.etaTime)}`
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
      className="mx-4 mt-4 flex w-[calc(100%-2rem)] items-center justify-between gap-3 rounded-2xl border border-ink-600/20 bg-white px-4 py-2.5 text-left shadow-sm"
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
            Get quotes emails the link to the carriers and brokers in Settings → Nursery. They open it and enter a rate. Use this rate emails them when you need the truck.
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
          {request?.emailedTo?.length ? ` Emailed ${request.emailedTo.join(', ')}.` : ''}
          {chosen.bookedAt
            ? ` Booked. Pickup ${formatQuoteTime(chosen.pickupTime)}. ETA ${formatQuoteDay(chosen.etaDate)} at ${formatQuoteTime(chosen.etaTime)}.`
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
          <div className="text-xs text-gray-600">
            {shownPickups.map((address, index) => (
              <p key={`${address}-${index}`} className="whitespace-pre-line">
                Pickup {index + 1}: {address}
              </p>
            ))}
            <p className="mt-1 text-gray-500">
              {request.stops.length} {request.stops.length === 1 ? 'drop' : 'drops'} · {freightCommodity(request.commodity)}
              {request.treeTarp ? ' · Driver needs a tree tarp' : ''}
            </p>
            {request.stops.map((stop, index) => (
              <p key={`${stop.customer}-${index}`} className="mt-1 whitespace-pre-line">
                Drop {index + 1}: {stop.customer}
                {stop.address ? `\n${stop.address}` : ''}
              </p>
            ))}
            {quoteWeightLabel(request.truckType || truckType) && (
              <p className="mt-2 font-semibold text-gray-800">
                {quoteWeightLabel(request.truckType || truckType)}
              </p>
            )}
          </div>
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
                    <p className="text-xs text-gray-500">
                      {quote.pickupDate
                        ? `Pickup ${formatQuoteDay(quote.pickupDate)} ${formatQuoteTime(quote.pickupTime)} · Delivery ${formatQuoteDay(quote.deliveryDate)} ${formatQuoteTime(quote.deliveryTime)}`
                        : quote.pickupWindow}
                      {quote.note ? ` · ${quote.note}` : ''}
                      {quote.bookedAt ? ` · Booked, ETA ${formatQuoteDay(quote.etaDate)} ${formatQuoteTime(quote.etaTime)}` : ''}
                    </p>
                  </div>
                  {quote.id === request.chosenQuoteId ? (
                    <span className="text-xs font-bold text-emerald-700">Using this rate</span>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => choose(quote.id)}
                      className="rounded-lg bg-ink-50 px-2 py-1 text-xs font-bold text-ink-800"
                    >
                      Use this rate
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {pickupOpen && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/40 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl">
            <p className="text-[10px] font-bold uppercase tracking-wide text-ink-700">Pickup addresses</p>
            <h3 className="mt-1 text-lg font-bold text-gray-950">Where should the carrier pick up?</h3>
            <p className="mt-1 text-sm text-gray-600">Truck type: {equipment}</p>
            <label className="mt-4 block text-xs font-bold uppercase tracking-wide text-ink-700" htmlFor="freight-commodity">
              Commodity
            </label>
            <select
              id="freight-commodity"
              value={commodity}
              onChange={(event) => {
                const next = event.target.value;
                setCommodity(next);
                if (next !== 'Trees') setTreeTarp(false);
              }}
              className="mt-1 w-full rounded-xl border border-gray-300 px-3 py-2 text-sm"
            >
              {FREIGHT_COMMODITIES.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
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
            <div className="mt-4 max-h-[60vh] space-y-3 overflow-y-auto">
              {pickupRows.map((row, index) => {
                const quoteNumber = pickupRows
                  .slice(0, index + 1)
                  .filter((item) => item.included && item.address.trim()).length;
                return (
                  <div key={row.id} className="rounded-xl border border-gray-200 px-3 py-2">
                    <div className="mb-2 flex items-center justify-between gap-2">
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
                disabled={busy}
                onClick={confirmQuotes}
                className="rounded-xl bg-ink-700 px-3 py-2 text-sm font-bold text-white disabled:opacity-50"
              >
                Get quotes
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    </div>
    )}
    </>
  );
};
