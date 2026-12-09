import { useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useT } from '../lib/i18n';
import { fetchMelioPayments } from '../lib/melio';
import {
  MelioTransaction,
  melioTransactionsFromBills,
  mergeMelioTransactions
} from '../lib/melioTransactions';
import { VendorBill } from '../types';

function money(amount: number): string {
  return amount.toLocaleString(undefined, { style: 'currency', currency: 'USD' });
}

function dayLabel(value: string): string {
  const day = value.slice(0, 10);
  const parsed =
    /^\d{4}-\d{2}-\d{2}$/.test(day) && value.length === 10
      ? new Date(`${day}T12:00:00`)
      : new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString();
}

function statusClass(status: string): string {
  if (status === 'completed' || status === 'paid') return 'bg-emerald-100 text-emerald-800';
  if (status === 'failed') return 'bg-rose-100 text-rose-800';
  if (status === 'canceled' || status === 'cancelled') return 'bg-slate-100 text-slate-600';
  return 'bg-sky-100 text-sky-900';
}

export function MelioTransactionsPanel({
  tenantId,
  bills,
  search
}: {
  tenantId: string;
  bills: VendorBill[];
  search: string;
}) {
  const t = useT();
  const [apiRows, setApiRows] = useState<MelioTransaction[]>([]);
  const [connected, setConnected] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    setBusy(true);
    try {
      const result = await fetchMelioPayments(tenantId);
      setApiRows(result.payments);
      setConnected(result.connected);
      setLoadError(result.error || null);
    } catch (err: any) {
      setApiRows([]);
      setLoadError(err?.message || t('purchasing.melioLoadFailed'));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const merged = mergeMelioTransactions(apiRows, melioTransactionsFromBills(bills));
    if (!q) return merged;
    return merged.filter((row) => {
      const billText = row.bills
        .map((bill) => `${bill.billNumber} ${bill.vendorInvoiceNumber || ''}`)
        .join(' ');
      return `${row.vendorName} ${row.status} ${row.note} ${row.failure} ${billText} ${row.amount}`
        .toLowerCase()
        .includes(q);
    });
  }, [apiRows, bills, search]);

  function statusLabel(status: string): string {
    if (status === 'scheduled') return t('purchasing.melioStatusScheduled');
    if (status === 'in-progress' || status === 'in_progress' || status === 'payment_pending') {
      return t('purchasing.melioStatusProgress');
    }
    if (status === 'completed' || status === 'paid') return t('purchasing.melioStatusCompleted');
    if (status === 'failed') return t('purchasing.melioStatusFailed');
    if (status === 'canceled' || status === 'cancelled') return t('purchasing.melioStatusCanceled');
    return status;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-black text-slate-900">{t('purchasing.melioTitle')}</p>
          <p className="text-[11px] text-slate-500 mt-0.5">{t('purchasing.melioHint')}</p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void load()}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-indigo-200 bg-white text-indigo-900 text-xs font-bold disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
          {t('purchasing.melioRefresh')}
        </button>
      </div>

      {!connected && (
        <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
          {t('purchasing.melioNotConnected')}
        </p>
      )}
      {loadError && (
        <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
          {t('purchasing.melioLoadFailed')}
        </p>
      )}

      {rows.length === 0 ? (
        <p className="text-xs text-slate-500 py-8 text-center">{t('purchasing.melioEmpty')}</p>
      ) : (
        <div className="space-y-2">
          {rows.map((row) => (
            <div key={row.id} className="rounded-xl border border-slate-200 bg-white px-3 py-2.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-bold text-gray-900">
                    {row.vendorName || row.note || t('purchasing.melioTitle')}
                    <span className="font-semibold text-gray-500"> · {money(row.amount)}</span>
                  </p>
                  <p className="text-[11px] text-gray-600 mt-0.5">
                    {row.createdAt ? dayLabel(row.createdAt) : ''}
                    {row.bills.length
                      ? ` · ${row.bills
                          .map((bill) =>
                            bill.vendorInvoiceNumber
                              ? `${bill.billNumber} · Inv ${bill.vendorInvoiceNumber}`
                              : bill.billNumber
                          )
                          .join(', ')}`
                      : ''}
                    {row.fee > 0.009 ? ` · ${t('purchasing.melioListFee', { amount: money(row.fee) })}` : ''}
                  </p>
                  {(row.deductionDate || row.deliveryDate) && (
                    <p className="text-[11px] text-gray-500 mt-0.5">
                      {row.deductionDate
                        ? t('purchasing.melioDeducted', { date: dayLabel(row.deductionDate) })
                        : ''}
                      {row.deductionDate && row.deliveryDate ? ' · ' : ''}
                      {row.deliveryDate
                        ? t('purchasing.melioDelivers', { date: dayLabel(row.deliveryDate) })
                        : ''}
                    </p>
                  )}
                  {row.failure && (
                    <p className="text-[11px] font-bold text-rose-700 mt-0.5">{row.failure}</p>
                  )}
                </div>
                <span
                  className={`shrink-0 text-[10px] font-bold px-2 py-1 rounded-full uppercase ${statusClass(row.status)}`}
                >
                  {statusLabel(row.status)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
