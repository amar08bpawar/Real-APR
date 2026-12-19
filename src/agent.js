/**
 * Server-only Loan Agent using Gemini Function Calling with mandatory
 * human-in-the-loop approval before EVERY tool execution.
 *
 * Tools:
 *   1. extract_terms
 *   2. calculate_apr
 *   3. score_risk
 *   4. compare_offers
 *   5. draft_lender_questions
 *
 * Safety rules:
 * - Never sends messages, never signs documents, never advises whether to borrow.
 * - All APR, risk-score, and ranking calculations run deterministically in plain JS.
 * - Every tool call is displayed and requires explicit user approval before running.
 */

import crypto from 'node:crypto';
import {
  Type,
  FunctionCallingConfigMode,
  createPartFromFunctionResponse,
} from '@google/genai';
import { calculateRealApr, round2, ValidationError } from './apr.js';
import {
  extractLoanOffer,
  EXTRACTION_FIELD_NAMES,
  ExtractionConfigError,
  ExtractionError,
} from './extract.js';
import {
  DEFAULT_GEMINI_MODEL,
  buildFastThinkingConfig,
  getGeminiClient,
} from './geminiClient.js';
import { calculateLoanRiskScore, DISCLAIMER_TEXT } from './risk.js';

const DEFAULT_MODEL = DEFAULT_GEMINI_MODEL;
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 50;
const MAX_AGENT_TURNS = 16;

const sessions = new Map();

export const AGENT_TOOL_NAMES = Object.freeze([
  'extract_terms',
  'calculate_apr',
  'score_risk',
  'compare_offers',
  'draft_lender_questions',
]);

export const AGENT_FUNCTION_DECLARATIONS = [
  {
    name: 'extract_terms',
    description:
      'Extract structured loan terms and verbatim document quotes for one uploaded or manually entered offer.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        offerId: {
          type: Type.STRING,
          description: 'Offer identifier such as "offer-1", "offer-2", or "offer-3".',
        },
      },
      required: ['offerId'],
    },
  },
  {
    name: 'calculate_apr',
    description:
      'Run the deterministic Real APR calculator (plain code, not an LLM) on the user-reviewed terms of one offer.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        offerId: {
          type: Type.STRING,
          description: 'Offer identifier whose user-confirmed terms should be calculated.',
        },
      },
      required: ['offerId'],
    },
  },
  {
    name: 'score_risk',
    description:
      'Compute the deterministic 0–100 Loan Risk Score (Low/Medium/High cost risk with factor points) for a calculated offer.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        offerId: {
          type: Type.STRING,
          description: 'Offer identifier that already has a calculated Real APR.',
        },
      },
      required: ['offerId'],
    },
  },
  {
    name: 'compare_offers',
    description:
      'Deterministically rank 2–3 calculated loan offers from lowest to highest Real APR and compute exact APR, fee, and cost differences.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        offerIds: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'List of calculated offerIds to compare and rank by Real APR.',
        },
      },
      required: ['offerIds'],
    },
  },
  {
    name: 'draft_lender_questions',
    description:
      'Draft factual, neutral questions for the borrower to ask a lender about fees, rate type, insurance, prepayment, or missing disclosures. Draft only — never sends messages.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        offerId: {
          type: Type.STRING,
          description: 'Offer identifier to draft lender questions for.',
        },
        focusAreas: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description:
            'Optional short list of specific fee/clause areas observed in this offer to cover in the drafted questions.',
        },
      },
      required: ['offerId'],
    },
  },
];

const AGENT_SYSTEM_INSTRUCTION = [
  'You are the Real APR Loan Comparison Agent for Indian borrowers.',
  'You compare 2 to 3 loan offers strictly by calling your 5 registered tools in sequence:',
  '  Phase 1: Call extract_terms for every offer.',
  '  Phase 2: Call calculate_apr for every offer.',
  '  Phase 3: Call score_risk for every calculated offer.',
  '  Phase 4: Call compare_offers with all calculated offerIds.',
  '  Phase 5: Call draft_lender_questions for every calculated offer.',
  '  Phase 6: After all tool phases finish, write a concise, plain-English factual summary explaining the ranking by Real APR and the exact cost and risk differences between the offers.',
  '',
  'CRITICAL RULES:',
  '- NEVER ask the user for confirmation or approval in plain text between phases. The application UI automatically pauses before EVERY tool call you emit so the borrower can review, edit, and approve or skip it.',
  '- When tool calls are enabled for the current phase, emit tool calls for ALL remaining offers in that phase immediately (do not stop to ask permission in text).',
  '- NEVER compute APR, EMI, or risk scores in your own head — always use the deterministic tool outputs.',
  '- NEVER advise the user whether to borrow, never tell them which loan they "should" pick, and never claim to send messages, email lenders, or sign anything.',
  '- Keep your final Phase 6 explanation factual, structured, and easy for a non-expert borrower in India to read.',
].join('\n');

/**
 * Deterministic offer comparison & ranking strictly by Real APR ascending.
 */
export function compareLoanOffers(offersList) {
  const valid = offersList.filter((o) => o && o.calculation && o.calculation.real);
  if (valid.length < 2) {
    throw new ValidationError('At least 2 offers must have calculated Real APR values before comparing.');
  }

  const sorted = [...valid].sort((a, b) => {
    const aprDiff = a.calculation.real.aprPct - b.calculation.real.aprPct;
    if (Math.abs(aprDiff) > 1e-9) return aprDiff;
    return a.calculation.real.totalCostOfCredit - b.calculation.real.totalCostOfCredit;
  });

  const best = sorted[0];
  const highest = sorted[sorted.length - 1];

  const ranked = sorted.map((offer, index) => {
    const calc = offer.calculation;
    const risk = offer.riskScore || calc.riskScore || null;
    return {
      rank: index + 1,
      offerId: offer.offerId,
      label: offer.label,
      realAprPct: calc.real.aprPct,
      realEarPct: calc.real.earPct,
      advertisedAprPct: calc.advertised.aprPct,
      statedRatePct: calc.inputs.annualRatePct,
      rateType: calc.inputs.rateType,
      aprGapPctPoints: calc.gap.aprPctPoints,
      emi: calc.real.emi,
      monthlyOutflow: calc.real.monthlyOutflow,
      netDisbursed: calc.real.netDisbursed,
      upfrontDeductions: calc.real.upfrontDeductions,
      upfrontDeductionsPct: calc.real.upfrontDeductionsPct,
      totalCostOfCredit: calc.real.totalCostOfCredit,
      totalRepaid: calc.real.totalRepaid,
      riskScore: risk ? risk.score : null,
      riskLevel: risk ? risk.level : null,
      riskLabel: risk ? risk.label : null,
      redFlagCount: Array.isArray(calc.redFlags) ? calc.redFlags.length : 0,
      deltaAprVsLowestPctPoints: round2(calc.real.aprPct - best.calculation.real.aprPct),
      deltaTotalCostVsLowestInr: round2(
        calc.real.totalCostOfCredit - best.calculation.real.totalCostOfCredit
      ),
      deltaNetReceivedVsLowestInr: round2(
        calc.real.netDisbursed - best.calculation.real.netDisbursed
      ),
    };
  });

  return {
    rankedBy: 'realAprPct (lowest to highest)',
    lowestRealAprOfferId: best.offerId,
    lowestRealAprLabel: best.label,
    highestRealAprOfferId: highest.offerId,
    highestRealAprLabel: highest.label,
    aprSpreadPctPoints: round2(highest.calculation.real.aprPct - best.calculation.real.aprPct),
    totalCostSpreadInr: round2(
      highest.calculation.real.totalCostOfCredit - best.calculation.real.totalCostOfCredit
    ),
    ranked,
    disclaimer: DISCLAIMER_TEXT,
  };
}

/**
 * Deterministic neutral lender question drafter based on calculated terms, red flags, and risk score.
 * Draft only — never sends messages or signs anything.
 */
export function draftQuestionsForOffer(offer, focusAreas = []) {
  const calc = offer?.calculation;
  if (!calc) {
    throw new ValidationError(`Offer "${offer?.label || offer?.offerId}" has not been calculated yet.`);
  }

  const questions = [];
  const { inputs, real, breakdown } = calc;

  questions.push(
    `Please share the complete RBI-mandated Key Fact Statement (KFS) showing the annualised APR (${real.aprPct.toFixed(2)}% as calculated from these figures), net amount disbursed (Rs ${Math.round(real.netDisbursed).toLocaleString('en-IN')}), and total repayment schedule.`
  );

  if (inputs.rateType === 'flat') {
    questions.push(
      `This offer quotes ${inputs.annualRatePct.toFixed(2)}% on a flat-rate basis, which equals ${calc.advertised.aprPct.toFixed(2)}% reducing-balance APR before fees. Can you provide the reducing-balance interest rate and full amortization table?`
    );
  }

  if (real.upfrontDeductions > 0) {
    questions.push(
      `Upfront deductions total Rs ${Math.round(real.upfrontDeductions).toLocaleString('en-IN')} (${real.upfrontDeductionsPct.toFixed(2)}% of the loan, including GST). Can you itemize each fee and clarify whether any fee can be reduced or waived?`
    );
  }

  if (breakdown.insurancePremium > 0) {
    questions.push(
      `A loan-linked insurance premium of Rs ${Math.round(breakdown.insurancePremium).toLocaleString('en-IN')} is included (${breakdown.insuranceDeducted ? 'deducted from disbursal' : 'added to month 1'}). Is this insurance strictly optional, and can I opt out or choose my own insurer?`
    );
  }

  if (inputs.prepaymentChargePct !== null && inputs.prepaymentChargePct > 0) {
    questions.push(
      `Prepayment or foreclosure carries a ${inputs.prepaymentChargePct.toFixed(2)}% charge. Is there a lock-in period, and are partial prepayments allowed without penalty?`
    );
  } else {
    questions.push(
      'What are the exact foreclosure and part-prepayment charges and lock-in rules if I close the loan early?'
    );
  }

  if (inputs.autoDebitMandate) {
    questions.push(
      'Since an auto-debit (NACH / e-mandate) is required, what advance reminder is sent before each debit date and what are the exact bounce charges?'
    );
  }

  if (inputs.penaltyTerms) {
    questions.push(
      `Regarding late or bounce penalties ("${inputs.penaltyTerms}"), are penal charges billed separately without compounding interest, in line with RBI guidelines?`
    );
  }

  if (breakdown.monthlyCharge > 0) {
    questions.push(
      `What service does the recurring monthly extra charge of Rs ${breakdown.monthlyCharge.toLocaleString('en-IN')}/month cover, and can it be removed?`
    );
  }

  // Add any missing-disclosure checks from extraction
  if (offer.extractedFields) {
    const missingKeyClauses = ['prepaymentChargePct', 'penaltyTerms', 'gstPct'].filter(
      (k) => offer.extractedFields[k]?.value === null
    );
    if (missingKeyClauses.length > 0 && questions.length < 7) {
      questions.push(
        'Some standard disclosures (such as exact GST breakup, prepayment terms, or late-fee caps) were not stated in the uploaded quote. Can you confirm them in writing before signing?'
      );
    }
  }

  // Incorporate distinct focus areas passed by Gemini if not already covered
  if (Array.isArray(focusAreas)) {
    for (const rawTopic of focusAreas.slice(0, 2)) {
      const topic = String(rawTopic || '').trim();
      if (topic && questions.length < 8) {
        const lower = topic.toLowerCase();
        const alreadyMentioned = questions.some((q) => q.toLowerCase().includes(lower));
        if (!alreadyMentioned) {
          questions.push(`Please confirm in writing the exact terms and rupee impact of: ${topic}.`);
        }
      }
    }
  }

  return {
    offerId: offer.offerId,
    label: offer.label,
    draftOnly: true,
    notice: 'Draft questions for your own use. Real APR never sends messages or signs anything.',
    questions,
  };
}

function purgeExpiredSessions() {
  const now = Date.now();
  for (const [id, sess] of sessions.entries()) {
    if (now - sess.updatedAt > SESSION_TTL_MS) {
      clearOfferBuffers(sess);
      sessions.delete(id);
    }
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    clearOfferBuffers(sessions.get(oldestKey));
    sessions.delete(oldestKey);
  }
}

function clearOfferBuffers(session) {
  if (!session?.offers) return;
  for (const offer of Object.values(session.offers)) {
    offer.buffer = null;
  }
}

function extractPlainValuesFromFields(fields = {}) {
  const values = {};
  for (const name of EXTRACTION_FIELD_NAMES) {
    values[name] = fields[name]?.value ?? null;
  }
  return values;
}

function describeToolCall(fc, session) {
  const args = fc.args || {};
  const offer = args.offerId ? session.offers[args.offerId] : null;
  const label = offer ? offer.label : args.offerId || 'selected offers';

  switch (fc.name) {
    case 'extract_terms':
      return {
        title: `Extract terms from ${label}`,
        description: offer?.mode === 'file'
          ? `Read "${offer.filename}" on the server with Gemini to extract loan amount, tenure, interest rate, fees, GST, and risk clauses.`
          : `Load the manually entered figures for ${label} into the comparison workspace.`,
      };
    case 'calculate_apr':
      return {
        title: `Calculate Real APR for ${label}`,
        description: `Run deterministic bisection IRR math (plain JS, not AI) on the reviewed values for ${label}. Review or edit any highlighted numbers below before approving.`,
      };
    case 'score_risk':
      return {
        title: `Score cost risk (0–100) for ${label}`,
        description: `Run the deterministic Loan Risk Score across APR gap, upfront deductions, rate type, prepayment, bundled insurance${session.monthlyIncome ? ', and EMI-to-income ratio' : ''}.`,
      };
    case 'compare_offers':
      return {
        title: 'Compare and rank all offers by Real APR',
        description:
          'Deterministically sort all calculated offers from lowest to highest Real APR and compute exact rupee and percentage-point differences.',
      };
    case 'draft_lender_questions':
      return {
        title: `Draft questions to ask ${label}`,
        description: `Prepare factual, copy-ready questions based on ${label}'s fees, missing disclosures, and red flags. Draft only — nothing is ever sent.`,
      };
    default:
      return {
        title: `Run ${fc.name}`,
        description: 'Proposed agent tool step awaiting your approval.',
      };
  }
}

function buildClientView(session) {
  const offersSummary = session.offerOrder.map((id) => {
    const o = session.offers[id];
    return {
      offerId: o.offerId,
      label: o.label,
      mode: o.mode,
      filename: o.filename || null,
      extracted: Boolean(o.extractedFields),
      values: o.confirmedValues || null,
      sources: o.extractedFields
        ? Object.fromEntries(
            EXTRACTION_FIELD_NAMES.map((k) => [k, o.extractedFields[k]?.source ?? null])
          )
        : null,
      calculation: o.calculation || null,
      riskScore: o.riskScore || null,
      draftedQuestions: o.draftedQuestions || null,
    };
  });

  const pendingCalls = (session.pendingCalls || []).map((fc) => {
    const desc = describeToolCall(fc, session);
    const offer = fc.args?.offerId ? session.offers[fc.args.offerId] : null;
    return {
      callId: fc.id || `${fc.name}-${fc.args?.offerId || 'all'}`,
      name: fc.name,
      args: fc.args || {},
      title: desc.title,
      description: desc.description,
      needsValueReview: fc.name === 'calculate_apr' && Boolean(offer),
      reviewOfferId: fc.name === 'calculate_apr' && offer ? offer.offerId : null,
      reviewOfferLabel: fc.name === 'calculate_apr' && offer ? offer.label : null,
    };
  });

  return {
    sessionId: session.sessionId,
    model: session.model,
    status: session.status, // 'awaiting_approval' | 'completed' | 'cancelled'
    turnCount: session.turnCount,
    monthlyIncome: session.monthlyIncome,
    pendingCalls,
    completedSteps: session.completedSteps,
    offers: offersSummary,
    comparison: session.comparison || null,
    finalExplanation: session.finalExplanation || null,
    guardrails: {
      sendsMessages: false,
      signsDocuments: false,
      advisesBorrowing: false,
      notice: 'Every step requires your approval. Real APR never sends messages, signs anything, or advises whether to borrow.',
    },
    disclaimer: DISCLAIMER_TEXT,
  };
}

function determineNextPhaseToolConfig(session) {
  const offers = session.offerOrder.map((id) => session.offers[id]);
  const isSkipped = (tool, key = 'all') => session.skippedKeys.has(`${tool}:${key}`);

  const needExtract = offers.filter(
    (o) => !o.extractedFields && !isSkipped('extract_terms', o.offerId)
  );
  if (needExtract.length > 0) {
    return {
      mode: FunctionCallingConfigMode.ANY,
      allowedFunctionNames: ['extract_terms'],
    };
  }

  const needCalc = offers.filter(
    (o) => o.extractedFields && !o.calculation && !isSkipped('calculate_apr', o.offerId)
  );
  if (needCalc.length > 0) {
    return {
      mode: FunctionCallingConfigMode.ANY,
      allowedFunctionNames: ['calculate_apr'],
    };
  }

  const needRisk = offers.filter(
    (o) => o.calculation && !o.riskScore && !isSkipped('score_risk', o.offerId)
  );
  if (needRisk.length > 0) {
    return {
      mode: FunctionCallingConfigMode.ANY,
      allowedFunctionNames: ['score_risk'],
    };
  }

  const calculatedCount = offers.filter((o) => Boolean(o.calculation)).length;
  if (calculatedCount >= 2 && !session.comparison && !isSkipped('compare_offers', 'all')) {
    return {
      mode: FunctionCallingConfigMode.ANY,
      allowedFunctionNames: ['compare_offers'],
    };
  }

  const needQuestions = offers.filter(
    (o) => o.calculation && !o.draftedQuestions && !isSkipped('draft_lender_questions', o.offerId)
  );
  if (needQuestions.length > 0) {
    return {
      mode: FunctionCallingConfigMode.ANY,
      allowedFunctionNames: ['draft_lender_questions'],
    };
  }

  // All phases completed or skipped — generate final plain-English comparison explanation
  return {
    mode: FunctionCallingConfigMode.NONE,
  };
}

async function callAgentModel(session) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new ExtractionConfigError(
      'GEMINI_API_KEY is not configured on the server. Set GEMINI_API_KEY in .env and restart the server to run the Loan Agent.'
    );
  }

  const ai = getGeminiClient(apiKey);
  const phaseConfig = determineNextPhaseToolConfig(session);
  const thinkingConfig = buildFastThinkingConfig(session.model);
  const functionCallingConfig =
    phaseConfig.mode === FunctionCallingConfigMode.NONE
      ? { mode: FunctionCallingConfigMode.NONE }
      : {
          mode: phaseConfig.mode,
          allowedFunctionNames: phaseConfig.allowedFunctionNames,
        };

  let response;
  try {
    response = await ai.models.generateContent({
      model: session.model,
      contents: session.contents,
      config: {
        temperature: 0,
        systemInstruction: AGENT_SYSTEM_INSTRUCTION,
        tools: [{ functionDeclarations: AGENT_FUNCTION_DECLARATIONS }],
        toolConfig: { functionCallingConfig },
        ...(thinkingConfig ? { thinkingConfig } : {}),
      },
    });
  } catch (err) {
    const rawMsg = String(err?.message || err);
    const safeMsg = apiKey ? rawMsg.split(apiKey).join('[REDACTED]') : rawMsg;
    console.error(`Loan Agent Gemini turn failed (model=${session.model}):`, safeMsg);
    if (/API_KEY_INVALID|API key not valid|PERMISSION_DENIED/i.test(rawMsg)) {
      throw new ExtractionError(
        'The server rejected the configured GEMINI_API_KEY. Verify the key in your environment and try again.',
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
      'The Loan Agent could not reach Gemini right now. Retry in a moment.',
      502
    );
  }

  session.turnCount += 1;
  session.updatedAt = Date.now();

  const functionCalls = Array.isArray(response?.functionCalls) ? response.functionCalls : [];
  const modelContent = response?.candidates?.[0]?.content || null;

  if (functionCalls.length > 0 && session.turnCount < MAX_AGENT_TURNS) {
    session.pendingModelContent = modelContent;
    session.pendingCalls = functionCalls;
    session.status = 'awaiting_approval';
  } else {
    if (modelContent) {
      session.contents.push(modelContent);
    }
    session.pendingModelContent = null;
    session.pendingCalls = [];
    session.status = 'completed';
    session.finalExplanation = (response?.text || '').trim() || buildFallbackSummary(session);
    clearOfferBuffers(session);
  }

  return buildClientView(session);
}

function buildFallbackSummary(session) {
  if (session.comparison?.ranked?.length >= 2) {
    const first = session.comparison.ranked[0];
    const last = session.comparison.ranked[session.comparison.ranked.length - 1];
    return `${first.label} has the lowest calculated Real APR at ${first.realAprPct.toFixed(2)}%, compared to ${last.label} at ${last.realAprPct.toFixed(2)}% (a spread of ${session.comparison.aprSpreadPctPoints.toFixed(2)} percentage points and Rs ${Math.round(session.comparison.totalCostSpreadInr).toLocaleString('en-IN')} in total cost of credit).`;
  }
  return 'Completed the approved Loan Agent steps. Review each offer table and drafted lender questions below.';
}

async function executeSingleTool(session, fc, approvedValuesByOffer = {}) {
  const args = fc.args || {};

  if (fc.name === 'extract_terms') {
    const offer = session.offers[args.offerId];
    if (!offer) {
      return { error: `Unknown offerId "${args.offerId}".` };
    }
    if (offer.mode === 'file') {
      if (!offer.buffer) {
        return { error: `Uploaded file for ${offer.label} is no longer in memory.` };
      }
      const extracted = await extractLoanOffer({
        buffer: offer.buffer,
        mimeType: offer.mimeType,
      });
      offer.extractedFields = extracted.fields;
      offer.confirmedValues = extractPlainValuesFromFields(extracted.fields);
      offer.buffer = null; // Release uploaded file bytes once extracted
      return {
        offerId: offer.offerId,
        label: offer.label,
        foundFieldsCount: extracted.meta.foundCount,
        totalFields: extracted.meta.totalFields,
        fields: extracted.fields,
      };
    }

    // Manual offer mode: wrap user-provided numbers as verified terms
    const fields = {};
    for (const k of EXTRACTION_FIELD_NAMES) {
      const val = offer.manualValues?.[k] ?? null;
      fields[k] = {
        value: val,
        source: val !== null && val !== '' ? 'Entered by borrower' : null,
      };
    }
    offer.extractedFields = fields;
    offer.confirmedValues = extractPlainValuesFromFields(fields);
    return {
      offerId: offer.offerId,
      label: offer.label,
      mode: 'manual',
      fields,
    };
  }

  if (fc.name === 'calculate_apr') {
    const offer = session.offers[args.offerId];
    if (!offer) {
      return { error: `Unknown offerId "${args.offerId}".` };
    }
    const edited = approvedValuesByOffer?.[offer.offerId];
    const mergedValues = {
      ...(offer.confirmedValues || {}),
      ...(edited || {}),
      monthlyIncome: session.monthlyIncome ?? null,
    };
    offer.confirmedValues = mergedValues;
    const calc = calculateRealApr(mergedValues);
    offer.calculation = calc;
    return {
      offerId: offer.offerId,
      label: offer.label,
      advertisedAprPct: calc.advertised.aprPct,
      realAprPct: calc.real.aprPct,
      realEarPct: calc.real.earPct,
      aprGapPctPoints: calc.gap.aprPctPoints,
      emi: calc.real.emi,
      monthlyOutflow: calc.real.monthlyOutflow,
      netDisbursed: calc.real.netDisbursed,
      upfrontDeductions: calc.real.upfrontDeductions,
      upfrontDeductionsPct: calc.real.upfrontDeductionsPct,
      totalCostOfCredit: calc.real.totalCostOfCredit,
      redFlagTitles: calc.redFlags.map((f) => f.title),
    };
  }

  if (fc.name === 'score_risk') {
    const offer = session.offers[args.offerId];
    if (!offer || !offer.calculation) {
      return { error: `Calculate APR for "${args.offerId}" before running score_risk.` };
    }
    const risk = calculateLoanRiskScore(offer.calculation, session.monthlyIncome);
    offer.riskScore = risk;
    return {
      offerId: offer.offerId,
      label: offer.label,
      score: risk.score,
      level: risk.level,
      labelText: risk.label,
      emiToIncomePct: risk.emiToIncomePct,
      contributors: risk.contributors.map((c) => ({
        title: c.title,
        points: c.points,
        metric: c.metric,
      })),
    };
  }

  if (fc.name === 'compare_offers') {
    const ids = Array.isArray(args.offerIds) && args.offerIds.length >= 2
      ? args.offerIds
      : session.offerOrder;
    const targets = ids.map((id) => session.offers[id]).filter(Boolean);
    const comparison = compareLoanOffers(targets);
    session.comparison = comparison;
    return comparison;
  }

  if (fc.name === 'draft_lender_questions') {
    const offer = session.offers[args.offerId];
    if (!offer || !offer.calculation) {
      return { error: `Calculate APR for "${args.offerId}" before drafting lender questions.` };
    }
    const draft = draftQuestionsForOffer(offer, args.focusAreas);
    offer.draftedQuestions = draft;
    return draft;
  }

  return { error: `Unsupported tool "${fc.name}".` };
}

/**
 * Starts a new human-approved Loan Agent session for 2–3 loan offers.
 */
export async function startAgentSession({ offers, monthlyIncome = null }) {
  if (!Array.isArray(offers) || offers.length < 2 || offers.length > 3) {
    throw new ValidationError('Provide 2 or 3 loan offers to run the Loan Agent comparison.');
  }

  let parsedIncome = null;
  if (monthlyIncome !== null && monthlyIncome !== undefined && monthlyIncome !== '') {
    const num = Number(String(monthlyIncome).replace(/,/g, '').trim());
    if (!Number.isFinite(num) || num <= 0) {
      throw new ValidationError('Optional monthly income must be greater than 0, or left blank.');
    }
    parsedIncome = num;
  }

  purgeExpiredSessions();

  const sessionId = crypto.randomUUID();
  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  const offerMap = {};
  const offerOrder = [];

  offers.forEach((rawOffer, index) => {
    const offerId = `offer-${index + 1}`;
    const label =
      typeof rawOffer.label === 'string' && rawOffer.label.trim()
        ? rawOffer.label.trim().slice(0, 60)
        : `Offer ${String.fromCharCode(65 + index)}`;

    if (rawOffer.buffer && rawOffer.mimeType) {
      offerMap[offerId] = {
        offerId,
        label,
        mode: 'file',
        filename: rawOffer.filename || `${label}.pdf`,
        mimeType: rawOffer.mimeType,
        buffer: rawOffer.buffer,
        manualValues: null,
        extractedFields: null,
        confirmedValues: null,
        calculation: null,
        riskScore: null,
        draftedQuestions: null,
      };
    } else if (rawOffer.values && typeof rawOffer.values === 'object') {
      offerMap[offerId] = {
        offerId,
        label,
        mode: 'manual',
        filename: null,
        mimeType: null,
        buffer: null,
        manualValues: rawOffer.values,
        extractedFields: null,
        confirmedValues: { ...rawOffer.values },
        calculation: null,
        riskScore: null,
        draftedQuestions: null,
      };
    } else {
      throw new ValidationError(
        `${label} is missing both an uploaded document and manual numbers. Upload a file or enter numbers for each offer.`
      );
    }
    offerOrder.push(offerId);
  });

  const offerManifest = offerOrder
    .map((id) => {
      const o = offerMap[id];
      return `- ${o.offerId}: "${o.label}" (${o.mode === 'file' ? `uploaded file "${o.filename}"` : 'manual terms provided'})`;
    })
    .join('\n');

  const initialPrompt = [
    `The borrower wants to compare ${offerOrder.length} loan offers:`,
    offerManifest,
    parsedIncome
      ? `Borrower optional net monthly income: Rs ${Math.round(parsedIncome).toLocaleString('en-IN')}.`
      : 'Borrower did not enter optional monthly income.',
    '',
    'Start Phase 1 now by proposing extract_terms for these offers so the borrower can approve extraction.',
  ].join('\n');

  const session = {
    sessionId,
    model,
    status: 'initializing',
    turnCount: 0,
    monthlyIncome: parsedIncome,
    offerOrder,
    offers: offerMap,
    contents: [{ role: 'user', parts: [{ text: initialPrompt }] }],
    pendingModelContent: null,
    pendingCalls: [],
    completedSteps: [],
    skippedKeys: new Set(),
    comparison: null,
    finalExplanation: null,
    updatedAt: Date.now(),
  };

  sessions.set(sessionId, session);
  return callAgentModel(session);
}

/**
 * Applies the user's explicit approve / reject decision to the pending tool step(s).
 */
export async function respondToAgentStep(
  sessionId,
  { decision, approvedValuesByOffer = {} } = {}
) {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new ValidationError(
      'This Loan Agent session has expired or was not found. Start a new comparison.'
    );
  }
  if (session.status !== 'awaiting_approval' || !session.pendingCalls.length) {
    throw new ValidationError('There is no pending step awaiting approval for this session.');
  }
  if (decision !== 'approve' && decision !== 'reject') {
    throw new ValidationError('Decision must be "approve" or "reject".');
  }

  const pendingCalls = session.pendingCalls;
  const responseParts = [];
  const stepEntries = [];

  if (decision === 'approve') {
    // Run independent tool calls (e.g. extract_terms across 2-3 offers) concurrently.
    // Collect all results before mutating session logs/state so ValidationError leaves state intact.
    const outcomes = await Promise.all(
      pendingCalls.map(async (fc) => {
        const desc = describeToolCall(fc, session);
        try {
          const result = await executeSingleTool(session, fc, approvedValuesByOffer);
          return { fc, desc, result };
        } catch (err) {
          if (err instanceof ValidationError) {
            throw err;
          }
          return {
            fc,
            desc,
            result: { error: err?.message || 'Tool execution failed.' },
          };
        }
      })
    );

    outcomes.forEach(({ fc, desc, result }, idx) => {
      stepEntries.push({
        stepNumber: session.completedSteps.length + idx + 1,
        tool: fc.name,
        title: desc.title,
        args: fc.args || {},
        status: result?.error ? 'error' : 'approved',
        summary: summarizeToolResult(fc.name, result),
        timestamp: new Date().toISOString(),
      });
      responseParts.push(createPartFromFunctionResponse(fc.id || '', fc.name, result));
    });
  } else {
    pendingCalls.forEach((fc, idx) => {
      const desc = describeToolCall(fc, session);
      const skipKey =
        fc.name === 'compare_offers'
          ? 'compare_offers:all'
          : `${fc.name}:${fc.args?.offerId || 'all'}`;
      session.skippedKeys.add(skipKey);

      const skippedPayload = {
        status: 'skipped_by_user',
        message: 'User chose to skip this step.',
      };
      stepEntries.push({
        stepNumber: session.completedSteps.length + idx + 1,
        tool: fc.name,
        title: desc.title,
        args: fc.args || {},
        status: 'skipped',
        summary: 'Skipped by user — tool was not executed.',
        timestamp: new Date().toISOString(),
      });
      responseParts.push(createPartFromFunctionResponse(fc.id || '', fc.name, skippedPayload));
    });
  }

  session.completedSteps.push(...stepEntries);
  if (session.pendingModelContent) {
    session.contents.push(session.pendingModelContent);
  }
  session.contents.push({ role: 'user', parts: responseParts });
  session.pendingModelContent = null;
  session.pendingCalls = [];

  return callAgentModel(session);
}

export function cancelAgentSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new ValidationError('Loan Agent session not found.');
  }
  session.status = 'cancelled';
  session.pendingCalls = [];
  session.pendingModelContent = null;
  clearOfferBuffers(session);
  const view = buildClientView(session);
  sessions.delete(sessionId);
  return view;
}

function summarizeToolResult(toolName, result) {
  if (!result || result.error) {
    return result?.error || 'Step returned an error.';
  }
  switch (toolName) {
    case 'extract_terms':
      return result.mode === 'manual'
        ? `Loaded borrower-entered numbers for ${result.label}.`
        : `Extracted ${result.foundFieldsCount} of ${result.totalFields} fields from ${result.label}.`;
    case 'calculate_apr':
      return `${result.label}: Real APR ${result.realAprPct.toFixed(2)}% vs Advertised ${result.advertisedAprPct.toFixed(2)}% (Net disbursed Rs ${Math.round(result.netDisbursed).toLocaleString('en-IN')}).`;
    case 'score_risk':
      return `${result.label}: ${result.score}/100 (${result.labelText}).`;
    case 'compare_offers':
      return `Ranked ${result.ranked.length} offers — #1 ${result.lowestRealAprLabel} (spread ${result.aprSpreadPctPoints.toFixed(2)} pp).`;
    case 'draft_lender_questions':
      return `Drafted ${result.questions.length} copy-ready questions for ${result.label} (not sent).`;
    default:
      return 'Step completed.';
  }
}
