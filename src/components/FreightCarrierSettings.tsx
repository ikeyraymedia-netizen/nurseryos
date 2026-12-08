import { useEffect, useState } from 'react';
import { auth } from '../firebase';
import { freightCarrierDrafts, FreightCarrierContact } from '../lib/freightQuote';
import { useT } from '../lib/i18n';

async function authHeaders(): Promise<HeadersInit> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in required.');
  const token = await user.getIdToken();
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

export function FreightCarrierSettings({ tenantId }: { tenantId: string }) {
  const t = useT();
  const [rows, setRows] = useState<FreightCarrierContact[]>([{ name: '', email: '' }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  useEffect(() => {
    let stop = false;
    (async () => {
      try {
        const res = await fetch(`/api/freight/carriers?tenantId=${encodeURIComponent(tenantId)}`, {
          headers: await authHeaders()
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || t('teamExtra.carrierEmailsFailed'));
        if (stop) return;
        const carriers = Array.isArray(data.carriers) ? data.carriers : [];
        setRows(carriers.length ? carriers : [{ name: '', email: '' }]);
      } catch (err) {
        if (!stop) setError(err instanceof Error ? err.message : t('teamExtra.carrierEmailsFailed'));
      }
    })();
    return () => {
      stop = true;
    };
  }, [tenantId]);

  const save = async () => {
    const parsed = freightCarrierDrafts(rows);
    if ('error' in parsed) {
      setError(parsed.error);
      setSaved('');
      return;
    }
    setBusy(true);
    setError('');
    setSaved('');
    try {
      const res = await fetch('/api/freight/carriers', {
        method: 'PUT',
        headers: await authHeaders(),
        body: JSON.stringify({ tenantId, carriers: parsed.carriers })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || t('teamExtra.carrierEmailsFailed'));
      const carriers = Array.isArray(data.carriers) ? data.carriers : [];
      setRows(carriers.length ? carriers : [{ name: '', email: '' }]);
      setSaved(t('teamExtra.carrierEmailsSaved'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('teamExtra.carrierEmailsFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-slate-200 bg-white px-3 py-3">
      <p className="text-xs font-bold uppercase text-slate-500">{t('teamExtra.carrierEmailsTitle')}</p>
      <p className="text-[11px] text-gray-500 mt-0.5 mb-2 leading-relaxed">{t('teamExtra.carrierEmailsHint')}</p>
      <div className="space-y-2">
        {rows.map((row, index) => (
          <div key={index} className="grid grid-cols-1 sm:grid-cols-[1fr_1.2fr_auto] gap-1.5">
            <input
              type="text"
              value={row.name}
              onChange={(event) =>
                setRows((current) =>
                  current.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, name: event.target.value } : item
                  )
                )
              }
              placeholder={t('teamExtra.carrierEmailsName')}
              className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
            />
            <input
              type="email"
              value={row.email}
              onChange={(event) =>
                setRows((current) =>
                  current.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, email: event.target.value } : item
                  )
                )
              }
              placeholder={t('teamExtra.carrierEmailsEmail')}
              className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
            />
            <button
              type="button"
              onClick={() =>
                setRows((current) =>
                  current.length === 1
                    ? [{ name: '', email: '' }]
                    : current.filter((_, itemIndex) => itemIndex !== index)
                )
              }
              className="rounded-lg border border-slate-200 px-2 py-1.5 text-[11px] font-bold text-slate-600"
            >
              {t('teamExtra.carrierEmailsRemove')}
            </button>
          </div>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setRows((current) => [...current, { name: '', email: '' }])}
          className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] font-semibold text-slate-700"
        >
          {t('teamExtra.carrierEmailsAdd')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void save()}
          className="rounded-lg bg-ink-800 px-3 py-1.5 text-[11px] font-bold text-white disabled:opacity-50"
        >
          {busy ? t('teamExtra.carrierEmailsSaving') : t('teamExtra.carrierEmailsSave')}
        </button>
      </div>
      {error && <p className="mt-2 text-[11px] text-red-700">{error}</p>}
      {saved && <p className="mt-2 text-[11px] font-semibold text-ink-800">{saved}</p>}
    </div>
  );
}
