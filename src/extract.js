/**
 * Server-only Gemini extraction module.
 * Reads GEMINI_API_KEY and GEMINI_MODEL from environment variables.
 * Uses temperature: 0 and structured JSON responseSchema.
 */

import { Type } from '@google/genai';
import {
  DEFAULT_GEMINI_MODEL,
  buildFastMediaConfig,
  getCachedDocResult,
  getGeminiClient,
  hashDocumentKey,
  setCachedDocResult,
} from './geminiClient.js';

const DEFAULT_MODEL = DEFAULT_GEMINI_MODEL;

export const EXTRACTION_FIELD_NAMES = [
  'loanAmount',
  'tenureMonths',
  'annualRatePct',
  'rateType',
  'processingFeeAmount',
  'processingFeePct',
  'documentationFee',
  'adminFee',
  'otherUpfrontCharges',
  'gstPct',
  'insurancePremium',
  'insuranceDeducted',
  'monthlyCharge',
  'prepaymentChargePct',
  'penaltyTerms',
  'autoDebitMandate',
];

function fieldSchema(valueSchema) {
  return {
    type: Type.OBJECT,
    properties: {
      value: {
        ...valueSchema,
        nullable: true,
      },
      source: {
        type: Type.STRING,
        nullable: true,
        description:
          'Shortest exact supporting phrase copied verbatim from the document in its original language (English or Hindi). Null if value is null.',
      },
    },
    required: ['value', 'source'],
  };
}

export const EXTRACTION_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    loanAmount: fieldSchema({
      type: Type.NUMBER,
      description: 'Principal loan amount sanctioned as a plain INR number. Null if not stated.',
    }),
    tenureMonths: fieldSchema({
      type: Type.NUMBER,
      description: 'Loan tenure converted to months (e.g., 2 years = 24). Null if not stated.',
    }),
    annualRatePct: fieldSchema({
      type: Type.NUMBER,
      description: 'Annual interest rate percentage as a plain number (e.g., 14.5 for 14.5% p.a.). Null if not stated.',
    }),
    rateType: fieldSchema({
      type: Type.STRING,
      enum: ['flat', 'reducing'],
      description: 'Interest rate type: "flat" or "reducing". Null if the document does not clearly state it.',
    }),
    processingFeeAmount: fieldSchema({
      type: Type.NUMBER,
      description: 'Fixed processing fee in INR as a plain number. Null if only given as a percentage or not stated.',
    }),
    processingFeePct: fieldSchema({
      type: Type.NUMBER,
      description: 'Processing fee percentage as a plain number (e.g., 2 for 2%). Null if only given as a flat INR amount or not stated.',
    }),
    documentationFee: fieldSchema({
      type: Type.NUMBER,
      description: 'Documentation or login fee in INR as a plain number. Null if not stated.',
    }),
    adminFee: fieldSchema({
      type: Type.NUMBER,
      description: 'Administrative or stamp/handling fee explicitly named as admin fee in INR. Null if not stated.',
    }),
    otherUpfrontCharges: fieldSchema({
      type: Type.NUMBER,
      description: 'Sum of any other one-time upfront charges in INR (stamp duty, CERSAI, valuation, etc.) deducted or payable upfront. Null if none stated.',
    }),
    gstPct: fieldSchema({
      type: Type.NUMBER,
      description: 'GST percentage stated on fees (e.g., 18 for 18% GST). Null if not stated.',
    }),
    insurancePremium: fieldSchema({
      type: Type.NUMBER,
      description: 'Loan protection or credit life insurance premium in INR as a plain number. Null if not stated.',
    }),
    insuranceDeducted: fieldSchema({
      type: Type.BOOLEAN,
      description: 'True if insurance premium is deducted from loan disbursal, false if paid separately or added to the first instalment. Null if not stated or no insurance.',
    }),
    monthlyCharge: fieldSchema({
      type: Type.NUMBER,
      description: 'Any recurring extra monthly fee/charge in INR beyond principal and interest EMI. Null if not stated.',
    }),
    prepaymentChargePct: fieldSchema({
      type: Type.NUMBER,
      description: 'Prepayment or foreclosure charge percentage as a plain number (e.g., 4 for 4%). Null if not stated.',
    }),
    penaltyTerms: fieldSchema({
      type: Type.STRING,
      description: 'One short English sentence summarizing late payment, penal interest, or ECS/NACH bounce penalties. Null if not stated.',
    }),
    autoDebitMandate: fieldSchema({
      type: Type.BOOLEAN,
      description: 'True if the document mentions an auto-debit, NACH, e-NACH, ECS, or standing instruction mandate. Null if not stated.',
    }),
  },
  required: EXTRACTION_FIELD_NAMES,
};

const EXTRACTION_PROMPT = [
  'You are extracting factual terms from an Indian loan offer, Key Fact Statement (KFS), or sanction letter.',
  'The document may be in English, Hindi, or a mix of both.',
  'Strict rules:',
  '1. Return ONLY values explicitly stated in the document. Never guess, infer, calculate, or invent missing values.',
  '2. If a field is not clearly stated, set BOTH value and source to null.',
  '3. Express all monetary amounts as plain INR numbers without currency symbols, commas, or words like "Rs", "₹", "INR", or "lakh" (convert lakh/crore if explicitly written, e.g., "1.5 lakh" -> 150000).',
  '4. For tenureMonths, convert years to months (e.g., "2 years" or "2 वर्ष" -> 24).',
  '5. For rateType, return "flat" or "reducing" ONLY if the document explicitly says flat / reducing / diminishing (or Hindi equivalents such as फ्लैट / घटती शेष राशि). Otherwise return null.',
  '6. For gstPct, return the GST percentage number only if explicitly stated (do NOT assume 18%).',
  '7. For penaltyTerms, summarize any late payment or bounce penalty clause in ONE short English sentence, while keeping source as the exact original phrase from the document.',
  '8. For every non-null value, source MUST be the shortest exact supporting phrase copied verbatim in the original language (English or Hindi) as printed in the document.',
  '9. Do not include advice, opinions, or commentary.',
].join('\n');

export class ExtractionConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ExtractionConfigError';
    this.statusCode = 503;
  }
}

export class ExtractionError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.name = 'ExtractionError';
    this.statusCode = statusCode;
  }
}

function normalizeExtractedField(name, rawField) {
  if (!rawField || typeof rawField !== 'object') {
    return { value: null, source: null };
  }

  let value = rawField.value === undefined ? null : rawField.value;
  let source = typeof rawField.source === 'string' && rawField.source.trim()
    ? rawField.source.trim()
    : null;

  if (value === null) {
    return { value: null, source: null };
  }

  if (name === 'rateType') {
    const normalized = String(value).toLowerCase().trim();
    if (normalized !== 'flat' && normalized !== 'reducing') {
      return { value: null, source: null };
    }
    value = normalized;
  } else if (name === 'insuranceDeducted' || name === 'autoDebitMandate') {
    if (typeof value !== 'boolean') {
      return { value: null, source: null };
    }
  } else if (name === 'penaltyTerms') {
    value = String(value).trim() || null;
    if (value === null) source = null;
  } else {
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) {
      return { value: null, source: null };
    }
    value = num;
  }

  return { value, source };
}

export function normalizeExtractionPayload(raw) {
  const fields = {};
  for (const name of EXTRACTION_FIELD_NAMES) {
    fields[name] = normalizeExtractedField(name, raw?.[name]);
  }
  return fields;
}

export async function extractLoanOffer({ buffer, mimeType }) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new ExtractionConfigError(
      'GEMINI_API_KEY is not configured on the server. Set GEMINI_API_KEY in your environment (or .env file) and restart the server, or use "Enter numbers by hand".'
    );
  }

  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  const cacheKey = hashDocumentKey('extract', model, mimeType, buffer);
  const cached = getCachedDocResult(cacheKey);
  if (cached) {
    return {
      ...cached,
      meta: {
        ...cached.meta,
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
            { text: EXTRACTION_PROMPT },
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
        maxOutputTokens: 1400,
        responseMimeType: 'application/json',
        responseSchema: EXTRACTION_RESPONSE_SCHEMA,
        ...buildFastMediaConfig(model),
      },
    });
  } catch (err) {
    const rawMsg = String(err?.message || err);
    const safeMsg = apiKey ? rawMsg.split(apiKey).join('[REDACTED]') : rawMsg;
    console.error(`Gemini extraction failed (model=${model}):`, safeMsg);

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
        'The Gemini API rate limit or quota was reached. Wait a minute and retry, or use "Enter numbers by hand".',
        429
      );
    }
    throw new ExtractionError(
      'Could not read this document with Gemini right now. Confirm the file is legible and retry, or use "Enter numbers by hand".',
      502
    );
  }

  const rawText = response?.text;
  if (!rawText) {
    throw new ExtractionError(
      'Gemini returned an empty response for this file. Upload a clearer PDF or photo, or use "Enter numbers by hand".',
      502
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ExtractionError(
      'Gemini returned data that could not be parsed. Retry with a clearer document, or use "Enter numbers by hand".',
      502
    );
  }

  const fields = normalizeExtractionPayload(parsed);
  const foundCount = EXTRACTION_FIELD_NAMES.filter((k) => fields[k].value !== null).length;
  const durationMs = Math.round(performance.now() - startedAt);

  const result = {
    model,
    fields,
    meta: {
      foundCount,
      totalFields: EXTRACTION_FIELD_NAMES.length,
      cached: false,
      durationMs,
    },
  };

  setCachedDocResult(cacheKey, result);
  return result;
}
