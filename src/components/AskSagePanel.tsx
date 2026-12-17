import { FormEvent, useEffect, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import { Customer, CustomerDocument, CustomerOrder, InventoryPlant, Truck, VendorBill, ContainerWeight } from '../types';
import { AppPermissions } from '../lib/permissions';
import { useT } from '../lib/i18n';
import { authJsonHeaders } from '../lib/apiAuth';
import { subscribeToInventory } from '../lib/inventory';
import { subscribeToDocuments } from '../lib/documents';
import { subscribeToVendorBills } from '../lib/purchasing';
import { subscribeToWeights } from '../lib/db';
import { toDateKey } from '../lib/dates';
import { buildReportLedger } from './ReportsWorkspace';
import { InvoiceAnswerText } from './InvoiceAnswerText';

interface AskSagePanelProps {
  orders: CustomerOrder[];
  trucks: Truck[];
  customers: Customer[];
  permissions: AppPermissions;
  nurseryName: string;
  tenantId: string;
  screen?: string;
  onClose: () => void;
  onOpenInvoice?: (documentId: string) => void;
  onOpenOrder?: (orderId: string) => void;
}

export function AskSagePanel({
  orders,
  trucks,
  customers,
  permissions,
  nurseryName,
  tenantId,
  screen,
  onClose,
  onOpenInvoice,
  onOpenOrder
}: AskSagePanelProps) {
  const t = useT();
  const canSeeSales = permissions.canViewReports || permissions.canViewInvoices;
  const canAskRecords =
    permissions.canViewOrders ||
    permissions.canViewTrucks ||
    permissions.canViewInventory ||
    permissions.canViewInvoices ||
    permissions.canViewPurchasingDesk;
  const [inventory, setInventory] = useState<InventoryPlant[]>([]);
  const [documents, setDocuments] = useState<CustomerDocument[]>([]);
  const [vendorBills, setVendorBills] = useState<VendorBill[]>([]);
  const [containerWeights, setContainerWeights] = useState<ContainerWeight[]>([]);
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState<Array<{ role: 'user' | 'assistant'; content: string }>>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!permissions.canViewInventory) return;
    return subscribeToInventory(setInventory);
  }, [permissions.canViewInventory]);

  useEffect(() => subscribeToWeights(setContainerWeights), []);

  useEffect(() => {
    if (!permissions.canViewPurchasingDesk) return;
    return subscribeToVendorBills(setVendorBills);
  }, [permissions.canViewPurchasingDesk]);

  useEffect(() => {
    if (!permissions.canViewInvoices) return;
    return subscribeToDocuments(setDocuments);
  }, [permissions.canViewInvoices]);

  const suggestions = [
    ...(permissions.canViewTrucks ? [t('sage.suggestTruck')] : []),
    ...(permissions.canViewInvoices
      ? [t('sage.suggestInvoice'), t('sage.suggestInvoicePaid')]
      : []),
    ...(permissions.canViewPurchasingDesk ? [t('sage.suggestBill')] : []),
    ...(permissions.canViewTrucks || permissions.canViewOrders ? [t('sage.suggestLoading')] : []),
    ...(canSeeSales ? [t('sage.suggestSales')] : [])
  ];

  async function ask(promptText: string) {
    const trimmed = promptText.trim();
    if (!trimmed || loading) return;
    const history = messages;
    setLoading(true);
    setError('');
    setMessages((prev) => [...prev, { role: 'user', content: trimmed }]);
    setQuestion('');
    try {
      const ledger = canAskRecords
        ? buildReportLedger({
            orders: permissions.canViewOrders || permissions.canViewTrucks ? orders : [],
            trucks: permissions.canViewTrucks ? trucks : [],
            customers: permissions.canViewCustomers ? customers : [],
            inventory: permissions.canViewInventory ? inventory : [],
            documents: permissions.canViewInvoices ? documents : [],
            vendorBills: permissions.canViewPurchasingDesk ? vendorBills : null,
            containerWeights
          })
        : undefined;
      const response = await fetch('/api/run-report', {
        method: 'POST',
        headers: await authJsonHeaders(),
        body: JSON.stringify({
          sage: true,
          question: trimmed,
          nurseryName,
          tenantId,
          screen: screen || '',
          today: toDateKey(new Date()),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          history,
          ...(ledger
            ? {
                data: {
                  summary: {
                    orders: orders.length,
                    trucks: trucks.length,
                    inventory: inventory.length
                  }
                },
                ledger
              }
            : {})
        })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = typeof result.error === 'string' ? result.error : '';
        throw new Error(message && !message.startsWith('{') ? message : t('sage.failed'));
      }
      setMessages((prev) => [...prev, { role: 'assistant', content: result.report || t('sage.failed') }]);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('sage.failed'));
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (last?.role === 'user' && last.content === trimmed) return prev.slice(0, -1);
        return prev;
      });
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    void ask(question);
  }

  return (
    <div className="fixed inset-0 z-[90] flex items-end justify-center bg-slate-950/40 p-3 sm:items-center">
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
        <div className="flex items-start justify-between gap-3 bg-ink-950 px-4 py-3 text-white">
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 text-sm font-black">
              <Sparkles className="h-4 w-4 text-emerald-300" />
              {t('sage.title')}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-ink-200">
              {canSeeSales ? t('sage.subtitle') : t('sage.subtitleLimited')}
            </p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-1 text-white/80 hover:bg-white/10" aria-label={t('sage.close')}>
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
          {messages.length === 0 && (
            <div className="flex flex-wrap gap-2">
              {suggestions.map((item) => (
                <button
                  key={item}
                  type="button"
                  disabled={loading}
                  onClick={() => void ask(item)}
                  className="rounded-full border border-ink-200 bg-ink-50 px-3 py-1.5 text-left text-xs font-semibold text-ink-900 disabled:opacity-50"
                >
                  {item}
                </button>
              ))}
            </div>
          )}
          {messages.map((message, index) => (
            <p
              key={`${message.role}-${index}`}
              className={`whitespace-pre-wrap rounded-xl px-3 py-2 text-sm leading-relaxed ${
                message.role === 'user' ? 'bg-ink-50 text-ink-950' : 'bg-slate-50 text-slate-800'
              }`}
            >
              {message.role === 'assistant' ? (
                <InvoiceAnswerText
                  text={message.content}
                  documents={documents.map((doc) => ({
                    id: doc.id,
                    number: doc.documentNumber
                  }))}
                  onOpenInvoice={onOpenInvoice}
                  onOpenOrder={onOpenOrder}
                />
              ) : (
                message.content
              )}
            </p>
          ))}
          {loading && <p className="text-xs font-semibold text-ink-700">{t('sage.thinking')}</p>}
          {error && <p className="text-xs font-semibold text-red-700">{error}</p>}
        </div>
        <form onSubmit={handleSubmit} className="flex gap-2 border-t border-slate-200 p-3">
          <input
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder={t('sage.placeholder')}
            className="min-w-0 flex-1 rounded-xl border border-slate-200 px-3 py-2 text-sm"
          />
          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setMessages([]);
                setError('');
              }}
              className="rounded-xl px-2 text-xs font-bold text-slate-500"
            >
              {t('sage.newChat')}
            </button>
          )}
          <button
            type="submit"
            disabled={loading || !question.trim()}
            className="rounded-xl bg-ink-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
          >
            {t('sage.ask')}
          </button>
        </form>
      </div>
    </div>
  );
}
