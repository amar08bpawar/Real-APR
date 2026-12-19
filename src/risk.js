/**
 * Deterministic Loan Risk Score module (0–100).
 * Plain JavaScript rules only — never calls an LLM and never advises whether to borrow.
 */

import { round2, ValidationError } from './apr.js';

export const DISCLAIMER_TEXT =
  'Real APR reports costs and risks. It does not advise whether to borrow.';

export const RISK_FACTOR_WEIGHTS = Object.freeze({
  apr_gap: 25,
  upfront_deductions: 20,
  flat_rate_pricing: 15,
  prepayment_charge: 12,
  bundled_insurance: 10,
  emi_to_income: 18,
});

function parseOptionalMonthlyIncome(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return null;
  }
  const num =
    typeof raw === 'number' ? raw : Number(String(raw).replace(/,/g, '').trim());
  if (!Number.isFinite(num) || num <= 0) {
    throw new ValidationError(
      'Monthly income must be a positive number greater than 0, or left blank.'
    );
  }
  return num;
}

function scoreAprGap(gapPctPoints) {
  const gap = Math.max(0, Number(gapPctPoints) || 0);
  if (gap >= 6) return 25;
  if (gap >= 4) return 20;
  if (gap >= 2) return 14;
  if (gap >= 1) return 8;
  if (gap > 0.1) return 4;
  return 0;
}

function scoreUpfrontDeductions(upfrontPct) {
  const pct = Math.max(0, Number(upfrontPct) || 0);
  if (pct >= 6) return 20;
  if (pct >= 4) return 15;
  if (pct >= 2) return 10;
  if (pct >= 1) return 5;
  if (pct > 0) return 2;
  return 0;
}

function scoreFlatRate(rateType) {
  return rateType === 'flat' ? 15 : 0;
}

function scorePrepaymentCharge(prepaymentChargePct) {
  const pct = prepaymentChargePct === null || prepaymentChargePct === undefined
    ? 0
    : Math.max(0, Number(prepaymentChargePct) || 0);
  if (pct >= 4) return 12;
  if (pct >= 2) return 8;
  if (pct > 0) return 4;
  return 0;
}

function scoreBundledInsurance(insurancePremium, insuranceDeducted) {
  const premium = Math.max(0, Number(insurancePremium) || 0);
  if (premium <= 0) return 0;
  return insuranceDeducted ? 10 : 7;
}

function scoreEmiToIncome(emiToIncomePct) {
  if (emiToIncomePct === null || emiToIncomePct === undefined) return 0;
  if (emiToIncomePct >= 50) return 18;
  if (emiToIncomePct >= 40) return 14;
  if (emiToIncomePct >= 30) return 9;
  if (emiToIncomePct >= 20) return 4;
  return 0;
}

export function getRiskLevel(score) {
  if (score >= 60) {
    return { level: 'High', label: 'High cost risk' };
  }
  if (score >= 30) {
    return { level: 'Medium', label: 'Medium cost risk' };
  }
  return { level: 'Low', label: 'Low cost risk' };
}

/**
 * Computes a deterministic 0–100 cost-risk score from a calculated Real APR result
 * plus an optional borrower net monthly income.
 */
export function calculateLoanRiskScore(aprResult, rawMonthlyIncome = null) {
  if (!aprResult || !aprResult.inputs || !aprResult.real || !aprResult.gap || !aprResult.breakdown) {
    throw new ValidationError('A valid APR calculation result is required to compute Loan Risk Score.');
  }

  const monthlyIncome = parseOptionalMonthlyIncome(
    rawMonthlyIncome !== null && rawMonthlyIncome !== undefined && rawMonthlyIncome !== ''
      ? rawMonthlyIncome
      : aprResult.inputs.monthlyIncome
  );

  const aprGapPct = Math.max(0, Number(aprResult.gap.aprPctPoints) || 0);
  const upfrontPct = Math.max(0, Number(aprResult.real.upfrontDeductionsPct) || 0);
  const rateType = aprResult.inputs.rateType;
  const prepaymentPct = aprResult.inputs.prepaymentChargePct;
  const insurancePremium = Math.max(0, Number(aprResult.breakdown.insurancePremium) || 0);
  const insuranceDeducted = Boolean(aprResult.breakdown.insuranceDeducted);
  const monthlyOutflow = Number(aprResult.real.monthlyOutflow) || 0;

  const emiToIncomePct =
    monthlyIncome !== null ? round2((monthlyOutflow / monthlyIncome) * 100) : null;

  const factors = [
    {
      id: 'apr_gap',
      title: 'Real vs advertised APR gap',
      points: scoreAprGap(aprGapPct),
      maxPoints: RISK_FACTOR_WEIGHTS.apr_gap,
      metric: `+${round2(aprGapPct).toFixed(2)} pp`,
      reason:
        aprGapPct > 0.1
          ? `Fees and non-interest charges add ${round2(aprGapPct).toFixed(2)} percentage points above the zero-fee APR (${aprResult.advertised.aprPct.toFixed(2)}% → ${aprResult.real.aprPct.toFixed(2)}%).`
          : 'No meaningful APR gap from fees or hidden charges.',
    },
    {
      id: 'upfront_deductions',
      title: 'Upfront deductions (% of loan)',
      points: scoreUpfrontDeductions(upfrontPct),
      maxPoints: RISK_FACTOR_WEIGHTS.upfront_deductions,
      metric: `${round2(upfrontPct).toFixed(2)}%`,
      reason:
        upfrontPct > 0
          ? `${round2(upfrontPct).toFixed(2)}% of the loan (Rs ${Math.round(aprResult.real.upfrontDeductions).toLocaleString('en-IN')}) is deducted before disbursal while you repay interest on the full sanctioned principal.`
          : 'No upfront fee or tax deductions before disbursal.',
    },
    {
      id: 'flat_rate_pricing',
      title: 'Flat-rate interest pricing',
      points: scoreFlatRate(rateType),
      maxPoints: RISK_FACTOR_WEIGHTS.flat_rate_pricing,
      metric: rateType === 'flat' ? 'Flat rate' : 'Reducing balance',
      reason:
        rateType === 'flat'
          ? `Quoted at ${aprResult.inputs.annualRatePct.toFixed(2)}% flat, which already equates to ${aprResult.advertised.aprPct.toFixed(2)}% reducing-balance APR before any fees.`
          : 'Uses reducing-balance interest on the shrinking principal.',
    },
    {
      id: 'prepayment_charge',
      title: 'Prepayment / foreclosure charge',
      points: scorePrepaymentCharge(prepaymentPct),
      maxPoints: RISK_FACTOR_WEIGHTS.prepayment_charge,
      metric: prepaymentPct !== null && prepaymentPct > 0 ? `${round2(prepaymentPct).toFixed(2)}%` : '0%',
      reason:
        prepaymentPct !== null && prepaymentPct > 0
          ? `Closing or part-paying the loan early incurs a ${round2(prepaymentPct).toFixed(2)}% penalty.`
          : 'No prepayment or foreclosure penalty entered.',
    },
    {
      id: 'bundled_insurance',
      title: 'Bundled loan insurance',
      points: scoreBundledInsurance(insurancePremium, insuranceDeducted),
      maxPoints: RISK_FACTOR_WEIGHTS.bundled_insurance,
      metric:
        insurancePremium > 0
          ? `Rs ${Math.round(insurancePremium).toLocaleString('en-IN')} (${insuranceDeducted ? 'deducted' : 'month 1'})`
          : 'None',
      reason:
        insurancePremium > 0
          ? insuranceDeducted
            ? `Bundled insurance of Rs ${Math.round(insurancePremium).toLocaleString('en-IN')} is deducted directly from disbursal, reducing cash received.`
            : `Bundled insurance of Rs ${Math.round(insurancePremium).toLocaleString('en-IN')} is added to the first instalment.`
          : 'No bundled insurance premium entered.',
    },
    {
      id: 'emi_to_income',
      title: 'EMI-to-income ratio (optional)',
      points: scoreEmiToIncome(emiToIncomePct),
      maxPoints: RISK_FACTOR_WEIGHTS.emi_to_income,
      metric: emiToIncomePct !== null ? `${emiToIncomePct.toFixed(1)}% of income` : 'Income not provided',
      provided: monthlyIncome !== null,
      reason:
        emiToIncomePct !== null
          ? `Monthly outflow of Rs ${Math.round(monthlyOutflow).toLocaleString('en-IN')} takes ${emiToIncomePct.toFixed(1)}% of your Rs ${Math.round(monthlyIncome).toLocaleString('en-IN')} monthly income.`
          : 'Optional monthly income not entered — enter net monthly income to score repayment burden.',
    },
  ];

  const rawScore = factors.reduce((sum, f) => sum + f.points, 0);
  const score = Math.min(100, Math.max(0, Math.round(rawScore)));
  const { level, label } = getRiskLevel(score);

  const contributors = factors
    .filter((f) => f.points > 0)
    .sort((a, b) => b.points - a.points);

  return {
    score,
    maxScore: 100,
    level,
    label,
    incomeProvided: monthlyIncome !== null,
    monthlyIncome: monthlyIncome !== null ? round2(monthlyIncome) : null,
    emiToIncomePct,
    contributors,
    factors,
    disclaimer: DISCLAIMER_TEXT,
  };
}
