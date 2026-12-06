import { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useT } from '../lib/i18n';
import { listRestoreBin, restoreBinItem, RestoreBinItem } from '../lib/restoreBin';

function isPermissionDenied(err: unknown): boolean {
  const code = String((err as { code?: string })?.code || '');
  return code === 'permission-denied' || code.endsWith('/permission-denied');
}

function itemTitle(item: RestoreBinItem, t: (key: string, vars?: Record<string, string | number>) => string) {
  if (item.kind === 'order') {
    const number = String(item.payload.orderNumber || '').trim();
    return number
      ? t('teamExtra.restoreBinOrderNumber', { number })
      : t('teamExtra.restoreBinOrder');
  }
  const type = String(item.payload.type || 'invoice');
  const number = String(item.payload.documentNumber || '').trim();
  const name =
    type === 'estimate'
      ? t('teamExtra.restoreBinEstimate')
      : type === 'credit_memo'
        ? t('teamExtra.restoreBinCredit')
        : t('teamExtra.restoreBinInvoice');
  return number ? `${name} ${number}` : name;
}

function daysLeft(purgeAfter: string): number {
  const ms = Date.parse(purgeAfter) - Date.now();
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.ceil(ms / (24 * 60 * 60 * 1000)));
}

export function RestoreBinPanel({ tenantId }: { tenantId: string }) {
  const t = useT();
  const [items, setItems] = useState<RestoreBinItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      setItems(await listRestoreBin(tenantId));
    } catch (err) {
      setItems([]);
      setError(
        isPermissionDenied(err)
          ? t('teamExtra.restoreBinUnavailable')
          : t('teamExtra.restoreBinLoadFailed')
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // tenantId is the only input; load closes over the current one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  async function restore(item: RestoreBinItem) {
    setBusyId(item.id);
    setError(null);
    setNotice(null);
    try {
      await restoreBinItem(tenantId, item);
      setNotice(t('teamExtra.restoreBinRestored', { label: itemTitle(item, t) }));
      setItems((current) => current.filter((row) => row.id !== item.id));
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('teamExtra.restoreBinFailed'));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-[11px] text-gray-600 leading-relaxed">{t('teamExtra.restoreBinIntro')}</p>
      {error && <p className="text-xs text-red-600">{error}</p>}
      {notice && <p className="text-xs text-ink-800 font-semibold">{notice}</p>}
      {loading && <p className="text-xs text-gray-500">{t('teamExtra.restoreBinLoading')}</p>}
      {!loading && !error && items.length === 0 && (
        <p className="text-xs text-gray-500 rounded-xl border border-slate-200 bg-slate-50 px-3 py-3">
          {t('teamExtra.restoreBinEmpty')}
        </p>
      )}
      {items.map((item) => {
        const when = new Date(item.deletedAt);
        const until = new Date(item.purgeAfter);
        const who = item.deletedByEmail || t('teamExtra.restoreBinSomeone');
        return (
          <div key={item.id} className="rounded-xl border border-slate-200 bg-white px-3 py-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-bold text-gray-900">{itemTitle(item, t)}</p>
                {item.customerName && (
                  <p className="text-[11px] text-gray-700 mt-0.5">{item.customerName}</p>
                )}
                {item.detail && <p className="text-[11px] text-gray-500 mt-0.5">{item.detail}</p>}
                <p className="text-[11px] text-gray-500 mt-1">
                  {t('teamExtra.restoreBinDeletedBy', {
                    when: Number.isNaN(when.getTime()) ? item.deletedAt : when.toLocaleString(),
                    name: who
                  })}
                </p>
                <p className="text-[11px] text-gray-500">
                  {t('teamExtra.restoreBinDays', { n: daysLeft(item.purgeAfter) })}
                  {Number.isNaN(until.getTime()) ? '' : ` · ${until.toLocaleDateString()}`}
                </p>
              </div>
              <button
                type="button"
                disabled={busyId === item.id}
                onClick={() => void restore(item)}
                className="inline-flex items-center gap-1 shrink-0 rounded-lg bg-ink-700 hover:bg-ink-800 disabled:opacity-60 text-white px-2.5 py-1.5 text-[11px] font-bold"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t('teamExtra.restoreBinRestore')}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
