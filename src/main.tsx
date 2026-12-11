import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import { LegalPage, readLegalPageFromPath } from './components/LegalPages';
import { PricingPage, readPricingPageFromPath } from './components/PricingPage';
import { PublicAvailabilityPage, readPublicAvailabilitySlugFromPath } from './components/PublicAvailabilityPage';
import { EstimateAcceptPage } from './components/EstimateAcceptPage';
import { readEstimateAcceptTokenFromPath } from './lib/estimateAccept';
import { bootstrapWorkspaceUrl } from './lib/workspaceUrl';
import './index.css';

bootstrapWorkspaceUrl();

const legalKind = readLegalPageFromPath();
const pricingPage = legalKind ? false : readPricingPageFromPath();
const estimateAcceptToken = legalKind || pricingPage ? null : readEstimateAcceptTokenFromPath();
const publicSlug =
  legalKind || pricingPage || estimateAcceptToken ? null : readPublicAvailabilitySlugFromPath();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {legalKind ? (
      <LegalPage kind={legalKind} />
    ) : pricingPage ? (
      <PricingPage />
    ) : estimateAcceptToken ? (
      <EstimateAcceptPage token={estimateAcceptToken} />
    ) : publicSlug ? (
      <PublicAvailabilityPage slug={publicSlug} />
    ) : (
      <App />
    )}
  </StrictMode>,
);
