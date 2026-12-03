import { FormEvent, useEffect, useState } from 'react';
import { Plus, Trash2, Truck } from 'lucide-react';
import { useT } from '../lib/i18n';
import {
  addTruckType,
  parseTruckCapacity,
  removeTruckType,
  saveTruckTypes,
  setTruckTypeCapacity,
  subscribeToTruckTypes,
  truckTypeNameError,
  type TruckTypeEntry
} from '../lib/truckTypes';

export function TruckTypesPanel({ tenantId }: { tenantId: string }) {
  const t = useT();
  const [types, setTypes] = useState<TruckTypeEntry[]>([]);
  const [saved, setSaved] = useState(true);
  const [draft, setDraft] = useState('');
  const [draftWeight, setDraftWeight] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    return subscribeToTruckTypes(tenantId, (list) => {
      setTypes(list.types);
      setSaved(list.saved);
    });
  }, [tenantId]);

  const persist = async (next: TruckTypeEntry[]) => {
    if (next.length === 0) {
      setError(t('teamExtra.truckTypeKeepOne'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await saveTruckTypes(tenantId, next);
      setDraft('');
      setDraftWeight('');
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
      setError(
        code.includes('permission')
          ? t('teamExtra.truckTypeSaveFailed')
          : err instanceof Error
            ? err.message
            : t('teamExtra.truckTypeSaveFailed')
      );
    } finally {
      setBusy(false);
    }
  };

  const addType = (event: FormEvent) => {
    event.preventDefault();
    const problem = truckTypeNameError(types, draft);
    if (problem === 'empty') {
      setError(t('teamExtra.truckTypeRequired'));
      return;
    }
    if (problem === 'directShip') {
      setError(t('teamExtra.truckTypeDirectShip'));
      return;
    }
    if (problem === 'duplicate') {
      setError(t('teamExtra.truckTypeDuplicate'));
      return;
    }
    if (parseTruckCapacity(draftWeight) == null) {
      setError(draftWeight.trim() ? t('teamExtra.truckTypeWeightInvalid') : t('teamExtra.truckTypeWeightRequired'));
      return;
    }
    void persist(addTruckType(types, draft, draftWeight));
  };

  const changeWeight = (name: string, raw: string, current: number) => {
    if (raw.trim() === String(current)) return;
    if (parseTruckCapacity(raw) == null) {
      setError(t('teamExtra.truckTypeWeightInvalid'));
      return;
    }
    void persist(setTruckTypeCapacity(types, name, raw));
  };

  return (
    <div className="rounded-xl border border-slate-200 bg-white px-3 py-3">
      <p className="text-xs font-bold uppercase text-slate-500">{t('teamExtra.truckTypes')}</p>
      <p className="text-[11px] text-gray-500 mt-0.5 mb-2 leading-relaxed">
        {t('teamExtra.truckTypesHint')}
      </p>
      {!saved && (
        <p className="text-[11px] text-slate-500 mb-2">{t('teamExtra.truckTypesStarting')}</p>
      )}
      <form onSubmit={addType} className="flex gap-2">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={t('teamExtra.truckTypePlaceholder')}
          className="min-w-0 flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm text-gray-900 placeholder:text-slate-400 focus:border-ink-500 focus:outline-none"
        />
        <input
          value={draftWeight}
          onChange={(e) => setDraftWeight(e.target.value)}
          inputMode="numeric"
          placeholder={t('teamExtra.truckTypeWeightPlaceholder')}
          aria-label={t('teamExtra.truckTypeWeight')}
          className="w-24 rounded-lg border border-slate-200 px-2 py-2 text-sm text-gray-900 placeholder:text-slate-400 focus:border-ink-500 focus:outline-none"
        />
        <button
          type="submit"
          disabled={busy}
          className="inline-flex items-center gap-1 rounded-lg bg-ink-800 hover:bg-ink-900 disabled:opacity-50 px-3 py-2 text-[11px] font-bold text-white"
        >
          <Plus className="h-3.5 w-3.5" />
          {t('teamExtra.truckTypeAdd')}
        </button>
      </form>
      {error && <p className="mt-2 text-[11px] font-semibold text-rose-700">{error}</p>}
      <ul className="mt-3 space-y-1.5">
        {types.map((type) => (
          <li
            key={type.name}
            className="flex items-center justify-between gap-2 rounded-lg border border-slate-100 bg-slate-50 px-2.5 py-1.5"
          >
            <span className="inline-flex items-center gap-1.5 min-w-0 text-sm font-semibold text-slate-800">
              <Truck className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              <span className="truncate">{type.name}</span>
            </span>
            <span className="inline-flex items-center gap-1 shrink-0">
              <input
                key={`${type.name}-${type.capacityLbs}`}
                defaultValue={type.capacityLbs}
                inputMode="numeric"
                aria-label={`${type.name} ${t('teamExtra.truckTypeWeight')}`}
                disabled={busy}
                onBlur={(e) => changeWeight(type.name, e.target.value, type.capacityLbs)}
                className="w-20 rounded-md border border-slate-200 bg-white px-2 py-1 text-right text-xs font-semibold text-slate-800 focus:border-ink-500 focus:outline-none"
              />
              <span className="text-[10px] font-bold uppercase text-slate-400">lb</span>
              <button
                type="button"
                disabled={busy || types.length <= 1}
                onClick={() => void persist(removeTruckType(types, type.name))}
                className="inline-flex items-center gap-1 text-[11px] font-bold text-rose-700 disabled:opacity-30"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {t('teamExtra.truckTypeRemove')}
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
