import { useEffect, useMemo, useRef, useState } from 'react';
import { loadConnectAndInitialize, type StripeConnectInstance } from '@stripe/connect-js';
import {
  ConnectAccountManagement,
  ConnectAccountOnboarding,
  ConnectBalances,
  ConnectComponentsProvider,
  ConnectDisputesList,
  ConnectDocuments,
  ConnectNotificationBanner,
  ConnectPaymentMethodSettings,
  ConnectPayments,
  ConnectPayouts
} from '@stripe/react-connect-js';
import { useLocale, useT } from '../lib/i18n';
import { createStripeDashboardSession, fetchStripeStatus } from '../lib/stripe';

type Section = 'payments' | 'disputes' | 'balance' | 'payouts' | 'account' | 'methods' | 'documents';

export function StripeDashboard({
  tenantId,
  embedded = false
}: {
  tenantId: string;
  /** Hide the page title when a parent screen already names this section. */
  embedded?: boolean;
}) {
  const t = useT();
  const { locale } = useLocale();
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [message, setMessage] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [detailsSubmitted, setDetailsSubmitted] = useState(false);
  const [publishableKey, setPublishableKey] = useState<string | null>(null);
  const [sections, setSections] = useState({ disputes: false, methods: false });
  const [section, setSection] = useState<Section>('payments');
  const pendingSecret = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPhase('loading');
    setPublishableKey(null);
    pendingSecret.current = null;
    void (async () => {
      try {
        const status = await fetchStripeStatus(tenantId);
        if (cancelled) return;
        if (!status.configured) {
          setConnected(false);
          setPhase('error');
          setMessage(t('stripeDash.notConfigured'));
          return;
        }
        if (!status.connected) {
          setConnected(false);
          setPhase('ready');
          return;
        }
        const session = await createStripeDashboardSession(tenantId);
        if (cancelled) return;
        pendingSecret.current = session.clientSecret;
        setPublishableKey(session.publishableKey);
        setSections(session.sections);
        setConnected(true);
        setDetailsSubmitted(Boolean(status.detailsSubmitted));
        setPhase('ready');
      } catch (err) {
        if (cancelled) return;
        setPhase('error');
        setMessage(err instanceof Error ? err.message : t('stripeDash.loadFailed'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tenantId, t]);

  const connectInstance = useMemo(() => {
    if (!publishableKey) return null;
    return loadConnectAndInitialize({
      publishableKey,
      fetchClientSecret: async () => {
        const queued = pendingSecret.current;
        if (queued) {
          pendingSecret.current = null;
          return queued;
        }
        const session = await createStripeDashboardSession(tenantId);
        return session.clientSecret;
      },
      locale: locale === 'es' ? 'es' : 'en',
      appearance: {
        overlays: 'dialog',
        variables: {
          colorPrimary: '#0e7490',
          buttonPrimaryColorBackground: '#0e7490',
          buttonPrimaryColorText: '#ffffff',
          colorBackground: '#ffffff',
          colorText: '#0f172a',
          colorSecondaryText: '#475569',
          borderRadius: '12px',
          fontFamily: 'ui-sans-serif, system-ui, sans-serif'
        }
      }
    });
  }, [publishableKey, tenantId, locale]);

  const tabs: { id: Section; label: string }[] = [
    { id: 'payments', label: t('stripeDash.payments') },
    ...(sections.disputes ? [{ id: 'disputes' as const, label: t('stripeDash.disputes') }] : []),
    { id: 'balance', label: t('stripeDash.balance') },
    { id: 'payouts', label: t('stripeDash.payouts') },
    { id: 'account', label: t('stripeDash.account') },
    ...(sections.methods ? [{ id: 'methods' as const, label: t('stripeDash.methods') }] : []),
    { id: 'documents', label: t('stripeDash.documents') }
  ];

  return (
    <div className="space-y-4">
      {!embedded && (
        <div>
          <h2 className="text-lg font-black text-slate-900">{t('stripeDash.title')}</h2>
          <p className="text-sm text-slate-600 mt-1 leading-relaxed max-w-3xl">{t('stripeDash.intro')}</p>
        </div>
      )}

      {phase === 'loading' && (
        <p className="text-sm text-slate-500 bg-white rounded-2xl border border-slate-200 px-4 py-8">
          {t('stripeDash.loading')}
        </p>
      )}

      {phase === 'error' && (
        <p className="text-sm text-red-700 bg-white rounded-2xl border border-red-100 px-4 py-4 leading-relaxed">
          {message || t('stripeDash.loadFailed')}
        </p>
      )}

      {phase === 'ready' && !connected && (
        <p className="text-sm text-slate-700 bg-white rounded-2xl border border-slate-200 px-4 py-4 leading-relaxed">
          {t('stripeDash.notConnected')}
        </p>
      )}

      {phase === 'ready' && connected && connectInstance && (
        <StripeEmbedded
          instance={connectInstance}
          tabs={tabs}
          section={section}
          onSection={setSection}
          detailsSubmitted={detailsSubmitted}
          finishSetup={t('stripeDash.finishSetup')}
        />
      )}
    </div>
  );
}

function StripeEmbedded({
  instance,
  tabs,
  section,
  onSection,
  detailsSubmitted,
  finishSetup
}: {
  instance: StripeConnectInstance;
  tabs: { id: Section; label: string }[];
  section: Section;
  onSection: (section: Section) => void;
  detailsSubmitted: boolean;
  finishSetup: string;
}) {
  return (
    <ConnectComponentsProvider connectInstance={instance}>
      <div className="space-y-3">
        <div className="bg-white rounded-2xl border border-slate-200 px-3 py-2">
          <ConnectNotificationBanner />
        </div>
        {!detailsSubmitted && (
          <div className="bg-white rounded-2xl border border-amber-200 p-3 sm:p-4 space-y-2">
            <p className="text-sm text-amber-950">{finishSetup}</p>
            <ConnectAccountOnboarding onExit={() => undefined} />
          </div>
        )}
        <div className="flex flex-wrap gap-1 bg-slate-200/80 p-1 rounded-xl">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => onSection(tab.id)}
              className={`px-3 py-2 rounded-lg text-xs font-bold ${
                section === tab.id ? 'bg-ink-700 text-white shadow-sm' : 'text-slate-600'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="bg-white rounded-2xl border border-slate-200 p-3 sm:p-4 min-h-[520px]">
          {section === 'payments' && <ConnectPayments />}
          {section === 'disputes' && <ConnectDisputesList />}
          {section === 'balance' && <ConnectBalances />}
          {section === 'payouts' && <ConnectPayouts />}
          {section === 'account' && <ConnectAccountManagement />}
          {section === 'methods' && <ConnectPaymentMethodSettings />}
          {section === 'documents' && <ConnectDocuments />}
        </div>
      </div>
    </ConnectComponentsProvider>
  );
}
