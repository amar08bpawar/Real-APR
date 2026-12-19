import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateRealApr, ValidationError } from '../src/apr.js';
import { calculateLoanRiskScore, DISCLAIMER_TEXT, RISK_FACTOR_WEIGHTS } from '../src/risk.js';
import {
  augmentDocumentCheckWithMath,
  buildRbiVerification,
  DOCUMENT_CHECK_CATEGORIES,
  sanitizeNonAccusatory,
} from '../src/documentCheck.js';
import {
  AGENT_FUNCTION_DECLARATIONS,
  AGENT_TOOL_NAMES,
  compareLoanOffers,
  draftQuestionsForOffer,
} from '../src/agent.js';
import {
  buildFastMediaConfig,
  buildFastThinkingConfig,
  clearDocCache,
  getCachedDocResult,
  hashDocumentKey,
  setCachedDocResult,
} from '../src/geminiClient.js';

describe('Module 1: Deterministic Loan Risk Score', () => {
  it('factor max weights sum to exactly 100', () => {
    const sum = Object.values(RISK_FACTOR_WEIGHTS).reduce((a, b) => a + b, 0);
    assert.equal(sum, 100);
  });

  it('scores a clean zero-fee reducing loan as 0 (Low cost risk)', () => {
    const calc = calculateRealApr({
      loanAmount: 300000,
      tenureMonths: 24,
      annualRatePct: 12,
      rateType: 'reducing',
    });

    assert.ok(calc.riskScore);
    assert.equal(calc.riskScore.score, 0);
    assert.equal(calc.riskScore.level, 'Low');
    assert.equal(calc.riskScore.label, 'Low cost risk');
    assert.equal(calc.riskScore.contributors.length, 0);
    assert.equal(calc.riskScore.incomeProvided, false);
    assert.equal(calc.riskScore.disclaimer, DISCLAIMER_TEXT);
  });

  it('scores a high-fee flat-rate loan with insurance & prepayment as High cost risk', () => {
    const calc = calculateRealApr({
      loanAmount: 100000,
      tenureMonths: 12,
      annualRatePct: 10,
      rateType: 'flat',
      processingFeePct: 2,
      gstPct: 18,
      insurancePremium: 1500,
      insuranceDeducted: true,
      prepaymentChargePct: 3,
      monthlyIncome: 20000, // EMI 9166.67 => 45.83% of income => +14 pts
    });

    const r = calc.riskScore;
    assert.equal(r.level, 'High');
    assert.equal(r.label, 'High cost risk');
    assert.equal(r.incomeProvided, true);
    assert.ok(r.emiToIncomePct > 45 && r.emiToIncomePct < 46.5);

    // Points must sum exactly to total score
    const factorSum = r.factors.reduce((sum, f) => sum + f.points, 0);
    assert.equal(r.score, factorSum);
    // Expected: 25 (apr gap 7.65pp) + 10 (upfront 3.86%) + 15 (flat) + 8 (prepay 3%) + 10 (deducted ins) + 14 (45.8% EMI/income) = 82
    assert.equal(r.score, 82);
    assert.equal(r.contributors.length, 6);
  });

  it('updates score deterministically when optional monthly income is supplied or omitted', () => {
    const calc = calculateRealApr({
      loanAmount: 200000,
      tenureMonths: 24,
      annualRatePct: 14,
      rateType: 'reducing',
      processingFeePct: 2,
      prepaymentChargePct: 2,
    });

    const withoutIncome = calculateLoanRiskScore(calc, null);
    const lowBurden = calculateLoanRiskScore(calc, 100000); // ~9.6% EMI/income -> +0
    const highBurden = calculateLoanRiskScore(calc, 18000); // ~53.3% EMI/income -> +18

    assert.equal(lowBurden.score, withoutIncome.score);
    assert.equal(highBurden.score, withoutIncome.score + 18);
    assert.throws(() => calculateLoanRiskScore(calc, 0), ValidationError);
    assert.throws(() => calculateLoanRiskScore(calc, -5000), ValidationError);
  });
});

describe('Module 2: Document Check (warning signs & RBI verification)', () => {
  it('sanitizes accusatory fraud language into neutral warning-sign wording', () => {
    const out = sanitizeNonAccusatory('This is fraudulent and looks like a scam fake offer.');
    assert.ok(!/fraudulent|scam|fake offer/i.test(out), `Unexpected accusatory wording: ${out}`);
  });

  it('deterministically flags printed rate vs implied EMI rate and totals mismatch', () => {
    const result = augmentDocumentCheckWithMath({
      lenderName: 'Sample Finance Pvt Ltd',
      summary: 'Checked printed terms against EMI.',
      checksRun: [],
      warningSigns: [
        {
          category: 'missing_apr_or_kfs',
          severity: 'medium',
          title: 'Key Fact Statement not present',
          explanation: 'The offer omits an RBI Key Fact Statement and annualised APR.',
          quotedSource: 'Sanction Summary — Interest Rate 10% p.a.',
        },
      ],
      printedFigures: {
        loanAmount: 100000,
        tenureMonths: 12,
        printedRatePct: 10,
        printedRateType: 'reducing',
        statedEmi: 9166.67, // Actually 17.97% reducing (10% flat)!
        statedTotalPayable: 105000, // 9166.67 * 12 = 110000.04 => differs by 5000!
        statedNetDisbursal: 96000,
        emiQuote: 'Monthly EMI: Rs 9,166.67',
        rateQuote: 'Interest Rate: 10% p.a.',
      },
    });

    assert.equal(result.checksRun.length, DOCUMENT_CHECK_CATEGORIES.length);
    assert.ok(result.impliedRateAnalysis);
    assert.ok(Math.abs(result.impliedRateAnalysis.impliedReducingAprPct - 17.97) < 0.05);
    assert.ok(result.warningSigns.some((w) => w.category === 'printed_rate_vs_emi'));
    assert.ok(result.warningSigns.some((w) => w.category === 'totals_mismatch'));
    assert.ok(result.warningSigns.some((w) => w.category === 'missing_apr_or_kfs'));
    assert.ok(result.rbiVerification.prompt.includes('Sample Finance Pvt Ltd'));
    assert.ok(result.rbiVerification.links.some((l) => l.url.includes('rbi.org.in')));
    assert.equal(result.disclaimer, DISCLAIMER_TEXT);
  });

  it('builds generic RBI verification prompt when lender name is absent', () => {
    const rbi = buildRbiVerification(null);
    assert.equal(rbi.lenderName, null);
    assert.ok(rbi.prompt.includes('Reserve Bank of India'));
    assert.ok(rbi.links.length >= 2);
  });
});

describe('Module 3: Loan Agent tools & deterministic ranking', () => {
  it('declares all five required Gemini function calling tools', () => {
    const declaredNames = AGENT_FUNCTION_DECLARATIONS.map((d) => d.name);
    for (const expected of [
      'extract_terms',
      'calculate_apr',
      'compare_offers',
      'score_risk',
      'draft_lender_questions',
    ]) {
      assert.ok(declaredNames.includes(expected), `Missing tool declaration: ${expected}`);
      assert.ok(AGENT_TOOL_NAMES.includes(expected), `Missing tool name: ${expected}`);
    }
  });

  it('ranks 3 offers strictly by Real APR ascending and computes spreads', () => {
    const offerA = {
      offerId: 'offer-1',
      label: 'Bank A',
      calculation: calculateRealApr({
        loanAmount: 200000,
        tenureMonths: 24,
        annualRatePct: 12.5,
        rateType: 'reducing',
        processingFeePct: 1,
      }),
    };
    const offerB = {
      offerId: 'offer-2',
      label: 'NBFC B',
      calculation: calculateRealApr({
        loanAmount: 200000,
        tenureMonths: 24,
        annualRatePct: 10,
        rateType: 'flat',
        processingFeePct: 2,
        insurancePremium: 3000,
        insuranceDeducted: true,
      }),
    };
    const offerC = {
      offerId: 'offer-3',
      label: 'Fintech C',
      calculation: calculateRealApr({
        loanAmount: 200000,
        tenureMonths: 24,
        annualRatePct: 14,
        rateType: 'reducing',
        processingFeePct: 2,
      }),
    };

    const comparison = compareLoanOffers([offerB, offerC, offerA]);
    assert.equal(comparison.ranked.length, 3);
    assert.equal(comparison.ranked[0].label, 'Bank A');
    assert.equal(comparison.ranked[0].rank, 1);
    assert.equal(comparison.ranked[1].label, 'Fintech C');
    assert.equal(comparison.ranked[2].label, 'NBFC B');
    assert.ok(comparison.ranked[0].realAprPct < comparison.ranked[1].realAprPct);
    assert.ok(comparison.ranked[1].realAprPct < comparison.ranked[2].realAprPct);
    assert.ok(comparison.aprSpreadPctPoints > 6);
    assert.equal(comparison.disclaimer, DISCLAIMER_TEXT);
  });

  it('drafts lender questions as read-only drafts tailored to offer clauses', () => {
    const calc = calculateRealApr({
      loanAmount: 150000,
      tenureMonths: 18,
      annualRatePct: 11,
      rateType: 'flat',
      processingFeePct: 2.5,
      insurancePremium: 2400,
      insuranceDeducted: true,
      prepaymentChargePct: 4,
      autoDebitMandate: true,
      penaltyTerms: 'Rs 600 NACH bounce fee.',
    });

    const draft = draftQuestionsForOffer(
      { offerId: 'offer-1', label: 'NBFC X', calculation: calc },
      ['stamp duty breakup']
    );

    assert.equal(draft.draftOnly, true);
    assert.ok(draft.notice.toLowerCase().includes('never sends messages'));
    assert.ok(draft.questions.length >= 6);
    assert.ok(draft.questions.some((q) => /Key Fact Statement/i.test(q)));
    assert.ok(draft.questions.some((q) => /flat-rate/i.test(q)));
    assert.ok(draft.questions.some((q) => /insurance/i.test(q)));
    assert.ok(draft.questions.some((q) => /stamp duty breakup/i.test(q)));
  });
});

describe('Gemini client latency & cache helpers', () => {
  it('selects thinkingLevel MINIMAL for Gemini 3.x and thinkingBudget 0 for Gemini 2.5', () => {
    assert.deepEqual(buildFastThinkingConfig('gemini-3.5-flash-lite'), {
      thinkingLevel: 'MINIMAL',
    });
    assert.deepEqual(buildFastThinkingConfig('gemini-2.5-flash'), {
      thinkingBudget: 0,
    });
    assert.equal(buildFastThinkingConfig('other-model'), undefined);
  });

  it('sets mediaResolution in buildFastMediaConfig', () => {
    const cfg = buildFastMediaConfig('gemini-3.5-flash-lite');
    assert.equal(cfg.mediaResolution, 'MEDIA_RESOLUTION_MEDIUM');
    assert.deepEqual(cfg.thinkingConfig, { thinkingLevel: 'MINIMAL' });
  });

  it('caches document results by SHA-256 and evicts oldest past capacity', () => {
    clearDocCache();
    const k1 = hashDocumentKey('extract', 'gemini-3.5-flash-lite', 'application/pdf', Buffer.from('doc-1'));
    const k1Same = hashDocumentKey('extract', 'gemini-3.5-flash-lite', 'application/pdf', Buffer.from('doc-1'));
    assert.equal(k1, k1Same);

    setCachedDocResult(k1, { ok: true, id: 'first' });
    assert.deepEqual(getCachedDocResult(k1), { ok: true, id: 'first' });

    // Insert 40 more entries (max capacity is 40), evicting the oldest entry
    for (let i = 0; i < 40; i++) {
      const k = hashDocumentKey('extract', 'gemini-3.5-flash-lite', 'application/pdf', Buffer.from(`extra-${i}`));
      setCachedDocResult(k, { ok: true, id: i });
    }
    assert.equal(getCachedDocResult(k1), null);
    const newest = hashDocumentKey('extract', 'gemini-3.5-flash-lite', 'application/pdf', Buffer.from('extra-39'));
    assert.deepEqual(getCachedDocResult(newest), { ok: true, id: 39 });
    clearDocCache();
  });
});
