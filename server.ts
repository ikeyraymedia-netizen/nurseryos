import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type } from '@google/genai';
import dotenv from 'dotenv';
import { registerQuickbooksRoutes, isQuickbooksConfigured } from './server/quickbooks';
import {
  registerStripeRoutes,
  registerStripeWebhookRoute,
  isStripeConfigured
} from './server/stripe';
import { registerMelioRoutes, registerMelioWebhookRoute } from './server/melio';
import { registerSecurityRoutes } from './server/security';
import { requestContext } from './server/requestContext';
import { registerEmailRoutes } from './server/email';
import { registerPushRoutes } from './server/push';
import { registerPlatformRoutes } from './server/platform';
import { registerTerminalRoutes } from './server/terminal';
import { registerPublicAvailabilityRoutes } from './server/publicAvailability';
import { registerFreightQuoteRoutes } from './server/freightQuotes';
import { registerEstimatePhotoRoutes } from './server/estimatePhotos';
import { registerEstimateAcceptRoutes } from './server/estimateAccept';
import { registerTenantAttachmentRoutes } from './server/tenantAttachments';
import {
  getAdminDb,
  getMemberRoles,
  isFirebaseAdminConfigured,
  verifyFirebaseIdToken
} from './server/firebaseAdmin';
import {
  isSpreadsheetInventoryUpload,
  parseInventorySpreadsheetBuffer
} from './server/inventoryParse';
import {
  decodeBase64Text,
  isPlainTextMime,
  parseOrderTextLocally,
  localParseLooksIncomplete,
  localParseLooksReliable,
  coalesceOrderItems
} from './server/orderTextParse';
import { chunkPdfText, extractPdfText } from './server/pdfTextExtract';
import { getPermissionsForRoles } from './src/lib/permissions';
import { resolveInvoiceVendorName } from './src/lib/vendorMatch';
import { applyModuleGates } from './src/lib/modules';
import { sageGuideFor, sageHowToDraft, sageQuestionIsHowTo } from './src/lib/sageGuide';
import { attachInvoiceOpenPaths } from './src/lib/invoiceLinks';
import { isBayouStateTenant } from './src/lib/bayouTenant';
import type { MemberRole } from './src/types';
import {
  sageAnswerAll,
  sageMissingCostAnswer,
  ReportLedger,
  reportAccessFor,
  reportScopeNote,
  reportToolNames,
  runReportConversation,
  applyContainerWeights,
  scopeReportLedger,
  scopeReportOverview
} from './server/reportTools';

dotenv.config();

const app = express();

// Stripe webhooks need the raw body for signature verification — before JSON parser.
registerStripeWebhookRoute(app);
registerMelioWebhookRoute(app);

// Increase payload limit to handle base64 PDFs and images
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use((req, _res, next) => {
  requestContext.run({ req }, () => next());
});

const PORT = Number(process.env.PORT) || 3000;

registerQuickbooksRoutes(app);
registerStripeRoutes(app);
registerMelioRoutes(app);
registerSecurityRoutes(app);
registerEmailRoutes(app);
registerPushRoutes(app);
registerPlatformRoutes(app);
registerPublicAvailabilityRoutes(app);
registerFreightQuoteRoutes(app);
registerEstimatePhotoRoutes(app);
registerEstimateAcceptRoutes(app);
registerTenantAttachmentRoutes(app);
registerTerminalRoutes(app);

/** Require a signed-in Firebase user for AI / cost-bearing routes. */
async function requireAuthUid(req: express.Request): Promise<string> {
  if (!isFirebaseAdminConfigured()) {
    throw Object.assign(new Error('Firebase Admin is not configured on the server.'), {
      status: 503
    });
  }
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw Object.assign(new Error('Sign in required.'), { status: 401 });
  }
  const decoded = await verifyFirebaseIdToken(match[1]);
  return decoded.uid;
}

function authErrorResponse(res: express.Response, err: unknown): boolean {
  const status = typeof (err as any)?.status === 'number' ? (err as any).status : 0;
  if (status === 401 || status === 403 || status === 503) {
    res.status(status).json({ error: (err as any)?.message || 'Unauthorized.' });
    return true;
  }
  return false;
}

// Lazy initialize Google Gen AI
let aiClient: GoogleGenAI | null = null;
function getAiClient() {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is not configured. Please define it in your secrets.');
    }
    aiClient = new GoogleGenAI({ apiKey });
  }
  return aiClient;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const GEMINI_REQUEST_TIMEOUT_MS = 55_000;
const ORDER_TEXT_GEMINI_TIMEOUT_MS = 120_000;
const INVENTORY_GEMINI_TIMEOUT_MS = 240_000;

async function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs = GEMINI_REQUEST_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)} seconds.`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getApiStatusCode(error: any): number | null {
  const status = error?.status || error?.code || error?.error?.code;
  if (typeof status === 'number') return status;

  if (typeof error?.message === 'string') {
    try {
      const parsed = JSON.parse(error.message);
      const nested = parsed?.error?.code;
      if (typeof nested === 'number') return nested;
    } catch {
      // Not JSON; ignore.
    }
  }

  return null;
}

function isRetryableModelError(error: any): boolean {
  const status = getApiStatusCode(error);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = String(error?.message || '').toLowerCase();
  return (
    msg.includes('high demand') ||
    msg.includes('unavailable') ||
    msg.includes('resource exhausted') ||
    msg.includes('rate limit') ||
    msg.includes('quota') ||
    msg.includes('timed out') ||
    msg.includes('timeout')
  );
}

function isQuotaError(error: any): boolean {
  const status = getApiStatusCode(error);
  if (status === 429) return true;
  const msg = String(error?.message || '').toLowerCase();
  return msg.includes('rate limit') || msg.includes('resource exhausted') || msg.includes('quota');
}

function errorBlob(error: any): string {
  return [
    String(error?.message || ''),
    String(error?.error?.message || ''),
    JSON.stringify(error?.errorDetails || error?.details || error?.error || '')
  ].join(' ');
}

/** How long Gemini asked us to wait, in ms. Null when the error doesn't say. */
function quotaRetryMs(error: any): number | null {
  const seconds = errorBlob(error).match(/retry(?:Delay| in| after)?["'\s:]*(\d+(?:\.\d+)?)\s*s/i);
  if (!seconds) return null;
  const ms = Math.round(Number(seconds[1]) * 1000);
  return ms > 0 ? ms : null;
}

/** Daily free-tier cap (hours), not a few-second rate limit. */
function isDailyQuotaError(error: any): boolean {
  const wait = quotaRetryMs(error);
  if (wait != null && wait >= 60_000) return true;
  const msg = errorBlob(error).toLowerCase();
  return msg.includes('free_tier') || msg.includes('perday') || msg.includes('per day');
}

function dailyQuotaMessage(error: any): string {
  const wait = quotaRetryMs(error);
  const hours = wait ? Math.max(1, Math.round(wait / 3_600_000)) : null;
  const when = hours ? ` It resets in about ${hours} hours.` : '';
  return `Today's free AI scan limit is used up.${when} To scan more bills today, turn on billing for the Gemini API key in Google AI Studio.`;
}

/** Short waits only. A multi-hour retry delay means that model is done for the day. */
function retryAfterMs(error: any, attempt: number): number {
  const stated = quotaRetryMs(error);
  if (stated != null && stated < 60_000) return stated;
  return Math.min(8_000, 2000 * attempt);
}

function isSkippableModelError(error: any): boolean {
  const status = getApiStatusCode(error);
  if (status === 404) return true;
  const msg = String(error?.message || '').toLowerCase();
  return (
    msg.includes('no longer available') ||
    msg.includes('not found') ||
    msg.includes('timed out') ||
    msg.includes('timeout')
  );
}

const PARSE_MODELS = [
  // Stable aliases first — more reliable across API key / region rollouts
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite'
] as const;

/** Reports need tool calling + reasoning, so lite models are only a last resort. */
const REPORT_MODELS = [
  'gemini-flash-latest',
  'gemini-2.5-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-flash-lite-latest'
] as const;

function normalizeOrderMimeType(mimeType: string | undefined, fileName?: string): string {
  const raw = String(mimeType || '')
    .trim()
    .toLowerCase();
  if (raw === 'application/pdf' || raw === 'application/x-pdf' || raw === 'application/acrobat') {
    return 'application/pdf';
  }
  if (raw === 'image/jpg' || raw === 'image/pjpeg') return 'image/jpeg';
  if (raw === 'image/jpeg' || raw === 'image/png' || raw === 'image/webp' || raw === 'text/plain') {
    return raw;
  }
  const name = String(fileName || '').toLowerCase();
  if (name.endsWith('.pdf')) return 'application/pdf';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.txt')) return 'text/plain';
  return raw || 'application/pdf';
}

function getOrderParseSchema() {
  return {
    responseMimeType: 'application/json' as const,
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        customerName: {
          type: Type.STRING,
          description: 'The name of the customer or business placing the order'
        },
        poNumber: {
          type: Type.STRING,
          description:
            'Customer PO number only when clearly labeled as PO / P.O. / Purchase Order. Empty string if none or unclear. Do not invent values or use order/invoice numbers.'
        },
        billingName: {
          type: Type.STRING,
          description:
            'Bill-to company or person name if shown separately from customerName. Empty string if none.'
        },
        billingAddress: {
          type: Type.STRING,
          description:
            'Full bill-to / billing address as a multi-line string (street, city, state, ZIP). Empty string if none. Do not invent.'
        },
        shippingName: {
          type: Type.STRING,
          description:
            'Ship-to / deliver-to company or person name if shown. Empty string if same as customer or missing.'
        },
        shippingAddress: {
          type: Type.STRING,
          description:
            'Full ship-to / delivery / receiver address as a multi-line string. Empty string if none. Prefer Ship To / Deliver To / Receiver over Bill To when both exist.'
        },
        items: {
          type: Type.ARRAY,
          description: 'A list of plant items extracted from the order',
          items: {
            type: Type.OBJECT,
            properties: {
              plantName: {
                type: Type.STRING,
                description:
                  'Clean plant common/cultivar name only. No prices, quantities, sizes, SKUs, caliper, or invoice columns.'
              },
              containerSize: {
                type: Type.STRING,
                description: 'The standardized container size (e.g. #1, #3, #5, #7, #10, #15, #30, B&B, 4 inch, 6 inch, Tray, Other)'
              },
              quantity: { type: Type.INTEGER, description: 'Quantity ordered' },
              notes: {
                type: Type.STRING,
                description:
                  'Optional specs only (e.g. 24" caliper). Never put unit price, extended price, freight, or tax here.'
              }
            },
            required: ['plantName', 'containerSize', 'quantity']
          }
        },
        plainText: {
          type: Type.STRING,
          description: 'A clean, highly readable plain-text visual checklist representation for loaders'
        }
      },
      required: ['customerName', 'items', 'plainText']
    }
  };
}

function getInventoryParseSchema(isVendorAvailability = false) {
  const itemProperties = isVendorAvailability
    ? {
        plantName: { type: Type.STRING },
        containerSize: { type: Type.STRING },
        quantityAvailable: { type: Type.INTEGER },
        listPrice: {
          type: Type.NUMBER,
          description: 'Wholesale / list price if shown, else omit'
        },
        location: { type: Type.STRING },
        category: { type: Type.STRING },
        notes: { type: Type.STRING }
      }
    : {
        plantName: { type: Type.STRING },
        containerSize: { type: Type.STRING },
        quantityAvailable: { type: Type.INTEGER },
        listPrice: {
          type: Type.NUMBER,
          description: 'Wholesale / list price if shown on the sheet, else omit'
        },
        plantedDate: { type: Type.STRING },
        readyDate: { type: Type.STRING },
        location: { type: Type.STRING },
        category: { type: Type.STRING },
        notes: { type: Type.STRING },
        cutBackAt: { type: Type.STRING },
        recentChemicals: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              chemicalName: { type: Type.STRING },
              appliedAt: { type: Type.STRING },
              notes: { type: Type.STRING }
            },
            required: ['chemicalName']
          }
        }
      };

  return {
    responseMimeType: 'application/json' as const,
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        items: {
          type: Type.ARRAY,
          description: 'Inventory plants extracted from the uploaded file',
          items: {
            type: Type.OBJECT,
            properties: itemProperties,
            required: ['plantName', 'containerSize', 'quantityAvailable']
          }
        }
      },
      required: ['items']
    }
  };
}

function parseInventoryItemsJson(responseText: string): any[] {
  const trimmed = String(responseText || '').trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed) ? parsed : [];
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1));
        return Array.isArray(parsed?.items) ? parsed.items : [];
      } catch {
        return [];
      }
    }
    return [];
  }
}

function parseOrderJson(responseText: string): any | null {
  const cleaned = String(responseText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function mergeOrderParseResults(chunks: any[]): any {
  let customerName = 'Unknown Customer';
  let poNumber = '';
  let billingName = '';
  let billingAddress = '';
  let shippingName = '';
  let shippingAddress = '';
  let plainText = '';
  const items: any[] = [];

  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object') continue;
    const name = String(chunk.customerName || '').trim();
    if (name && name !== 'Unknown Customer' && customerName === 'Unknown Customer') {
      customerName = name;
    }
    const po = String(chunk.poNumber || '').trim();
    if (po && !/^n\/?a$/i.test(po) && !poNumber) poNumber = po;
    const bn = String(chunk.billingName || '').trim();
    if (bn && !billingName) billingName = bn;
    const ba = String(chunk.billingAddress || '').trim();
    if (ba && ba.length > billingAddress.length) billingAddress = ba;
    const sn = String(chunk.shippingName || '').trim();
    if (sn && !shippingName) shippingName = sn;
    const sa = String(chunk.shippingAddress || '').trim();
    if (sa && sa.length > shippingAddress.length) shippingAddress = sa;
    const pt = String(chunk.plainText || '').trim();
    if (pt.length > plainText.length) plainText = pt;

    for (const item of Array.isArray(chunk.items) ? chunk.items : []) {
      const plantName = String(item?.plantName || '').trim();
      if (!plantName) continue;
      const size = String(item?.containerSize || 'Other').trim() || 'Other';
      const qty = Number(item?.quantity) || 0;
      if (qty <= 0) continue;
      const notes = String(item?.notes || '').trim();
      items.push({
        plantName,
        containerSize: size,
        quantity: qty,
        ...(notes ? { notes } : {})
      });
    }
  }

  // Collapse repeats from overlapping PDF chunks / OCR (same plant+size → keep max qty).
  return {
    customerName,
    poNumber,
    billingName,
    billingAddress,
    shippingName,
    shippingAddress,
    items: coalesceOrderItems(items),
    plainText
  };
}

function mergeInventoryItems(chunks: any[][]): any[] {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const items of chunks) {
    for (const item of items) {
      const plantName = String(item?.plantName || '').trim();
      if (!plantName) continue;
      const size = String(item?.containerSize || item?.size || 'Other').trim() || 'Other';
      const price = item?.listPrice ?? item?.unitPrice ?? item?.price ?? '';
      const key = `${plantName.toLowerCase()}|${size.toLowerCase()}|${price}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function normalizeParsedOrderPayload(parsed: any) {
  const rawPo = String(parsed?.poNumber ?? '').trim();
  const poNumber = rawPo && !/^n\/?a$/i.test(rawPo) ? rawPo : '';
  // Drop legacy orderNumber from the response — we only keep a clear customer PO.
  const { orderNumber: _ignored, ...rest } = parsed && typeof parsed === 'object' ? parsed : {};
  const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
  const items = coalesceOrderItems(
    rawItems.map((item: any) => ({
      plantName: String(item?.plantName || '').trim(),
      containerSize: String(item?.containerSize || 'Other').trim() || 'Other',
      quantity: Number(item?.quantity) || 0,
      ...(String(item?.notes || '').trim()
        ? { notes: String(item.notes).trim() }
        : {})
    }))
  );
  return {
    ...rest,
    customerName: String(parsed?.customerName || 'Unknown Customer').trim() || 'Unknown Customer',
    poNumber,
    billingName: String(parsed?.billingName || '').trim(),
    billingAddress: String(parsed?.billingAddress || '').trim(),
    shippingName: String(parsed?.shippingName || '').trim(),
    shippingAddress: String(parsed?.shippingAddress || '').trim(),
    items,
    plainText: String(parsed?.plainText || '')
  };
}

async function generateOrderParseResponse(
  ai: GoogleGenAI,
  model: string,
  mimeType: string,
  cleanBase64: string,
  prompt: string,
  orderText?: string,
  timeoutMs = GEMINI_REQUEST_TIMEOUT_MS
) {
  const contents = orderText
    ? [`${prompt}\n\n--- ORDER DOCUMENT TEXT ---\n${orderText}`]
    : [
        {
          inlineData: {
            mimeType,
            data: cleanBase64
          }
        },
        prompt
      ];

  return withTimeout(
    ai.models.generateContent({
      model,
      contents,
      config: getOrderParseSchema()
    }),
    `Order parse (${model})`,
    timeoutMs
  );
}

async function parseOrderWithFallback(
  ai: GoogleGenAI,
  mimeType: string,
  cleanBase64: string,
  prompt: string,
  orderText?: string,
  timeoutMs = GEMINI_REQUEST_TIMEOUT_MS
) {
  let lastError: any = null;
  const maxAttemptsPerModel = 2;

  for (const model of PARSE_MODELS) {
    for (let attempt = 1; attempt <= maxAttemptsPerModel; attempt += 1) {
      try {
        console.log(`Parsing order with ${model} (attempt ${attempt}/${maxAttemptsPerModel})...`);
        const response = await generateOrderParseResponse(
          ai,
          model,
          mimeType,
          cleanBase64,
          prompt,
          orderText,
          timeoutMs
        );
        console.log(`Order parsed successfully with ${model}`);
        return response;
      } catch (err: any) {
        lastError = err;
        const retryable = isRetryableModelError(err);
        const skippable = isSkippableModelError(err);
        const hasMoreAttemptsOnModel = attempt < maxAttemptsPerModel;
        const hasMoreModels = model !== PARSE_MODELS[PARSE_MODELS.length - 1];

        if (!retryable && !skippable) {
          throw err;
        }

        if (skippable && hasMoreModels) {
          console.warn(`${model} is unavailable, trying fallback model...`);
          break;
        }

        if (hasMoreAttemptsOnModel) {
          const backoffMs = 800 * attempt + Math.floor(Math.random() * 300);
          console.warn(`${model} busy (attempt ${attempt}), retrying in ${backoffMs}ms...`);
          await sleep(backoffMs);
          continue;
        }

        if (hasMoreModels) {
          console.warn(`${model} unavailable after ${maxAttemptsPerModel} attempts, trying fallback model...`);
          break;
        }
      }
    }
  }

  throw lastError || new Error('All Gemini models failed to parse the order.');
}

async function generateInventoryParseResponse(
  ai: GoogleGenAI,
  model: string,
  prompt: string,
  options: {
    mimeType?: string;
    cleanBase64?: string;
    sourceText?: string;
    isVendorAvailability?: boolean;
    timeoutMs?: number;
  }
) {
  const contents = options.sourceText
    ? [`${prompt}\n\n--- DOCUMENT TEXT ---\n${options.sourceText}`]
    : [
        {
          inlineData: {
            mimeType: options.mimeType || 'application/pdf',
            data: options.cleanBase64 || ''
          }
        },
        prompt
      ];

  return withTimeout(
    ai.models.generateContent({
      model,
      contents,
      config: getInventoryParseSchema(Boolean(options.isVendorAvailability))
    }),
    `Inventory parse (${model})`,
    options.timeoutMs ?? INVENTORY_GEMINI_TIMEOUT_MS
  );
}

async function parseInventoryWithFallback(
  ai: GoogleGenAI,
  prompt: string,
  options: {
    mimeType?: string;
    cleanBase64?: string;
    sourceText?: string;
    isVendorAvailability?: boolean;
    timeoutMs?: number;
  }
) {
  let lastError: any = null;
  const maxAttemptsPerModel = 2;

  for (const model of PARSE_MODELS) {
    for (let attempt = 1; attempt <= maxAttemptsPerModel; attempt += 1) {
      try {
        console.log(`Parsing inventory with ${model} (attempt ${attempt}/${maxAttemptsPerModel})...`);
        const response = await generateInventoryParseResponse(ai, model, prompt, options);
        console.log(`Inventory parsed successfully with ${model}`);
        return response;
      } catch (err: any) {
        lastError = err;
        const retryable = isRetryableModelError(err);
        const skippable = isSkippableModelError(err);
        const hasMoreAttemptsOnModel = attempt < maxAttemptsPerModel;
        const hasMoreModels = model !== PARSE_MODELS[PARSE_MODELS.length - 1];

        if (!retryable && !skippable) {
          throw err;
        }

        if (skippable && hasMoreModels) {
          console.warn(`${model} is unavailable, trying fallback model...`);
          break;
        }

        if (hasMoreAttemptsOnModel) {
          const backoffMs = 800 * attempt + Math.floor(Math.random() * 300);
          console.warn(`${model} busy (attempt ${attempt}), retrying in ${backoffMs}ms...`);
          await sleep(backoffMs);
          continue;
        }

        if (hasMoreModels) {
          console.warn(`${model} unavailable after ${maxAttemptsPerModel} attempts, trying fallback model...`);
          break;
        }
      }
    }
  }

  throw lastError || new Error('All Gemini models failed to parse inventory.');
}

async function parseInventoryTextChunks(
  ai: GoogleGenAI,
  prompt: string,
  fullText: string,
  isVendorAvailability: boolean
): Promise<any[]> {
  const chunks = chunkPdfText(fullText);
  console.log(`PDF text extract: ${fullText.length} chars → ${chunks.length} chunk(s)`);
  const parsedChunks: any[][] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const chunkPrompt =
      chunks.length === 1
        ? prompt
        : `${prompt}\n\nThis is part ${i + 1} of ${chunks.length} of the same list. Extract every plant row in THIS part only.`;
    const response = await parseInventoryWithFallback(ai, chunkPrompt, {
      sourceText: chunks[i],
      isVendorAvailability,
      // Text chunks are much faster than raw PDF vision
      timeoutMs: 90_000
    });
    const items = parseInventoryItemsJson(response.text || '');
    console.log(`Chunk ${i + 1}/${chunks.length}: ${items.length} items`);
    parsedChunks.push(items);
  }
  return mergeInventoryItems(parsedChunks);
}

async function parseOrderTextChunks(
  ai: GoogleGenAI,
  prompt: string,
  fullText: string
): Promise<any | null> {
  const chunks = chunkPdfText(fullText);
  console.log(`Order PDF text: ${fullText.length} chars → ${chunks.length} chunk(s)`);
  const parsedChunks: any[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const chunkPrompt =
      chunks.length === 1
        ? prompt
        : `${prompt}\n\nThis is part ${i + 1} of ${chunks.length} of the same order. Extract every plant line in THIS part only. Reuse customerName and poNumber if they appear in this section.`;
    const response = await parseOrderWithFallback(
      ai,
      'text/plain',
      '',
      chunkPrompt,
      chunks[i],
      ORDER_TEXT_GEMINI_TIMEOUT_MS
    );
    const data = parseOrderJson(response.text || '');
    if (data) parsedChunks.push(data);
    console.log(
      `Order chunk ${i + 1}/${chunks.length}: ${Array.isArray(data?.items) ? data.items.length : 0} items`
    );
  }
  if (!parsedChunks.length) return null;
  return mergeOrderParseResults(parsedChunks);
}

function orderParseQualityScore(parsed: any | null): number {
  if (!parsed || !Array.isArray(parsed.items) || parsed.items.length === 0) return -1;
  let score = parsed.items.length * 10;
  for (const item of parsed.items) {
    const size = String(item?.containerSize || '').trim().toLowerCase();
    const name = String(item?.plantName || '').trim();
    if (size && size !== 'other') score += 4;
    else score -= 2;
    if (/\$|\d+\.\d{2}/.test(name)) score -= 12;
    if (/^\d+/.test(name)) score -= 30;
    if (
      /\b(?:freight|tax|delivery|labor|fee|surcharge|subtotal|total|phone|fax|september|january|february|march|april|may|june|july|august|october|november|december|vendor\s+truck|payment\s*terms)\b/i.test(
        name
      )
    ) {
      score -= 25;
    }
    if (
      /\b(?:st|street|ave|avenue|rd|road|blvd|ln|lane|dr|drive|way|ct|court|suite|ste)\b/i.test(
        name
      )
    ) {
      score -= 20;
    }
    const qty = Number(item?.quantity) || 0;
    if (qty > 9999) score -= 15;
  }
  return score;
}

function pickStrongerOrderParse(
  local: ReturnType<typeof parseOrderTextLocally> | null,
  aiParsed: any | null
): any | null {
  const localScore = orderParseQualityScore(local);
  const aiScore = orderParseQualityScore(aiParsed);
  // Prefer quality over raw line count. Bias toward AI when scores are close —
  // local used to win by inventing address/line-number junk.
  const preferLocal = localScore > aiScore + 12;
  if (preferLocal && local) {
    console.log(
      `Keeping local parse (score ${localScore} vs AI ${aiScore}; ${local.items.length} vs ${Array.isArray(aiParsed?.items) ? aiParsed.items.length : 0} items).`
    );
  }
  const primary = preferLocal ? local : aiParsed;
  const secondary = preferLocal ? aiParsed : local;
  if (!primary) return secondary;
  if (!secondary) return primary;

  const fill = (a: unknown, b: unknown) => {
    const left = String(a || '').trim();
    const right = String(b || '').trim();
    return left || right;
  };

  return {
    ...primary,
    billingName: fill((primary as any).billingName, (secondary as any).billingName),
    billingAddress: fill((primary as any).billingAddress, (secondary as any).billingAddress),
    shippingName: fill((primary as any).shippingName, (secondary as any).shippingName),
    shippingAddress: fill((primary as any).shippingAddress, (secondary as any).shippingAddress),
    poNumber: fill((primary as any).poNumber, (secondary as any).poNumber)
  };
}

// API endpoint to parse the order
app.post('/api/parse-order', async (req, res) => {
  let extractedPdfText = '';
  try {
    await requireAuthUid(req);
    const { base64Data, mimeType, fileName, orderText: rawOrderText } = req.body;

    const providedText =
      typeof rawOrderText === 'string' && rawOrderText.trim() ? rawOrderText.trim() : '';
    const looksLikeText =
      Boolean(providedText) ||
      isPlainTextMime(mimeType) ||
      /\.txt$/i.test(String(fileName || ''));

    if (!providedText && !base64Data) {
      res.status(400).json({ error: 'Missing order text or file data.' });
      return;
    }

    // Pasted plain text: only skip AI for clearly simple, reliable local parses.
    // Invoice/table layouts fall through to Gemini.
    let localFallback: ReturnType<typeof parseOrderTextLocally> = null;
    if (looksLikeText) {
      const textBody = providedText || (base64Data ? decodeBase64Text(base64Data) : '');
      const local = parseOrderTextLocally(textBody);
      localFallback = local;
      if (local && localParseLooksReliable(textBody, local)) {
        console.log(`Parsed pasted order locally (${local.items.length} items).`);
        res.json(normalizeParsedOrderPayload(local));
        return;
      }
      if (local) {
        console.log(
          `Local paste parse not trusted (${local.items.length} items) — trying AI.`
        );
      }
    }

    if (!base64Data && !providedText) {
      res.status(400).json({ error: 'Missing base64Data or orderText.' });
      return;
    }

    const ai = getAiClient();

    // Clean up base64 prefix if present
    const cleanBase64 = base64Data ? String(base64Data).replace(/^data:.*?;base64,/, '') : '';
    const resolvedMime = normalizeOrderMimeType(mimeType, fileName);
    const orderTextForAi =
      providedText ||
      (looksLikeText && cleanBase64 ? decodeBase64Text(base64Data) : undefined);

    // PDF text extraction is faster and more reliable than raw multi-page PDF vision.
    // Always continue to AI for PDFs — local parse is fallback / comparison only.
    if (resolvedMime === 'application/pdf' && cleanBase64) {
      try {
        const pdfBuffer = Buffer.from(cleanBase64, 'base64');
        const { text, totalPages } = await extractPdfText(pdfBuffer);
        extractedPdfText = text;
        console.log(
          `Order PDF extract for ${fileName || 'upload'}: pages=${totalPages}, chars=${text.length}`
        );
        if (text.length >= 40) {
          const localFromPdf = parseOrderTextLocally(text);
          if (localFromPdf && localParseLooksReliable(text, localFromPdf)) {
            console.log(
              `Parsed order PDF locally (${localFromPdf.items.length} items) — skipping AI.`
            );
            res.json(normalizeParsedOrderPayload(localFromPdf));
            return;
          }
          if (localFromPdf) {
            localFallback =
              !localFallback ||
              orderParseQualityScore(localFromPdf) > orderParseQualityScore(localFallback)
                ? localFromPdf
                : localFallback;
            console.log(
              `Local PDF parse ready as fallback (${localFromPdf.items.length} items); continuing to AI.`
            );
          }
        }
      } catch (extractErr: any) {
        console.warn(
          'Order PDF text extraction failed, falling back to vision:',
          extractErr?.message || extractErr
        );
      }
    }

    const prompt = `Analyze this plant order document (${fileName || 'document'}).
It is a customer plant order list/invoice from a nursery. Extract:
1. Customer Name (look for Bill To, Ship To, Client, or main header name).
2. Customer PO number ONLY if clearly labeled as PO, P.O., or Purchase Order. Leave poNumber as "" if missing or unclear. Do NOT extract order numbers, invoice numbers, or invent placeholders like N/A.
3. Billing / shipping addresses when present:
   - billingName + billingAddress from Bill To / Sold To / Invoice To blocks
   - shippingName + shippingAddress from Ship To / Deliver To / Delivery / Receiver / Jobsite blocks
   - Keep addresses as multi-line text with street, city, state, and ZIP when available
   - Do NOT invent addresses. Use "" when a field is missing. If only one address block exists and it is clearly delivery, put it in shippingAddress.
4. Structured list of plant items. CRITICAL RULES for items:
   - ONLY extract plant/tree/shrub lines that are clearly present in THIS document. NEVER invent, guess, or add plants that are not written on the page.
   - If the document has columns like Item # / Line / Qty / Size / Description, use Qty as quantity — never the line/item number.
   - Common vendor PO layout: "ItemRef Description Size Quantity" with quantity LAST (may use commas like 1,584). Example: "3451 Trachelospermum Asiatic Jasmine 4.0P 1,584" → qty 1584, size 4.0P/#4", name Trachelospermum Asiatic Jasmine. Do NOT use 3451 as the quantity.
   - Sizes like 3G / 15G / 1G / 7G mean #3 / #15 / #1 / #7 gallon pots. 4.0P means a 4" pot.
   - plantName must be ONLY the plant name (e.g. "Nellie Stevens Holly"). Strip unit prices, extended prices, SKUs, column headers, and sizes from the name.
   - Put caliper/height like 24" or 6-7' into notes, not plantName.
   - Do NOT create items for freight, delivery, tax, labor, fees, discounts, payments, phone numbers, addresses, page numbers, or totals.
   - Do NOT turn street addresses, ZIP codes, page headers, footers, or watermarks into plant lines.
   - Do NOT repeat the same plant line multiple times unless the document itself lists it multiple times with clear separate quantities.
   - Ignore repeated headers/footers that appear on every page.
   Standardize the container sizes to the closest match from these standard terms:
   - '#1' (for 1 gallon, 1g, #1 pot, No. 1)
   - '#3' (for 3 gallon, 3g, #3 pot, No. 3)
   - '#5' (for 5 gallon, 5g, #5 pot, No. 5)
   - '#7' (for 7 gallon, 7g, #7 pot, No. 7)
   - '#10' (for 10 gallon, 10g, #10 pot)
   - '#15' (for 15 gallon, 15g, #15 pot)
   - '#30' (for 30 gallon, 30g, #30 pot)
   - '#45' (for 45 gallon)
   - '#65' (for 65 gallon)
   - '#100' (for 100 gallon)
   - 'B&B' (for balled and burlapped, B&B trees, Caliper trees)
   - '4 inch' (for 4" pots)
   - '6 inch' (for 6" pots)
   - 'Tray' (for plant flats, plug trays, or groundcover trays)
   - 'Other' (if it doesn't fit any of the above, keep the size as reported)

5. Generate a beautifully formatted plain-text representation (plainText) of the order.
This text is meant for nursery workers loading trucks, so make it incredibly clear, bolding quantities and container sizes, listing plants in a neat checklist format with checkboxes [ ]. Exclude irrelevant invoice headers, tax calculations, or billing terms. Focus 100% on what plants need to be loaded!

Return your response in structured JSON format matching the schema provided.`;

    let parsedData: any | null = null;

    const textForChunkedAi = extractedPdfText || orderTextForAi;
    if (textForChunkedAi && textForChunkedAi.length >= 80) {
      try {
        parsedData = await parseOrderTextChunks(ai, prompt, textForChunkedAi);
      } catch (chunkErr: any) {
        console.warn(
          'Chunked order text parse failed, falling back to single AI call:',
          chunkErr?.message || chunkErr
        );
      }
    }

    if (!parsedData || !Array.isArray(parsedData.items) || parsedData.items.length === 0) {
      const response = await parseOrderWithFallback(
        ai,
        resolvedMime,
        cleanBase64,
        prompt,
        textForChunkedAi,
        textForChunkedAi ? ORDER_TEXT_GEMINI_TIMEOUT_MS : GEMINI_REQUEST_TIMEOUT_MS
      );

      const responseText = response.text;
      if (!responseText) {
        throw new Error('Gemini model returned empty response.');
      }

      parsedData = parseOrderJson(responseText);
      if (!parsedData) {
        throw new Error('AI returned invalid JSON. Please try uploading again.');
      }
    }

    const chosen = pickStrongerOrderParse(localFallback, parsedData);
    if (!chosen || !Array.isArray(chosen.items) || chosen.items.length === 0) {
      throw new Error('No plant lines found in that document.');
    }
    res.json(normalizeParsedOrderPayload(chosen));
  } catch (error: any) {
    if (authErrorResponse(res, error)) return;
    console.error('Error parsing order with Gemini:', error);
    // Prefer any local parse over a hard failure.
    try {
      const raw =
        typeof req.body?.orderText === 'string' && req.body.orderText.trim()
          ? req.body.orderText
          : extractedPdfText;
      const local = raw.trim() ? parseOrderTextLocally(raw) : null;
      if (local && local.items.length > 0) {
        console.log(`Gemini failed; returning local parse (${local.items.length} items).`);
        res.json(normalizeParsedOrderPayload(local));
        return;
      }
    } catch {
      // ignore and continue with normal error response
    }
    const msg = String(error?.message || error || '');
    if (msg.toLowerCase().includes('gemini_api_key') || msg.toLowerCase().includes('not configured')) {
      res.status(500).json({
        error: 'GEMINI_API_KEY is missing on the server. Add it in Railway → Variables, then redeploy.',
        details: msg
      });
      return;
    }
    const statusCode = getApiStatusCode(error);
    if (statusCode === 429 || statusCode === 503) {
      res.status(503).json({
        error: 'AI service is temporarily busy. Please try again in a few seconds.',
        details: msg
      });
      return;
    }
    if (statusCode === 401 || statusCode === 403 || msg.toLowerCase().includes('api key')) {
      res.status(500).json({
        error: 'Gemini API key was rejected. Check GEMINI_API_KEY in Railway Variables.',
        details: msg
      });
      return;
    }
    res.status(500).json({
      error: 'Failed to process order document.',
      details: msg
    });
  }
});

// API endpoint to parse inventory files (PDF/image via AI; CSV/Excel parsed locally)
app.post('/api/parse-inventory', async (req, res) => {
  try {
    await requireAuthUid(req);
    const { base64Data, mimeType, fileName, purpose } = req.body;
    if (!base64Data || !mimeType) {
      res.status(400).json({ error: 'Missing base64Data or mimeType.' });
      return;
    }

    const cleanBase64 = String(base64Data).replace(/^data:.*?;base64,/, '');
    const isVendorAvailability = String(purpose || '') === 'vendor-availability';

    // Spreadsheets are not supported by Gemini mime types — parse them directly.
    if (isSpreadsheetInventoryUpload(String(mimeType), fileName)) {
      const buffer = Buffer.from(cleanBase64, 'base64');
      const items = await parseInventorySpreadsheetBuffer(buffer, fileName);
      if (items.length === 0) {
        res.status(400).json({
          error:
            'No plant rows found in that spreadsheet. For price catalogs, size headers (#1, #3, 4") and priced plant rows are required.'
        });
        return;
      }
      res.json({ items });
      return;
    }

    const ai = getAiClient();
    const prompt = isVendorAvailability
      ? `Analyze this wholesale nursery vendor availability / price list PDF (${fileName || 'vendor list'}).
This is a GROWER availability or price sheet used for sourcing plants — not our own inventory log.

Extract every plant/tree/shrub line you can find. For each item include:
1) plantName (variety / botanical / common name as printed)
2) containerSize (standardized if possible: #1, #3, #5, #7, #10, #15, #30, #45, #65, #100, B&B, 4 inch, 6 inch, Tray, Other). If the sheet is a price matrix with size columns, create one item per plant+size that has a price or qty.
3) quantityAvailable (integer; use printed qty if present, otherwise 0)
4) listPrice (number — wholesale/list price if shown; omit if unknown)
5) category (Trees, Shrubs, etc. if section headers are present)
6) location (if present)
7) notes (caliper, height, comments)

Return strict JSON matching schema with an items array. Do not include narrative text. Prefer extracting many rows over skipping rows.`
      : `Analyze this nursery inventory source file (${fileName || 'inventory file'}).
Extract a clean plant inventory list where each item includes:
1) plantName
2) containerSize (standardized if possible: #1, #3, #5, #7, #10, #15, #30, #45, #65, #100, B&B, 4 inch, 6 inch, Tray, Other)
3) quantityAvailable (integer, default 0 if unknown)
4) listPrice (number if a price is shown, otherwise omit)
5) plantedDate (YYYY-MM-DD if shown, otherwise omit)
6) readyDate (YYYY-MM-DD if shown, otherwise omit)
7) location (if present)
8) category (if section headers are present)
9) notes (if relevant)
10) cutBackAt date if clearly mentioned, otherwise omit
11) recentChemicals array if sprays are listed (chemicalName, appliedAt if available, notes if available)

Return strict JSON matching schema. Do not include narrative text.`;

    const normalizedMime = normalizeOrderMimeType(mimeType, fileName);
    let items: any[] = [];

    // Prefer extracted PDF text + chunked Gemini calls. Raw multi-page PDF vision
    // often times out or returns empty items on wholesale availability books.
    if (normalizedMime === 'application/pdf') {
      const pdfBuffer = Buffer.from(cleanBase64, 'base64');
      try {
        const { text, totalPages } = await extractPdfText(pdfBuffer);
        console.log(
          `PDF text extract for ${fileName || 'upload'}: pages=${totalPages}, chars=${text.length}`
        );
        if (text.length >= 80) {
          items = await parseInventoryTextChunks(ai, prompt, text, isVendorAvailability);
        }
      } catch (extractErr: any) {
        console.warn('PDF text extraction failed, falling back to vision:', extractErr?.message || extractErr);
      }
    }

    if (items.length === 0) {
      const response = await parseInventoryWithFallback(ai, prompt, {
        mimeType: normalizedMime,
        cleanBase64,
        isVendorAvailability
      });
      const responseText = response.text;
      if (!responseText) {
        throw new Error('Gemini model returned empty response.');
      }
      items = parseInventoryItemsJson(responseText);
    }

    if (items.length === 0) {
      res.status(400).json({
        error: isVendorAvailability
          ? 'No plants found in that PDF. Try a clearer PDF, or export the list as CSV/Excel.'
          : 'No plants found in that file. Try CSV/Excel, or a clearer PDF/photo.'
      });
      return;
    }
    res.json({ items });
  } catch (error: any) {
    if (authErrorResponse(res, error)) return;
    console.error('Error parsing inventory with Gemini:', error);
    const statusCode = getApiStatusCode(error);
    const isTimeout = String(error?.message || '').includes('timed out');
    if (isTimeout) {
      res.status(504).json({
        error: 'AI analysis took too long. Large PDFs can take several minutes — please try again and wait, or export a shorter page range.',
        details: error.message || error
      });
      return;
    }
    if (statusCode === 429 || statusCode === 503) {
      res.status(503).json({
        error: 'AI service is temporarily busy. Please try inventory import again in a few seconds.',
        details: error.message || error
      });
      return;
    }
    if (statusCode === 404) {
      res.status(502).json({
        error:
          'AI model is unavailable right now. Try again in a moment, or upload CSV/Excel instead of PDF.',
        details: error.message || error
      });
      return;
    }
    res.status(500).json({
      error: 'Failed to process inventory file.',
      details: error.message || String(error)
    });
  }
});

function getVendorInvoiceParseSchema() {
  return {
    responseMimeType: 'application/json' as const,
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        vendorName: {
          type: Type.STRING,
          description: 'Wholesale grower / vendor who issued this invoice (From / Sold By / Remit To)'
        },
        vendorInvoiceNumber: {
          type: Type.STRING,
          description: 'Vendor invoice number if present, otherwise N/A'
        },
        billDate: {
          type: Type.STRING,
          description: 'Invoice date as YYYY-MM-DD if found, otherwise empty string'
        },
        dueDate: {
          type: Type.STRING,
          description: 'Due date as YYYY-MM-DD if found, otherwise empty string'
        },
        freightCharge: {
          type: Type.NUMBER,
          description:
            'Document-level freight / shipping / delivery charge if listed separately from line items, else 0'
        },
        discountAmount: {
          type: Type.NUMBER,
          description:
            'Total invoice-level discount (Discount / Discounts / Less discount / Early-pay discount) as a POSITIVE number, else 0'
        },
        notes: {
          type: Type.STRING,
          description: 'Payment terms, PO reference, or other useful bill notes'
        },
        items: {
          type: Type.ARRAY,
          description:
            'All purchase lines: plants, supplies, chemicals, containers, tools, freight rows, etc.',
          items: {
            type: Type.OBJECT,
            properties: {
              plantName: {
                type: Type.STRING,
                description: 'Plant name or supply / product description'
              },
              containerSize: {
                type: Type.STRING,
                description:
                  'For plants: standardized size (#1, #3, #5, #7, #10, #15, #30, #45, #65, #100, B&B, 4 inch, 6 inch, Tray, Other). For non-plants use empty string or Other.'
              },
              quantity: { type: Type.INTEGER, description: 'Quantity billed' },
              unitCost: {
                type: Type.NUMBER,
                description: 'Unit price / cost each (not line total)'
              },
              category: {
                type: Type.STRING,
                description:
                  'Spend category label. Prefer one of: Plants, Soil / media, Containers / trays, Chemicals, Fertilizer, Freight, Fuel, Tools / equipment, General supplies, Other. Or a short custom label if none fit.'
              },
              notes: { type: Type.STRING, description: 'Line notes or grade/spec if present' }
            },
            required: ['plantName', 'containerSize', 'quantity', 'unitCost', 'category']
          }
        }
      },
      required: ['vendorName', 'vendorInvoiceNumber', 'items', 'freightCharge']
    }
  };
}

async function generateVendorInvoiceParseResponse(
  ai: GoogleGenAI,
  model: string,
  mimeType: string,
  cleanBase64: string,
  prompt: string,
  invoiceText?: string,
  timeoutMs = GEMINI_REQUEST_TIMEOUT_MS
) {
  const contents = invoiceText
    ? [`${prompt}\n\n--- PASTED VENDOR INVOICE TEXT ---\n${invoiceText}`]
    : [
        {
          inlineData: {
            mimeType,
            data: cleanBase64
          }
        },
        prompt
      ];

  return withTimeout(
    ai.models.generateContent({
      model,
      contents,
      config: getVendorInvoiceParseSchema()
    }),
    `Vendor invoice parse (${model})`,
    timeoutMs
  );
}

/** Stay under the browser's 180s abort so the user gets a real error, not an endless spinner. */
const VENDOR_INVOICE_TOTAL_BUDGET_MS = 150_000;

/**
 * Each model has its own free-tier daily cap. gemini-flash-latest currently
 * resolves to gemini-3.8-flash, which is capped at 20 scans a day, so bills
 * use other models first.
 */
const VENDOR_INVOICE_MODELS = [
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash',
  'gemini-flash-lite-latest'
] as const;

async function parseVendorInvoiceWithFallback(
  ai: GoogleGenAI,
  mimeType: string,
  cleanBase64: string,
  prompt: string,
  invoiceText?: string
) {
  let lastError: any = null;
  const maxAttemptsPerModel = 3;
  const deadline = Date.now() + VENDOR_INVOICE_TOTAL_BUDGET_MS;

  for (const model of VENDOR_INVOICE_MODELS) {
    for (let attempt = 1; attempt <= maxAttemptsPerModel; attempt += 1) {
      const remainingMs = deadline - Date.now();
      if (remainingMs < 15_000) {
        throw Object.assign(
          new Error(
            'The AI took too long to read this bill. Try a clearer or smaller photo, or a PDF.'
          ),
          { cause: lastError }
        );
      }
      try {
        console.log(
          `Parsing vendor invoice with ${model} (attempt ${attempt}/${maxAttemptsPerModel})...`
        );
        const response = await generateVendorInvoiceParseResponse(
          ai,
          model,
          mimeType,
          cleanBase64,
          prompt,
          invoiceText,
          Math.min(GEMINI_REQUEST_TIMEOUT_MS, remainingMs)
        );
        console.log(`Vendor invoice parsed successfully with ${model}`);
        return response;
      } catch (err: any) {
        lastError = err;
        const retryable = isRetryableModelError(err);
        const skippable = isSkippableModelError(err);
        const hasMoreAttemptsOnModel = attempt < maxAttemptsPerModel;
        const hasMoreModels = model !== VENDOR_INVOICE_MODELS[VENDOR_INVOICE_MODELS.length - 1];
        const quota = isQuotaError(err);

        if (!retryable && !skippable) {
          throw err;
        }

        // A missing model won't succeed on retry. A rate limit often clears if we wait.
        if (skippable && !quota && hasMoreModels) {
          console.warn(`${model} is unavailable, trying fallback model...`);
          break;
        }

        if (quota && isDailyQuotaError(err)) {
          console.warn(`${model} daily quota is used up, trying another model...`);
          break;
        }

        if (quota && hasMoreAttemptsOnModel && remainingMs > 20_000) {
          const backoffMs = retryAfterMs(err, attempt);
          console.warn(`${model} rate limited (attempt ${attempt}), waiting ${backoffMs}ms...`);
          await sleep(backoffMs);
          continue;
        }

        if (hasMoreModels) {
          console.warn(
            `${model} failed after ${attempt} attempt(s), trying fallback model...`
          );
          break;
        }
      }
    }
  }

  throw lastError || new Error('All Gemini models failed to parse the vendor invoice.');
}

/** Parse a vendor (accounts-payable) invoice from photo, PDF, or pasted text. */
app.post('/api/parse-vendor-invoice', async (req, res) => {
  try {
    await requireAuthUid(req);
    const { base64Data, mimeType, fileName, invoiceText: rawInvoiceText } = req.body;

    const providedText =
      typeof rawInvoiceText === 'string' && rawInvoiceText.trim()
        ? rawInvoiceText.trim()
        : '';
    const looksLikeText =
      Boolean(providedText) ||
      isPlainTextMime(mimeType) ||
      /\.txt$/i.test(String(fileName || ''));

    if (!providedText && !base64Data) {
      res.status(400).json({ error: 'Missing invoice text or file data.' });
      return;
    }

    const ai = getAiClient();
    const cleanBase64 = base64Data ? String(base64Data).replace(/^data:.*?;base64,/, '') : '';
    const resolvedMime = normalizeOrderMimeType(mimeType, fileName);
    const invoiceTextForAi =
      providedText ||
      (looksLikeText && cleanBase64 ? decodeBase64Text(base64Data) : undefined);

    let extractedPdfText = '';
    if (resolvedMime === 'application/pdf' && cleanBase64) {
      try {
        const { text } = await extractPdfText(Buffer.from(cleanBase64, 'base64'));
        extractedPdfText = text.slice(0, 20000);
      } catch (extractErr) {
        console.warn('Vendor invoice PDF text extract failed:', extractErr);
      }
    }
    const documentText = [invoiceTextForAi, extractedPdfText, String(req.body?.documentText || '')]
      .filter((part) => typeof part === 'string' && part.trim())
      .join('\n')
      .slice(0, 20000);
    const buyerName = String(req.body?.buyerName || '').trim();
    const vendorNames = Array.isArray(req.body?.vendorNames)
      ? req.body.vendorNames.map((name: unknown) => String(name || '').trim()).filter(Boolean).slice(0, 500)
      : [];

    const prompt = `Analyze this vendor invoice / packing list / purchase receipt (${fileName || 'document'}).
This is an ACCOUNTS-PAYABLE purchase FROM a vendor TO our nursery (we are the buyer${buyerName ? `: ${buyerName}` : ''}).
It may include plants, soil, pots, chemicals, fertilizer, tools, freight, or mixed nursery supplies.
It is NOT a customer sales order.

Extract:
1. Vendor Name — the seller (From, Sold By, Remit To, logo, or website). NEVER the Bill To or Ship To customer${buyerName ? ` (${buyerName})` : ''}. If the seller name is only a logo, use the website (jackrabbitnursery.com is Jack Rabbit Nursery).${
      vendorNames.length
        ? ` When the seller is one of these vendors, use that exact name: ${vendorNames.join('; ')}.`
        : ''
    }
2. Vendor Invoice Number (Invoice #, Inv #, receipt #). Use "N/A" if missing.
3. billDate and dueDate as YYYY-MM-DD when clearly shown; otherwise empty string.
4. Do NOT put freight in a separate freightCharge field — if shipping/freight appears, add it as a normal line item with category Freight (quantity 1, unitCost = freight amount). Set freightCharge to 0.
5. notes — payment terms, our PO #, or short useful context.
5b. discountAmount — if the invoice shows a discount in the totals area (e.g. "Discounts -$128.96") or as a discount row, put the total discount here as a POSITIVE number. NEVER add discounts as line items. Use 0 when there is no discount.
6. ALL purchase line items (plants AND supplies AND freight rows — never discount rows):
   - plantName: plant name OR supply/product description (use "Freight" for freight lines)
   - containerSize: for plants use closest of #1, #3, #5, #7, #10, #15, #30, #45, #65, #100, B&B, 4 inch, 6 inch, Tray, Other; for non-plants use "" or Other
   - quantity (integer; use 1 if a lump sum with no qty)
   - unitCost (price EACH — if only a line total is shown, divide by quantity)
   - category: prefer Plants, Soil / media, Containers / trays, Chemicals, Fertilizer, Freight, Fuel, Tools / equipment, General supplies, or Other. If none fit, invent a short clear custom label (e.g. "Irrigation", "Packaging").
   - notes for grade/spec if present

Ignore sales tax unless it is the only total available.
Return structured JSON matching the schema.${
      documentText ? `\n\n--- TEXT FROM THE DOCUMENT ---\n${documentText}` : ''
    }`;

    const response = await parseVendorInvoiceWithFallback(
      ai,
      resolvedMime,
      cleanBase64,
      prompt,
      invoiceTextForAi
    );

    const responseText = response.text;
    if (!responseText) {
      throw new Error('Gemini model returned empty response.');
    }

    const cleanedJson = responseText
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    let parsedData: any;
    try {
      parsedData = JSON.parse(cleanedJson);
    } catch {
      throw new Error('AI returned invalid JSON. Please try uploading again.');
    }
    parsedData.vendorName = resolveInvoiceVendorName(
      String(parsedData.vendorName || ''),
      documentText,
      vendorNames,
      buyerName
    );
    res.json(parsedData);
  } catch (error: any) {
    if (authErrorResponse(res, error)) return;
    console.error('Error parsing vendor invoice with Gemini:', error);
    const msg = String(error?.message || error || '');
    if (msg.toLowerCase().includes('gemini_api_key') || msg.toLowerCase().includes('not configured')) {
      res.status(500).json({
        error: 'GEMINI_API_KEY is missing on the server. Add it in Railway → Variables, then redeploy.',
        details: msg
      });
      return;
    }
    if (isDailyQuotaError(error)) {
      const wait = quotaRetryMs(error);
      const hours = wait ? Math.max(1, Math.round(wait / 3_600_000)) : 8;
      res.status(503).json({
        error: dailyQuotaMessage(error),
        code: 'AI_QUOTA',
        retryHours: hours
      });
      return;
    }
    const statusCode = getApiStatusCode(error);
    if (statusCode === 429 || statusCode === 503) {
      res.status(503).json({
        error: 'AI service is temporarily busy. Please try again in a few seconds.'
      });
      return;
    }
    if (statusCode === 401 || statusCode === 403 || msg.toLowerCase().includes('api key')) {
      res.status(500).json({
        error: 'Gemini API key was rejected. Check GEMINI_API_KEY in Railway Variables.',
        details: msg
      });
      return;
    }
    res.status(500).json({
      error: 'Failed to process vendor invoice.',
      details: msg
    });
  }
});

// Check server status & API key configuration
app.get('/api/config-status', (req, res) => {
  res.json({
    hasGeminiKey: !!process.env.GEMINI_API_KEY,
    hasQuickbooks: isQuickbooksConfigured(),
    hasStripe: isStripeConfigured()
  });
});

app.post('/api/run-report', async (req, res) => {
  try {
    const uid = await requireAuthUid(req);
    const tenantId = String(req.body?.tenantId || '').trim();
    const { question, nurseryName, data, history, ledger, today, timeZone, screen } = req.body || {};
    const sage = req.body?.sage === true;
    if (!tenantId) {
      res.status(400).json({ error: 'tenantId is required.' });
      return;
    }
    const roles = (await getMemberRoles(tenantId, uid)).filter((role) =>
      ['owner', 'admin', 'supervisor', 'office', 'sales', 'loader', 'inventory'].includes(role)
    ) as MemberRole[];
    if (roles.length === 0) {
      res.status(403).json({ error: 'Reports are not available for your role.' });
      return;
    }
    const tenantSnap = await getAdminDb().doc(`tenants/${tenantId}`).get();
    if (!tenantSnap.exists) {
      res.status(404).json({ error: 'Nursery not found.' });
      return;
    }
    const permissions = applyModuleGates(getPermissionsForRoles(roles), {
      modules: tenantSnap.data()?.modules
    });
    const access = reportAccessFor(permissions);
    const canAskData = permissions.canViewReports || permissions.canAskYardAi;
    const allowedTools = reportToolNames(access);
    const guideOnly = sage && allowedTools.length === 0;
    if (!canAskData && !sage) {
      res.status(403).json({ error: 'Reports are not available for your role.' });
      return;
    }
    if (allowedTools.length === 0 && !sage) {
      res.status(403).json({ error: 'Reports are not available for your role.' });
      return;
    }
    if (!question || typeof question !== 'string' || !question.trim()) {
      res.status(400).json({ error: 'Missing report question.' });
      return;
    }
    if (!guideOnly && (!data || typeof data !== 'object')) {
      res.status(400).json({ error: 'Missing nursery data snapshot.' });
      return;
    }

    const ai = getAiClient();
    const nursery = typeof nurseryName === 'string' && nurseryName.trim() ? nurseryName.trim() : 'Nursery';
    let rawLedger = scopeReportLedger(
      (ledger && typeof ledger === 'object' ? ledger : {}) as ReportLedger,
      access
    );
    try {
      const weightSnap = await getAdminDb().collection(`tenants/${tenantId}/containerWeights`).get();
      rawLedger = applyContainerWeights(
        rawLedger,
        weightSnap.docs.map((d) => {
          const data = d.data() || {};
          return {
            id: d.id,
            label: typeof data.label === 'string' ? data.label : '',
            weightLbs: Number(data.weightLbs) || 0
          };
        })
      );
    } catch (weightErr: any) {
      console.warn('[report] container weights unavailable', weightErr?.message || weightErr);
    }
    const overview = scopeReportOverview(
      {
        summary: (data as any).summary,
        sales: {
          ...(data as any).sales,
          byCustomer: ((data as any).sales?.byCustomer || []).slice(0, 25),
          topPlantsByRevenue: ((data as any).sales?.topPlantsByRevenue || []).slice(0, 20)
        }
      },
      rawLedger,
      access
    );
    const asked = String(question || '');
    const howTo = sage && sageQuestionIsHowTo(asked);
    const sageAccess = {
      orders: permissions.canViewOrders,
      uploadOrders: permissions.canUploadOrders,
      trucks: permissions.canViewTrucks,
      buildTrucks: permissions.canBuildTrucks,
      invoices: permissions.canViewInvoices,
      customers: permissions.canViewCustomers,
      inventory: permissions.canViewInventory,
      bills: permissions.canViewPurchasingDesk,
      bol: permissions.canViewBOL,
      reports: permissions.canViewReports,
      tasks: permissions.canViewTasks,
      team: permissions.canManageTeam,
      pricing: permissions.canViewPricing,
      cost: permissions.canEditCost,
      profit: permissions.canViewProfit,
      payments: permissions.canCollectPayments || permissions.canViewStripeDashboard,
      quickbooks: permissions.canUseQuickbooks,
      retail: permissions.canUseRetailPOS,
      weights: permissions.canEditWeights,
      textVendors: permissions.canTextVendors
    };
    if (howTo) {
      res.json({ report: sageHowToDraft(sageAccess, asked) });
      return;
    }
    const bayouNeedsCost = isBayouStateTenant(tenantId);
    const missingCost = bayouNeedsCost ? sageMissingCostAnswer(rawLedger, asked) : null;
    if (missingCost) {
      res.json({ report: missingCost });
      return;
    }
    if (sage) {
      const recordsAnswer = sageAnswerAll(rawLedger, asked, typeof today === 'string' ? today : '', {
        sales: access.invoices,
        missingCost: bayouNeedsCost
      });
      if (recordsAnswer) {
        res.json({
          report: attachInvoiceOpenPaths(recordsAnswer, rawLedger.documents || [])
        });
        return;
      }
    }
    const conversation = {
      nursery,
      question,
      history,
      overview,
      ledger: rawLedger,
      today,
      timeZone,
      allowedTools: howTo ? [] : allowedTools,
      scopeNote: reportScopeNote(access),
      listMissingCost: bayouNeedsCost,
      ...(sage
        ? {
            howTo,
            howToDraft: howTo ? sageHowToDraft(sageAccess, asked) : '',
            guide: sageGuideFor(sageAccess, asked),
            hideMoney: !permissions.canViewReports && !permissions.canViewInvoices,
            screen: typeof screen === 'string' ? screen.slice(0, 80) : ''
          }
        : {})
    };
    const runConversation = (model: string) =>
      runReportConversation(
        ai as any,
        model,
        conversation,
        (promise, label) => withTimeout(promise, label),
        (name, args) => console.log(`[report] ${name} ${JSON.stringify(args || {})}`)
      );

    let lastError: any = null;
    let reportText = '';

    for (const model of REPORT_MODELS) {
      try {
        console.log(`Running report with ${model}...`);
        reportText = await runConversation(model);
        if (reportText) break;
      } catch (err: any) {
        lastError = err;
        if (isSkippableModelError(err)) {
          console.warn(`${model} unavailable for reports, trying fallback...`);
          continue;
        }
        if (isRetryableModelError(err)) {
          console.warn(`${model} busy for reports, trying fallback...`);
          continue;
        }
        if (String(err?.message || '').toLowerCase().includes('api key')) throw err;
        console.warn(`${model} report failed, trying fallback...`, err?.message || err);
      }
    }

    if (!reportText) {
      throw lastError || new Error('Failed to generate report.');
    }

    res.json({ report: reportText });
  } catch (error: any) {
    if (authErrorResponse(res, error)) return;
    console.error('Error running report with Gemini:', error);
    const msg = String(error?.message || error || '');
    if (msg.toLowerCase().includes('gemini_api_key') || msg.toLowerCase().includes('not configured')) {
      res.status(500).json({
        error: 'GEMINI_API_KEY is missing on the server. Add it in Railway → Variables, then redeploy.',
        details: msg
      });
      return;
    }
    const statusCode = getApiStatusCode(error);
    if (statusCode === 429 || statusCode === 503) {
      res.status(503).json({
        error: 'AI service is temporarily busy. Please try again in a few seconds.',
        details: msg
      });
      return;
    }
    res.status(500).json({
      error: 'Failed to run report.',
      details: msg
    });
  }
});

type PromoFormat = 'email' | 'social' | 'sms';
type PromoAudience = 'wholesale' | 'retail' | 'ready';

async function fetchImageAsInlineData(
  photoUrl: string
): Promise<{ mimeType: string; data: string } | null> {
  try {
    const url = String(photoUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    const resp = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const contentType = String(resp.headers.get('content-type') || 'image/jpeg')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const mimeType =
      contentType === 'image/png' || contentType === 'image/webp' || contentType === 'image/jpeg'
        ? contentType
        : 'image/jpeg';
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 100 || buf.length > 8 * 1024 * 1024) return null;
    return { mimeType, data: buf.toString('base64') };
  } catch {
    return null;
  }
}

app.post('/api/generate-plant-promo', async (req, res) => {
  try {
    await requireAuthUid(req);
    const {
      plantName,
      containerSize,
      quantityAvailable,
      category,
      listPrice,
      notes,
      plantedDate,
      readyDate,
      location,
      photoUrl,
      nurseryName,
      format,
      audience,
      locale
    } = req.body || {};

    const name = typeof plantName === 'string' ? plantName.trim() : '';
    if (!name) {
      res.status(400).json({ error: 'Missing plant name.' });
      return;
    }

    const fmt: PromoFormat =
      format === 'email' || format === 'sms' || format === 'social' ? format : 'social';
    const aud: PromoAudience =
      audience === 'retail' || audience === 'ready' || audience === 'wholesale'
        ? audience
        : 'wholesale';
    const lang = locale === 'es' ? 'es' : 'en';
    const nursery =
      typeof nurseryName === 'string' && nurseryName.trim() ? nurseryName.trim() : 'our nursery';

    const facts = [
      `Plant: ${name}`,
      containerSize ? `Container size: ${containerSize}` : null,
      quantityAvailable != null && quantityAvailable !== ''
        ? `Quantity available: ${quantityAvailable}`
        : null,
      category ? `Category: ${category}` : null,
      listPrice != null && listPrice !== '' ? `List price: $${Number(listPrice).toFixed(2)}` : null,
      plantedDate ? `Planted date: ${String(plantedDate).slice(0, 10)}` : null,
      readyDate ? `Ready date: ${String(readyDate).slice(0, 10)}` : null,
      location ? `Location in nursery: ${String(location).slice(0, 120)}` : null,
      notes ? `Nursery notes: ${String(notes).slice(0, 240)}` : null
    ]
      .filter(Boolean)
      .join('\n');

    const formatGuide =
      fmt === 'email'
        ? 'Write a short customer email: subject line + body (2–4 short paragraphs). Friendly wholesale nursery tone. Include a soft call to action to inquire or order. Weave in plant details (zones, sun, size/habit) naturally — do not list them as dry bullet labels unless it reads better that way.'
        : fmt === 'sms'
          ? 'Write a short SMS / text blast (under 320 characters). One hook + plant + size + USDA zones + sun exposure (abbreviate if needed) + call to action. No hashtags.'
          : 'Write an Instagram/Facebook caption (3–6 short lines) plus 5–10 relevant hashtags on the last line. Conversational, not corporate. Include USDA hardiness zones and sun exposure (full sun, part sun, part shade, shade, etc.) plus 1–2 other helpful plant facts (mature size, bloom, drought tolerance, evergreen/deciduous, etc.) when well known for this plant.';

    const audienceGuide =
      aud === 'retail'
        ? 'Audience: homeowners / retail garden customers.'
        : aud === 'ready'
          ? 'Audience: landscapers and buyers looking for material ready to load now.'
          : 'Audience: wholesale landscapers, garden centers, and contractors.';

    const languageGuide =
      lang === 'es'
        ? 'Write the entire response in Spanish (Mexico/US nursery Spanish is fine).'
        : 'Write the entire response in English.';

    const prompt = `You are a marketing assistant for "${nursery}", a plant nursery using NurseryOS.

${languageGuide}
${formatGuide}
${audienceGuide}

Use these inventory facts exactly for availability, pricing, dates, and nursery-specific notes — do not invent quantities, prices, or ready dates beyond what is listed:
${facts}

You SHOULD use reliable horticultural knowledge for this plant species/cultivar to enrich the copy with helpful buyer-facing plant details. Always include when known:
- USDA hardiness zones (e.g. "Zones 7–10" or "Zone 8–9")
- Light / sun exposure: full sun, part sun, part shade, shade, or similar plain language
- At least one additional useful detail when well established for this plant, such as mature size, growth habit, bloom season/color, drought tolerance, evergreen vs deciduous, native status, or typical landscape use

If the exact cultivar is ambiguous from the name, describe the best botanical match conservatively. Do not make up rare or unverified claims.

${photoUrl ? 'A plant photo is attached when available — reference the look only if the image is present.' : 'No photo was provided.'}

Return JSON only with this shape:
{
  "headline": "short headline or subject",
  "body": "main email body or social caption without hashtags",
  "hashtags": "optional space-separated hashtags for social, else empty string",
  "imageTip": "one short tip for how to use the photo in the post/email"
}`;

    const ai = getAiClient();
    const imagePart = typeof photoUrl === 'string' ? await fetchImageAsInlineData(photoUrl) : null;

    const contents: any[] = [];
    if (imagePart) {
      contents.push({
        inlineData: {
          mimeType: imagePart.mimeType,
          data: imagePart.data
        }
      });
    }
    contents.push(prompt);

    let lastError: any = null;
    let parsed: {
      headline?: string;
      body?: string;
      hashtags?: string;
      imageTip?: string;
    } | null = null;

    for (const model of PARSE_MODELS) {
      try {
        console.log(`Generating plant promo with ${model}...`);
        const response = await withTimeout(
          ai.models.generateContent({
            model,
            contents,
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  headline: { type: Type.STRING },
                  body: { type: Type.STRING },
                  hashtags: { type: Type.STRING },
                  imageTip: { type: Type.STRING }
                },
                required: ['headline', 'body', 'hashtags', 'imageTip']
              }
            }
          }),
          `Plant promo (${model})`,
          GEMINI_REQUEST_TIMEOUT_MS
        );
        const text = (response.text || '').trim();
        if (!text) throw new Error('Empty promo response.');
        const cleaned = text
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        parsed = JSON.parse(cleaned);
        if (parsed?.body) break;
        throw new Error('Promo JSON missing body.');
      } catch (err: any) {
        lastError = err;
        if (isSkippableModelError(err) || isRetryableModelError(err)) {
          console.warn(`${model} unavailable/busy for plant promo, trying fallback...`);
          continue;
        }
        throw err;
      }
    }

    if (!parsed?.body) {
      throw lastError || new Error('Failed to generate plant promo.');
    }

    res.json({
      headline: String(parsed.headline || '').trim(),
      body: String(parsed.body || '').trim(),
      hashtags: String(parsed.hashtags || '').trim(),
      imageTip: String(parsed.imageTip || '').trim(),
      photoUrl: typeof photoUrl === 'string' ? photoUrl : null,
      usedPhoto: Boolean(imagePart),
      format: fmt,
      audience: aud,
      locale: lang
    });
  } catch (error: any) {
    if (authErrorResponse(res, error)) return;
    console.error('Error generating plant promo:', error);
    const msg = String(error?.message || error || '');
    if (msg.toLowerCase().includes('gemini_api_key') || msg.toLowerCase().includes('not configured')) {
      res.status(500).json({
        error: 'GEMINI_API_KEY is missing on the server. Add it in Railway → Variables, then redeploy.',
        details: msg
      });
      return;
    }
    const statusCode = getApiStatusCode(error);
    if (statusCode === 429 || statusCode === 503) {
      res.status(503).json({
        error: 'AI service is temporarily busy. Please try again in a few seconds.',
        details: msg
      });
      return;
    }
    res.status(500).json({
      error: 'Failed to generate marketing copy.',
      details: msg
    });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server is running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
});
