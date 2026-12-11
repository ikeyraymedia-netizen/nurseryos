import { BrandLogo } from './BrandLogo';

const OPTIONS = [
  {
    name: 'Monthly',
    detail: 'Billed every month.',
    bank: { amount: '$350', cadence: 'per month', href: 'https://buy.stripe.com/28E4gz4Ia5lGaJY1U10Ba01' },
    card: { amount: '$358', cadence: 'per month', href: 'https://buy.stripe.com/aFafZhcaC6pKaJY56d0Ba02' }
  },
  {
    name: 'Yearly',
    detail: 'Two months free. $3,500 is ten months of the $350 bank price, and it covers the year.',
    bank: { amount: '$3,500', cadence: 'per year', href: 'https://buy.stripe.com/bJe9AT3E6dScbO2eGN0Ba03' },
    card: { amount: '$3,600', cadence: 'per year', href: 'https://buy.stripe.com/eVq5kD6Qi9BWg4i4290Ba04' }
  },
  {
    name: 'Lifetime',
    detail: 'One payment. Then no more payments.',
    bank: { amount: '$21,000', cadence: 'then no more payments', href: 'https://buy.stripe.com/eVq9AT3E67tOdWagOV0Ba05' },
    card: { amount: '$21,650', cadence: 'then no more payments', href: 'https://buy.stripe.com/28E9AT3E64hC9FUfKR0Ba06' }
  }
] as const;

function PayLink({
  label,
  amount,
  cadence,
  href
}: {
  label: string;
  amount: string;
  cadence: string;
  href: string;
}) {
  return (
    <a
      href={href}
      className="flex items-center justify-between gap-3 rounded-xl bg-coral-500 px-4 py-3 text-white no-underline hover:bg-coral-600"
    >
      <span className="text-sm font-bold">{label}</span>
      <span className="text-right">
        <span className="block text-base font-black leading-none">{amount}</span>
        <span className="mt-1 block text-[11px] font-semibold text-white/80">{cadence}</span>
      </span>
    </a>
  );
}

export function readPricingPageFromPath(pathname = window.location.pathname): boolean {
  const path = pathname.replace(/\/+$/, '') || '/';
  return path === '/pricing';
}

export function PricingPage() {
  return (
    <div className="min-h-screen bg-gradient-to-br from-ink-950 via-ink-900 to-slate-900 text-white">
      <div className="mx-auto max-w-3xl px-4 py-8 sm:px-6 sm:py-12">
        <BrandLogo variant="icon" size="md" showText nurseryName="NurseryOS" tagline="All-in-one nursery software" />
        <h1 className="mt-8 text-3xl font-black tracking-tight sm:text-4xl">One price for the whole nursery.</h1>
        <p className="mt-3 max-w-xl text-sm leading-relaxed text-slate-300 sm:text-base">
          Orders, trucks, inventory, invoices, purchasing, and reports. The bank price is the price. The card
          price is higher so the card fee is covered.
        </p>

        <div className="mt-8 grid gap-4">
          {OPTIONS.map((option) => (
            <section key={option.name} className="rounded-2xl border border-white/10 bg-white/5 p-5 sm:p-6">
              <h2 className="text-lg font-black">{option.name}</h2>
              <p className="mt-1 text-sm leading-relaxed text-slate-300">{option.detail}</p>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <PayLink label="Pay by bank" {...option.bank} />
                <PayLink label="Pay by card" {...option.card} />
              </div>
            </section>
          ))}
        </div>

        <p className="mt-6 text-xs leading-relaxed text-slate-400">
          Each button opens its own payment page. Monthly and yearly renew on their own. Lifetime is one
          payment, then no more payments. Prices are the amount charged. Sales tax is not added.
        </p>
      </div>
    </div>
  );
}
