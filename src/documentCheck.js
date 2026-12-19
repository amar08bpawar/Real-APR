/**
 * Server-only Document Check module (inconsistency & warning-sign analysis).
 * Uses Gemini to compare a loan document against itself with verbatim quoted sources,
 * plus deterministic implied-rate & arithmetic cross-checks.
 * Never states that an offer is fraudulent and never advises whether to borrow.
 */

import { Type } from '@google/genai';
import { round2, solveMonthlyIrr } from './apr.js';
import { ExtractionConfigError, ExtractionError } from './extract.js';
import {
  DEFAULT_GEMINI_MODEL,
  buildFastMediaConfig,
  getCachedDocResult,
  getGeminiClient,
  hashDocumentKey,
  setCachedDocResult,
} from './geminiClient.js';
import { DISCLAIMER_TEXT } from './risk.js';

const DEFAULT_MODEL = DEFAULT_GEMINI_MODEL;

export const DOCUMENT_CHECK_CATEGORIES = Object.freeze([
  {
    id: 'printed_rate_vs_emi',
    label: 'Printed rate vs rate implied by stated EMI',
  },
  {
    id: 'fees_before_disbursal',
    label: 'Fees demanded before disbursal',
  },
  {
    id: 'missing_apr_or_kfs',
    label: 'Missing APR or Key Fact Statement (KFS)',
  },
  {
    id: 'totals_mismatch',
    label: 'Totals that do not add up',
  },
  {
    id: 'fine_print_fees',
    label: 'Fees only in fine print',
  },
]);

const CATEGORY_IDS = DOCUMENT_CHECK_CATEGORIES.map((c) => c.id);

export const DOCUMENT_CHECK_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    lenderName: {
      type: Type.STRING,
      nullable: true,
      description: 'Exact lender, bank, or NBFC name printed on the document, or null if absent.',
    },
    summary: {
      type: Type.STRING,
      description:
        'Neutral 1-2 sentence overview of the warning signs or consistency checks observed. Never call the offer fraudulent or advise whether to borrow.',
    },
    checksRun: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          category: {
            type: Type.STRING,
            enum: CATEGORY_IDS,
          },
          status: {
            type: Type.STRING,
            enum: ['warning_sign', 'clear', 'not_applicable'],
          },
          note: {
            type: Type.STRING,
            description: 'Short factual note describing what the document shows for this check.',
          },
        },
        required: ['category', 'status', 'note'],
      },
    },
    warningSigns: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          category: {
            type: Type.STRING,
            enum: CATEGORY_IDS,
          },
          severity: {
            type: Type.STRING,
            enum: ['high', 'medium', 'low'],
          },
          title: {
            type: Type.STRING,
            description: 'Short plain-English warning-sign headline (never accuse of fraud).',
          },
          explanation: {
            type: Type.STRING,
            description: 'Clear, neutral explanation of the inconsistency or missing disclosure to verify with the lender.',
          },
          quotedSource: {
            type: Type.STRING,
            nullable: true,
            description:
              'Exact verbatim supporting quote copied from the document in its original language (English or Hindi). If a required disclosure (such as APR or KFS) is missing, explicitly quote the nearest header/summary section or state "Not stated anywhere in the uploaded document."',
          },
        },
        required: ['category', 'severity', 'title', 'explanation', 'quotedSource'],
      },
    },
    printedFigures: {
      type: Type.OBJECT,
      properties: {
        loanAmount: { type: Type.NUMBER, nullable: true },
        tenureMonths: { type: Type.NUMBER, nullable: true },
        printedRatePct: { type: Type.NUMBER, nullable: true },
        printedRateType: {
          type: Type.STRING,
          enum: ['flat', 'reducing'],
          nullable: true,
        },
        statedEmi: { type: Type.NUMBER, nullable: true },
        statedTotalPayable: { type: Type.NUMBER, nullable: true },
        statedNetDisbursal: { type: Type.NUMBER, nullable: true },
        emiQuote: { type: Type.STRING, nullable: true },
        rateQuote: { type: Type.STRING, nullable: true },
      },
      required: [
        'loanAmount',
        'tenureMonths',
        'printedRatePct',
        'printedRateType',
        'statedEmi',
        'statedTotalPayable',
        'statedNetDisbursal',
        'emiQuote',
        'rateQuote',
      ],
    },
  },
  required: ['lenderName', 'summary', 'checksRun', 'warningSigns', 'printedFigures'],
};

const DOCUMENT_CHECK_PROMPT = [
  'You are auditing an Indian loan offer, Key Fact Statement (KFS), or sanction letter by comparing the document ONLY against itself.',
  'The document may be in English, Hindi, or both.',
  'Run ALL FIVE checks explicitly:',
  '1. printed_rate_vs_emi: Compare the printed interest rate against the interest rate implied by the stated loan amount, tenure, and stated EMI.',
  '2. fees_before_disbursal: Flag any clause demanding upfront transfer, advance payment, security deposit, or fees to be paid BEFORE loan disbursal (as opposed to transparent deduction disclosed in a KFS).',
  '3. missing_apr_or_kfs: Flag if the document omits an Annual Percentage Rate (APR / effective annualised cost) or lacks a standard RBI Key Fact Statement (KFS) summary table.',
  '4. totals_mismatch: Check whether printed totals add up (EMI × tenure vs printed total repayment; principal + printed interest vs total payable; sanctioned amount minus listed deductions vs net disbursal).',
  '5. fine_print_fees: Flag fees, charges, insurance premiums, or recurring costs mentioned only in footnotes, small print, annexures, or dense terms rather than the main summary table.',
  '',
  'STRICT TONE & SAFETY RULES:',
  '- Present every finding strictly as a "warning sign" or "inconsistency" to clarify with the lender.',
  '- NEVER state, claim, or imply that an offer, document, or lender is "fraudulent", "a fraud", "a scam", "fake", or "illegal".',
  '- NEVER advise the user whether to borrow, accept, or reject the offer.',
  '- For every warning sign, include an exact verbatim quotedSource copied in the document\'s original language (English or Hindi). For missing disclosures (like missing APR/KFS), state concisely what summary section was present without APR/KFS.',
  '- Populate printedFigures with exact plain INR numbers stated in the document (or null if not printed). Never guess or invent numbers.',
  '- Keep summary, every check note, and every warning explanation concise (1 short sentence each) while preserving verbatim quotedSource.',
].join('\n');

/**
 * Ensures neutral, non-accusatory language even if the LLM slips.
 */
export function sanitizeNonAccusatory(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\b(is\s+)?fraudulent\b/gi, 'shows serious warning signs')
    .replace(/\b(a\s+)?fraud\b/gi, 'a warning sign')
    .replace(/\b(a\s+)?scam\b/gi, 'an unverified advance-fee warning sign')
    .replace(/\bfake\s+(offer|loan|lender|document)\b/gi, 'unverified $1')
    .trim();
}

export function buildRbiVerification(lenderName) {
  const cleanName = typeof lenderName === 'string' && lenderName.trim() ? lenderName.trim() : null;
  return {
    lenderName: cleanName,
    prompt: cleanName
      ? `Verify whether "${cleanName}" is listed as an RBI-regulated Bank or NBFC on the official Reserve Bank of India (RBI) website before paying any fee or signing.`
      : 'Verify that the lender named on your offer is listed as an RBI-regulated Bank or NBFC on the official Reserve Bank of India (RBI) website before paying any fee or signing.',
    links: [
      {
        label: 'RBI List of Registered NBFCs',
        url: 'https://www.rbi.org.in/Scripts/BS_NBFCList.aspx',
      },
      {
        label: 'RBI Sachet Portal (Verify Entity)',
        url: 'https://sachet.rbi.org.in/',
      },
      {
        label: 'Reserve Bank of India (rbi.org.in)',
        url: 'https://www.rbi.org.in/',
      },
    ],
  };
}

/**
 * Deterministic math cross-check of the document's own printed EMI and totals.
 * Augments Gemini's self-consistency check so arithmetic discrepancies are exact.
 */
export function augmentDocumentCheckWithMath(parsed) {
  const pf = parsed?.printedFigures || {};
  const loanAmount = Number(pf.loanAmount);
  const tenureMonths = Number(pf.tenureMonths);
  const statedEmi = Number(pf.statedEmi);
  const printedRatePct = pf.printedRatePct !== null && pf.printedRatePct !== undefined
    ? Number(pf.printedRatePct)
    : null;
  const statedTotalPayable = pf.statedTotalPayable !== null && pf.statedTotalPayable !== undefined
    ? Number(pf.statedTotalPayable)
    : null;

  const warningSigns = Array.isArray(parsed?.warningSigns)
    ? parsed.warningSigns
        .filter((w) => w && CATEGORY_IDS.includes(w.category))
        .map((w) => ({
          category: w.category,
          severity: ['high', 'medium', 'low'].includes(w.severity) ? w.severity : 'medium',
          title: sanitizeNonAccusatory(String(w.title || 'Document warning sign')),
          explanation: sanitizeNonAccusatory(String(w.explanation || '')),
          quotedSource:
            typeof w.quotedSource === 'string' && w.quotedSource.trim()
              ? w.quotedSource.trim()
              : 'Not explicitly printed in the document.',
        }))
    : [];

  // Ensure all 5 required categories appear in checksRun
  const rawChecks = new Map();
  if (Array.isArray(parsed?.checksRun)) {
    for (const c of parsed.checksRun) {
      if (c && CATEGORY_IDS.includes(c.category)) {
        rawChecks.set(c.category, {
          category: c.category,
          status: ['warning_sign', 'clear', 'not_applicable'].includes(c.status)
            ? c.status
            : 'not_applicable',
          note: sanitizeNonAccusatory(String(c.note || '')),
        });
      }
    }
  }

  let impliedRateAnalysis = null;

  if (
    Number.isFinite(loanAmount) &&
    loanAmount > 0 &&
    Number.isInteger(tenureMonths) &&
    tenureMonths >= 1 &&
    tenureMonths <= 600 &&
    Number.isFinite(statedEmi) &&
    statedEmi > 0
  ) {
    const impliedTotalFromEmi = round2(statedEmi * tenureMonths);
    let impliedReducingAprPct = null;

    if (impliedTotalFromEmi >= loanAmount) {
      try {
        const cashFlows = [loanAmount, ...Array(tenureMonths).fill(-statedEmi)];
        impliedReducingAprPct = round2(solveMonthlyIrr(cashFlows) * 12 * 100);
      } catch {
        impliedReducingAprPct = null;
      }
    }

    const differencePctPoints =
      impliedReducingAprPct !== null && printedRatePct !== null && Number.isFinite(printedRatePct)
        ? round2(impliedReducingAprPct - printedRatePct)
        : null;

    impliedRateAnalysis = {
      loanAmount: round2(loanAmount),
      tenureMonths,
      statedEmi: round2(statedEmi),
      printedRatePct: printedRatePct !== null && Number.isFinite(printedRatePct) ? round2(printedRatePct) : null,
      printedRateType: pf.printedRateType === 'flat' || pf.printedRateType === 'reducing' ? pf.printedRateType : null,
      impliedReducingAprPct,
      differencePctPoints,
      impliedTotalFromEmi,
      statedTotalPayable:
        statedTotalPayable !== null && Number.isFinite(statedTotalPayable)
          ? round2(statedTotalPayable)
          : null,
    };

    // Cross-check 1: printed rate vs implied reducing rate from stated EMI
    if (differencePctPoints !== null && Math.abs(differencePctPoints) >= 0.75) {
      const hasRateWarning = warningSigns.some((w) => w.category === 'printed_rate_vs_emi');
      const quoteParts = [pf.rateQuote, pf.emiQuote].filter(
        (q) => typeof q === 'string' && q.trim().length > 0
      );
      const exactDetail = `For a loan of Rs ${Math.round(loanAmount).toLocaleString('en-IN')} over ${tenureMonths} months, an EMI of Rs ${statedEmi.toLocaleString('en-IN')} implies a reducing-balance rate of ${impliedReducingAprPct.toFixed(2)}% p.a., which differs from the printed ${printedRatePct.toFixed(2)}% rate by ${Math.abs(differencePctPoints).toFixed(2)} percentage points.`;

      if (!hasRateWarning) {
        warningSigns.unshift({
          category: 'printed_rate_vs_emi',
          severity: Math.abs(differencePctPoints) >= 3 ? 'high' : 'medium',
          title: `Stated EMI implies ${impliedReducingAprPct.toFixed(2)}% p.a. vs printed ${printedRatePct.toFixed(2)}%`,
          explanation: `${exactDetail} Ask the lender to clarify whether the quoted rate is flat or includes additional charges inside the EMI.`,
          quotedSource:
            quoteParts.length > 0
              ? quoteParts.join(' | ')
              : `Printed rate ${printedRatePct.toFixed(2)}% and stated EMI Rs ${statedEmi.toLocaleString('en-IN')}`,
        });
      }
      rawChecks.set('printed_rate_vs_emi', {
        category: 'printed_rate_vs_emi',
        status: 'warning_sign',
        note: exactDetail,
      });
    }

    // Cross-check 2: stated EMI × tenure vs stated total payable
    if (
      statedTotalPayable !== null &&
      Number.isFinite(statedTotalPayable) &&
      statedTotalPayable > 0 &&
      Math.abs(impliedTotalFromEmi - statedTotalPayable) > Math.max(100, statedTotalPayable * 0.01)
    ) {
      const hasTotalsWarning = warningSigns.some((w) => w.category === 'totals_mismatch');
      const diffInr = round2(Math.abs(impliedTotalFromEmi - statedTotalPayable));
      const detail = `EMI (Rs ${statedEmi.toLocaleString('en-IN')}) × ${tenureMonths} months equals Rs ${impliedTotalFromEmi.toLocaleString('en-IN')}, which differs from the printed total payable of Rs ${statedTotalPayable.toLocaleString('en-IN')} by Rs ${diffInr.toLocaleString('en-IN')}.`;
      if (!hasTotalsWarning) {
        warningSigns.push({
          category: 'totals_mismatch',
          severity: diffInr >= 1000 ? 'high' : 'medium',
          title: 'Stated EMI schedule does not match printed total payable',
          explanation: `${detail} Ask the lender for a reconciled repayment schedule before signing.`,
          quotedSource: pf.emiQuote || `Stated EMI Rs ${statedEmi.toLocaleString('en-IN')} vs Total Rs ${statedTotalPayable.toLocaleString('en-IN')}`,
        });
      }
      rawChecks.set('totals_mismatch', {
        category: 'totals_mismatch',
        status: 'warning_sign',
        note: detail,
      });
    }
  }

  // Reconcile checksRun statuses with warningSigns list
  const checksRun = DOCUMENT_CHECK_CATEGORIES.map((cat) => {
    const existing = rawChecks.get(cat.id);
    const hasWarning = warningSigns.some((w) => w.category === cat.id);
    if (existing) {
      return {
        category: cat.id,
        label: cat.label,
        status: hasWarning ? 'warning_sign' : existing.status,
        note: existing.note || (hasWarning ? 'Warning sign flagged below.' : 'No inconsistency noted.'),
      };
    }
    return {
      category: cat.id,
      label: cat.label,
      status: hasWarning ? 'warning_sign' : 'not_applicable',
      note: hasWarning ? 'Warning sign flagged below.' : 'Not enough figures in the document to test this item.',
    };
  });

  // Sort warning signs: high -> medium -> low
  const severityOrder = { high: 0, medium: 1, low: 2 };
  warningSigns.sort((a, b) => (severityOrder[a.severity] ?? 2) - (severityOrder[b.severity] ?? 2));

  const lenderName =
    typeof parsed?.lenderName === 'string' && parsed.lenderName.trim()
      ? parsed.lenderName.trim()
      : null;

  const summary = sanitizeNonAccusatory(
    typeof parsed?.summary === 'string' && parsed.summary.trim()
      ? parsed.summary
      : warningSigns.length > 0
        ? `Found ${warningSigns.length} warning sign${warningSigns.length === 1 ? '' : 's'} to verify directly with the lender before signing.`
        : 'No internal inconsistencies were flagged across the five self-consistency checks. Still verify the lender independently on the RBI website.'
  );

  return {
    lenderName,
    summary,
    checksRun,
    warningSigns,
    impliedRateAnalysis,
    rbiVerification: buildRbiVerification(lenderName),
    disclaimer: DISCLAIMER_TEXT,
  };
}

export async function runDocumentCheck({ buffer, mimeType }) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new ExtractionConfigError(
      'GEMINI_API_KEY is not configured on the server. Set GEMINI_API_KEY in .env and restart the server to run Document Check.'
    );
  }

  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  const cacheKey = hashDocumentKey('doccheck', model, mimeType, buffer);
  const cached = getCachedDocResult(cacheKey);
  if (cached) {
    return {
      ...cached,
      meta: {
        cached: true,
        durationMs: 1,
      },
    };
  }

  const ai = getGeminiClient(apiKey);
  const startedAt = performance.now();

  let response;
  try {
    response = await ai.models.generateContent({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            { text: DOCUMENT_CHECK_PROMPT },
            {
              inlineData: {
                mimeType,
                data: buffer.toString('base64'),
              },
            },
          ],
        },
      ],
      config: {
        temperature: 0,
        maxOutputTokens: 1800,
        responseMimeType: 'application/json',
        responseSchema: DOCUMENT_CHECK_RESPONSE_SCHEMA,
        ...buildFastMediaConfig(model),
      },
    });
  } catch (err) {
    const rawMsg = String(err?.message || err);
    const safeMsg = apiKey ? rawMsg.split(apiKey).join('[REDACTED]') : rawMsg;
    console.error(`Gemini document check failed (model=${model}):`, safeMsg);

    if (/API_KEY_INVALID|API key not valid|PERMISSION_DENIED/i.test(rawMsg)) {
      throw new ExtractionError(
        'The server rejected the configured GEMINI_API_KEY. Verify the key in your environment and try again.',
        502
      );
    }
    if (/NOT_FOUND|no longer available|is not found/i.test(rawMsg) || err?.status === 404) {
      throw new ExtractionError(
        `The configured Gemini model ("${model}") is unavailable for this API key. Set GEMINI_MODEL=gemini-3.5-flash-lite in .env and restart the server.`,
        502
      );
    }
    if (/RESOURCE_EXHAUSTED|quota|429/i.test(rawMsg)) {
      throw new ExtractionError(
        'The Gemini API rate limit or quota was reached. Wait a minute and retry.',
        429
      );
    }
    throw new ExtractionError(
      'Could not complete Document Check with Gemini right now. Confirm the file is legible and retry.',
      502
    );
  }

  const rawText = response?.text;
  if (!rawText) {
    throw new ExtractionError(
      'Gemini returned an empty response for Document Check. Upload a clearer PDF or photo and retry.',
      502
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ExtractionError(
      'Gemini returned Document Check output that could not be parsed. Retry with a clearer document.',
      502
    );
  }

  const durationMs = Math.round(performance.now() - startedAt);
  const result = {
    model,
    ...augmentDocumentCheckWithMath(parsed),
    meta: {
      cached: false,
      durationMs,
    },
  };
  setCachedDocResult(cacheKey, result);
  return result;
}
