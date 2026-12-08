import { useEffect, useMemo, useState } from 'react';
import { Receipt, X } from 'lucide-react';
import { VendorBill } from '../types';
import { useT } from '../lib/i18n';
import { billAmountPaid } from '../lib/manualPayment';
import { distributePaymentTotal, roundPaymentMoney } from '../lib/vendorPayment';
import { formatPaymentRecord } from './MarkPaidModal';

const money = (n: number) =>
  `$${(Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Bills paid together share the same method + reference (e.g. check number). */
export function billsInSamePayment(bill: VendorBill, bills: VendorBill[]): VendorBill[] {
  const ref = (bill.paymentReference || '').trim().toLowerCase();
  if (!ref) return [bill];
  return bills
    .filter(
      (b) =>
        b.status !== 'payment_pending' &&
        b.paymentMethod === bill.paymentMethod &&
        (b.paymentReference || '').trim().toLowerCase() === ref &&
        (b.status === 'paid' || billAmountPaid(b) > 0.009)
    )
    .sort(
      (a, b) =>
        (a.billDate || '').localeCompare(b.billDate || '') || a.billNumber.localeCompare(b.billNumber)
    );
}

function paymentIsElectronic(bills: VendorBill[]): boolean {
  return bills.some((bill) => Boolean(bill.melioPaymentId || bill.stripeOutboundPaymentId));
}

interface CheckPaymentModalProps {
  bill: VendorBill;
  bills: VendorBill[];
  onClose: () => void;
  onOpenBill?: (bill: VendorBill) => void;
  canEdit?: boolean;
  busy?: boolean;
  onSave?: (amounts: Array<{ billId: string; amount: number }>) => Promise<void>;
}

export function CheckPaymentModal({
  bill,
  bills,
  onClose,
  onOpenBill,
  canEdit,
  busy,
  onSave
}: CheckPaymentModalProps) {
  const t = useT();
  const included = useMemo(() => billsInSamePayment(bill, bills), [bill, bills]);
  const electronic = paymentIsElectronic(included);
  const editable = Boolean(canEdit && onSave && !electronic);
  const [amounts, setAmounts] = useState<Record<string, string>>(() =>
    Object.fromEntries(included.map((row) => [row.id, billAmountPaid(row).toFixed(2)]))
  );
  const [totalText, setTotalText] = useState(() =>
    included.reduce((sum, row) => sum + billAmountPaid(row), 0).toFixed(2)
  );
  const [error, setError] = useState<string | null>(null);
  const paidTotal = roundPaymentMoney(
    included.reduce((sum, row) => sum + (Number(amounts[row.id]) || 0), 0)
  );
  const vendorNames = [...new Set(included.map((b) => b.vendorName).filter(Boolean))];
  const paidDates = [
    ...new Set(
      included.map((b) => (b.paidAt ? new Date(b.paidAt).toLocaleDateString() : '')).filter(Boolean)
    )
  ];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function lineAmounts(): number[] {
    return included.map((row) => Number(amounts[row.id]) || 0);
  }

  function setLine(id: string, value: string) {
    const next = { ...amounts, [id]: value };
    setAmounts(next);
    const sum = included.reduce((acc, row) => acc + (Number(next[row.id]) || 0), 0);
    setTotalText(roundPaymentMoney(sum).toFixed(2));
  }

  function applyTotal(value: string) {
    setTotalText(value);
    const distributed = distributePaymentTotal(lineAmounts(), Number(value) || 0);
    setAmounts(
      Object.fromEntries(included.map((row, index) => [row.id, distributed[index].toFixed(2)]))
    );
  }

  async function save(next: Array<{ billId: string; amount: number }>) {
    if (!onSave) return;
    setError(null);
    try {
      await onSave(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('reports.runFailed'));
    }
  }

  return (
    <div
      className="fixed inset-0 z-[80] bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 bg-ink-950 text-white flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-black tracking-tight flex items-center gap-2">
              <Receipt className="h-4 w-4 text-emerald-300 shrink-0" />
              {formatPaymentRecord(t, bill.paymentMethod, bill.paymentReference)}
            </h3>
            <p className="text-[11px] text-slate-300 mt-1">
              {[vendorNames.join(', '), paidDates.join(', ')].filter(Boolean).join(' · ')}
            </p>
            <p className="text-xs font-bold text-emerald-300 mt-1.5">
              {t('purchasing.checkPaymentSummary', { n: included.length, total: money(paidTotal) })}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-white/10 text-slate-300"
            aria-label={t('common.close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {electronic && (
          <p className="px-4 py-2 text-xs font-semibold text-amber-900 bg-amber-50 border-b border-amber-100">
            {t('purchasing.checkPaymentElectronic')}
          </p>
        )}

        <div className="overflow-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2 text-left">{t('purchasing.checkPaymentBill')}</th>
                <th className="px-2 py-2 text-left">{t('purchasing.checkPaymentVendorInvoice')}</th>
                <th className="px-2 py-2 text-right">{t('purchasing.checkPaymentBillTotal')}</th>
                <th className="px-4 py-2 text-right">{t('purchasing.checkPaymentPaid')}</th>
              </tr>
            </thead>
            <tbody>
              {included.map((b) => (
                <tr key={b.id} className="border-t border-slate-100">
                  <td className="px-4 py-2 font-semibold text-slate-900">
                    {onOpenBill ? (
                      <button
                        type="button"
                        onClick={() => onOpenBill(b)}
                        className="text-left hover:underline"
                      >
                        {b.billNumber}
                      </button>
                    ) : (
                      b.billNumber
                    )}
                    {vendorNames.length > 1 && (
                      <span className="block text-[11px] font-normal text-slate-500">{b.vendorName}</span>
                    )}
                  </td>
                  <td className="px-2 py-2 text-slate-700">{b.vendorInvoiceNumber || '—'}</td>
                  <td className="px-2 py-2 text-right font-mono text-slate-600">{money(b.grandTotal || 0)}</td>
                  <td className="px-4 py-2 text-right">
                    {editable ? (
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={amounts[b.id] ?? ''}
                        disabled={busy}
                        onChange={(e) => setLine(b.id, e.target.value)}
                        className="w-24 px-2 py-1 border border-gray-200 rounded-lg text-right font-mono text-sm"
                        aria-label={`${t('purchasing.checkPaymentPaid')} ${b.billNumber}`}
                      />
                    ) : (
                      <span className="font-mono">{money(billAmountPaid(b))}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-slate-200 font-bold">
                <td className="px-4 py-2" colSpan={3}>
                  {t('purchasing.checkPaymentTotal')}
                </td>
                <td className="px-4 py-2 text-right">
                  {editable ? (
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={totalText}
                      disabled={busy}
                      onChange={(e) => applyTotal(e.target.value)}
                      className="w-24 px-2 py-1 border border-gray-200 rounded-lg text-right font-mono text-sm"
                      aria-label={t('purchasing.checkPaymentTotal')}
                    />
                  ) : (
                    <span className="font-mono">{money(paidTotal)}</span>
                  )}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>

        {error && <p className="px-4 py-2 text-xs font-semibold text-rose-700">{error}</p>}

        {editable && (
          <div className="px-4 py-3 border-t border-slate-100 flex items-center justify-between gap-2 bg-slate-50">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!window.confirm(t('purchasing.checkPaymentVoidConfirm'))) return;
                void save(included.map((row) => ({ billId: row.id, amount: 0 })));
              }}
              className="px-3 py-2 rounded-lg border border-rose-200 bg-white text-xs font-bold text-rose-800 disabled:opacity-50"
            >
              {t('purchasing.checkPaymentVoid')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void save(
                  included.map((row) => ({
                    billId: row.id,
                    amount: roundPaymentMoney(Math.max(0, Number(amounts[row.id]) || 0))
                  }))
                )
              }
              className="px-3 py-2 rounded-lg bg-ink-700 text-white text-xs font-bold disabled:opacity-50"
            >
              {t('purchasing.checkPaymentSave')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
