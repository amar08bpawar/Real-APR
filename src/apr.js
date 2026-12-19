/**
 * Deterministic APR & red-flag calculator for Real APR.
 * Plain JavaScript maths only — never calls any LLM or external service.
 */

import { calculateLoanRiskScore } from './risk.js';

const DEFAULT_GST_PCT = 18;
const MAX_IRR_HIGH = 100; // 10,000% per month upper bracket guard
const IRR_MAX_ITERATIONS = 140;
const IRR_TOLERANCE = 1e-12;
const NPV_TOLERANCE = 1e-9;

function toFiniteNumber(value, fieldLabel, { required = false, min = 0, allowZero = true, max = null } = {}) {
  if (value === null || value === undefined || value === '') {
    if (required) {
      throw new ValidationError(`${fieldLabel} is required. Enter a valid number and try again.`);
    }
    return null;
  }

  const num = typeof value === 'number' ? value : Number(String(value).replace(/,/g, '').trim());
  if (!Number.isFinite(num)) {
    throw new ValidationError(`${fieldLabel} must be a valid number. Remove any symbols or letters and try again.`);
  }
  if (allowZero ? num < min : num <= min) {
    const comparator = allowZero ? `at least ${min}` : `greater than ${min}`;
    throw new ValidationError(`${fieldLabel} must be ${comparator}.`);
  }
  if (max !== null && num > max) {
    throw new ValidationError(`${fieldLabel} must be ${max} or less.`);
  }
  return num;
}

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}

export function round2(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function calculateEmi({ loanAmount, tenureMonths, annualRatePct, rateType }) {
  if (rateType === 'flat') {
    const years = tenureMonths / 12;
    const totalInterest = loanAmount * (annualRatePct / 100) * years;
    return (loanAmount + totalInterest) / tenureMonths;
  }

  // Reducing balance
  const monthlyRate = annualRatePct / 12 / 100;
  if (monthlyRate === 0) {
    return loanAmount / tenureMonths;
  }
  const factor = Math.pow(1 + monthlyRate, tenureMonths);
  return (loanAmount * monthlyRate * factor) / (factor - 1);
}

/**
 * Computes Net Present Value of cashFlows at monthly discount rate m.
 * Uses iterative division to stay accurate even for long tenures and high rates.
 */
export function npv(monthlyRate, cashFlows) {
  let total = 0;
  let discount = 1;
  const base = 1 + monthlyRate;
  for (let t = 0; t < cashFlows.length; t++) {
    if (t > 0) discount *= base;
    total += cashFlows[t] / discount;
  }
  return total;
}

/**
 * Solves for the monthly IRR using bisection.
 * cashFlows[0] > 0 (amount received), cashFlows[1..n] <= 0 (borrower payments).
 */
export function solveMonthlyIrr(cashFlows) {
  if (!Array.isArray(cashFlows) || cashFlows.length < 2) {
    throw new ValidationError('At least two cash flow periods are required to calculate APR.');
  }
  if (cashFlows[0] <= 0) {
    throw new ValidationError('Net disbursed amount must be positive. Check your loan amount and upfront fees.');
  }

  const totalOutflows = cashFlows.slice(1).reduce((sum, cf) => sum + Math.abs(cf), 0);
  if (totalOutflows <= 0) {
    throw new ValidationError('Monthly repayments must be greater than zero.');
  }

  // Fast exact case: total paid equals amount received => 0% IRR
  if (Math.abs(totalOutflows - cashFlows[0]) < NPV_TOLERANCE) {
    return 0;
  }

  let low = totalOutflows > cashFlows[0] ? 0 : -0.99;
  let npvLow = npv(low, cashFlows);

  let high = 0.05;
  let npvHigh = npv(high, cashFlows);

  // For a loan (cf[0] > 0, cf[1..n] < 0), NPV(m) increases with m:
  // negative at low m, positive at high m.
  while (npvHigh < 0 && high < MAX_IRR_HIGH) {
    high *= 2;
    npvHigh = npv(high, cashFlows);
  }

  if (npvLow * npvHigh > 0) {
    throw new ValidationError(
      'Unable to compute a valid APR for these numbers. Double-check the loan amount, tenure, rate, and fees.'
    );
  }

  let mid = 0;
  for (let i = 0; i < IRR_MAX_ITERATIONS; i++) {
    mid = (low + high) / 2;
    const npvMid = npv(mid, cashFlows);
    if (Math.abs(npvMid) < NPV_TOLERANCE || (high - low) < IRR_TOLERANCE) {
      return mid;
    }
    if (npvMid < 0) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return mid;
}

function buildRedFlags({
  loanAmount,
  upfrontDeductions,
  insurancePremium,
  insuranceDeducted,
  autoDebitMandate,
  prepaymentChargePct,
  rateType,
  penaltyTerms,
}) {
  const flags = [];
  const upfrontPct = (upfrontDeductions / loanAmount) * 100;

  if (upfrontPct >= 2) {
    flags.push({
      id: 'high-upfront-deductions',
      severity: upfrontPct >= 5 ? 'high' : 'medium',
      title: `Upfront deductions are ${round2(upfrontPct).toFixed(2)}% of the loan`,
      detail: `Fees, taxes, and any deducted insurance remove Rs ${Math.round(upfrontDeductions).toLocaleString('en-IN')} before the money reaches your account. You still repay interest on the full Rs ${Math.round(loanAmount).toLocaleString('en-IN')}.`,
    });
  }

  if (insurancePremium > 0) {
    flags.push({
      id: 'bundled-insurance',
      severity: insuranceDeducted ? 'high' : 'medium',
      title: 'Loan-linked insurance included',
      detail: insuranceDeducted
        ? `An insurance premium of Rs ${Math.round(insurancePremium).toLocaleString('en-IN')} is deducted from your disbursal. Check the sanction letter to see whether it is optional or required.`
        : `An insurance premium of Rs ${Math.round(insurancePremium).toLocaleString('en-IN')} is added to your first instalment. Check the sanction letter to see whether it is optional or required.`,
    });
  }

  if (autoDebitMandate === true) {
    flags.push({
      id: 'auto-debit-mandate',
      severity: 'medium',
      title: 'Auto-debit mandate required (NACH / e-mandate)',
      detail: 'The lender can pull instalments directly from your bank account on each due date. Keep enough balance before the debit date to avoid bank bounce charges.',
    });
  }

  if (prepaymentChargePct !== null && prepaymentChargePct >= 2) {
    flags.push({
      id: 'heavy-prepayment-charge',
      severity: prepaymentChargePct >= 4 ? 'high' : 'medium',
      title: `Prepayment charge is ${round2(prepaymentChargePct).toFixed(2)}%`,
      detail: 'Closing or part-paying the loan early carries a fee of 2% or more, which raises the cost of exiting early or refinancing.',
    });
  }

  if (rateType === 'flat') {
    flags.push({
      id: 'flat-rate-loan',
      severity: 'high',
      title: 'Flat-rate interest structure',
      detail: 'Interest is charged on the full original loan amount throughout the tenure instead of the shrinking balance. A flat rate costs roughly 1.7x to 2x more than the same number quoted as a reducing-balance rate.',
    });
  }

  if (penaltyTerms && String(penaltyTerms).trim().length > 0) {
    flags.push({
      id: 'penalty-terms',
      severity: 'medium',
      title: 'Late payment or bounce penalties apply',
      detail: String(penaltyTerms).trim(),
    });
  }

  return flags;
}

export function normalizeLoanInput(raw = {}) {
  const loanAmount = toFiniteNumber(raw.loanAmount, 'Loan amount', { required: true, min: 0, allowZero: false });
  const tenureMonthsRaw = toFiniteNumber(raw.tenureMonths, 'Tenure (months)', { required: true, min: 1, max: 600 });
  if (!Number.isInteger(tenureMonthsRaw)) {
    throw new ValidationError('Tenure (months) must be a whole number of months.');
  }
  const tenureMonths = tenureMonthsRaw;

  const annualRatePct = toFiniteNumber(raw.annualRatePct, 'Annual interest rate (%)', {
    required: true,
    min: 0,
    max: 300,
  });

  const rateType = String(raw.rateType || 'reducing').toLowerCase().trim();
  if (rateType !== 'flat' && rateType !== 'reducing') {
    throw new ValidationError('Rate type must be either "flat" or "reducing".');
  }

  const processingFeeAmountInput = toFiniteNumber(raw.processingFeeAmount, 'Processing fee (INR)', { min: 0 }) ?? 0;
  const processingFeePctInput = toFiniteNumber(raw.processingFeePct, 'Processing fee (%)', { min: 0, max: 100 });
  const documentationFee = toFiniteNumber(raw.documentationFee, 'Documentation fee', { min: 0 }) ?? 0;
  const adminFee = toFiniteNumber(raw.adminFee, 'Admin fee', { min: 0 }) ?? 0;
  const otherUpfrontCharges = toFiniteNumber(raw.otherUpfrontCharges, 'Other upfront charges', { min: 0 }) ?? 0;

  const gstPctInput = toFiniteNumber(raw.gstPct, 'GST (%)', { min: 0, max: 50 });
  const gstPct = gstPctInput === null ? DEFAULT_GST_PCT : gstPctInput;

  const insurancePremium = toFiniteNumber(raw.insurancePremium, 'Insurance premium', { min: 0 }) ?? 0;
  const insuranceDeducted = Boolean(raw.insuranceDeducted);
  const monthlyCharge = toFiniteNumber(raw.monthlyCharge, 'Monthly extra charge', { min: 0 }) ?? 0;
  const prepaymentChargePct = toFiniteNumber(raw.prepaymentChargePct, 'Prepayment charge (%)', { min: 0, max: 100 });
  const autoDebitMandate = Boolean(raw.autoDebitMandate);
  const penaltyTerms = typeof raw.penaltyTerms === 'string' ? raw.penaltyTerms.trim().slice(0, 500) : '';
  const monthlyIncome = toFiniteNumber(raw.monthlyIncome, 'Monthly income (INR)', {
    min: 0,
    allowZero: false,
  });

  return {
    loanAmount,
    tenureMonths,
    annualRatePct,
    rateType,
    processingFeeAmountInput,
    processingFeePctInput,
    documentationFee,
    adminFee,
    otherUpfrontCharges,
    gstPct,
    insurancePremium,
    insuranceDeducted,
    monthlyCharge,
    prepaymentChargePct,
    autoDebitMandate,
    penaltyTerms,
    monthlyIncome,
  };
}

export function calculateRealApr(rawInput) {
  const input = normalizeLoanInput(rawInput);

  const {
    loanAmount,
    tenureMonths,
    annualRatePct,
    rateType,
    processingFeeAmountInput,
    processingFeePctInput,
    documentationFee,
    adminFee,
    otherUpfrontCharges,
    gstPct,
    insurancePremium,
    insuranceDeducted,
    monthlyCharge,
    prepaymentChargePct,
    autoDebitMandate,
    penaltyTerms,
    monthlyIncome,
  } = input;

  // Processing fee: explicit INR amount takes precedence over percentage when > 0
  let processingFee = 0;
  let processingFeeSourceMode = 'none';
  if (processingFeeAmountInput > 0) {
    processingFee = processingFeeAmountInput;
    processingFeeSourceMode = 'amount';
  } else if (processingFeePctInput !== null && processingFeePctInput > 0) {
    processingFee = (loanAmount * processingFeePctInput) / 100;
    processingFeeSourceMode = 'percent';
  }

  const emi = calculateEmi({ loanAmount, tenureMonths, annualRatePct, rateType });
  const taxableFees = processingFee + documentationFee + adminFee;
  const gstAmount = (taxableFees * gstPct) / 100;

  const insuranceDeductedAmount = insuranceDeducted ? insurancePremium : 0;
  const insuranceFirstInstalmentAmount = insuranceDeducted ? 0 : insurancePremium;

  const upfrontDeductions =
    processingFee +
    documentationFee +
    adminFee +
    gstAmount +
    otherUpfrontCharges +
    insuranceDeductedAmount;

  const netDisbursed = loanAmount - upfrontDeductions;
  if (netDisbursed <= 0) {
    throw new ValidationError(
      `Upfront deductions (Rs ${Math.round(upfrontDeductions).toLocaleString('en-IN')}) equal or exceed the loan amount (Rs ${Math.round(loanAmount).toLocaleString('en-IN')}). Check your fee entries and try again.`
    );
  }

  // Real cash flows: t0 = +netDisbursed; t1..tn = -(emi + monthlyCharge)
  // If insurance is NOT deducted from disbursal, add it to the first instalment (t1).
  const realCashFlows = new Array(tenureMonths + 1);
  realCashFlows[0] = netDisbursed;
  for (let t = 1; t <= tenureMonths; t++) {
    let outflow = emi + monthlyCharge;
    if (t === 1 && insuranceFirstInstalmentAmount > 0) {
      outflow += insuranceFirstInstalmentAmount;
    }
    realCashFlows[t] = -outflow;
  }

  const realMonthlyIrr = solveMonthlyIrr(realCashFlows);
  const realAprPct = realMonthlyIrr * 12 * 100;
  const realEarPct = (Math.pow(1 + realMonthlyIrr, 12) - 1) * 100;

  // Advertised cost: the exact same loan with NO fees, GST, insurance, or monthly extras
  const advertisedCashFlows = new Array(tenureMonths + 1);
  advertisedCashFlows[0] = loanAmount;
  for (let t = 1; t <= tenureMonths; t++) {
    advertisedCashFlows[t] = -emi;
  }

  const advertisedMonthlyIrr = solveMonthlyIrr(advertisedCashFlows);
  const advertisedAprPct = advertisedMonthlyIrr * 12 * 100;
  const advertisedEarPct = (Math.pow(1 + advertisedMonthlyIrr, 12) - 1) * 100;

  const totalInterest = emi * tenureMonths - loanAmount;
  const totalMonthlyExtras = monthlyCharge * tenureMonths;
  const totalCharges =
    processingFee +
    documentationFee +
    adminFee +
    gstAmount +
    otherUpfrontCharges +
    insurancePremium +
    totalMonthlyExtras;
  const totalCostOfCredit = totalInterest + totalCharges;
  const totalRepaid = (emi + monthlyCharge) * tenureMonths + insuranceFirstInstalmentAmount;
  const monthlyOutflow = emi + monthlyCharge;
  const firstMonthOutflow = monthlyOutflow + insuranceFirstInstalmentAmount;

  const redFlags = buildRedFlags({
    loanAmount,
    upfrontDeductions,
    insurancePremium,
    insuranceDeducted,
    autoDebitMandate,
    prepaymentChargePct,
    rateType,
    penaltyTerms,
  });

  const baseResult = {
    inputs: {
      loanAmount: round2(loanAmount),
      tenureMonths,
      annualRatePct: round2(annualRatePct),
      rateType,
      gstPct: round2(gstPct),
      insuranceDeducted,
      prepaymentChargePct: prepaymentChargePct === null ? null : round2(prepaymentChargePct),
      autoDebitMandate,
      penaltyTerms: penaltyTerms || null,
      monthlyIncome: monthlyIncome === null ? null : round2(monthlyIncome),
      processingFeeSourceMode,
      processingFeePctUsed:
        processingFeeSourceMode === 'percent' ? round2(processingFeePctInput) : null,
    },
    advertised: {
      statedRatePct: round2(annualRatePct),
      rateType,
      aprPct: round2(advertisedAprPct),
      earPct: round2(advertisedEarPct),
      emi: round2(emi),
      netDisbursed: round2(loanAmount),
      monthlyOutflow: round2(emi),
      totalInterest: round2(totalInterest),
      totalRepaid: round2(emi * tenureMonths),
    },
    real: {
      aprPct: round2(realAprPct),
      earPct: round2(realEarPct),
      monthlyIrrPct: Number((realMonthlyIrr * 100).toFixed(4)),
      emi: round2(emi),
      netDisbursed: round2(netDisbursed),
      monthlyOutflow: round2(monthlyOutflow),
      firstMonthOutflow: round2(firstMonthOutflow),
      upfrontDeductions: round2(upfrontDeductions),
      upfrontDeductionsPct: round2((upfrontDeductions / loanAmount) * 100),
      totalRepaid: round2(totalRepaid),
      totalCostOfCredit: round2(totalCostOfCredit),
    },
    gap: {
      aprPctPoints: round2(realAprPct - advertisedAprPct),
      earPctPoints: round2(realEarPct - advertisedEarPct),
      vsStatedRatePctPoints: round2(realAprPct - annualRatePct),
      extraCostInr: round2(totalCharges),
    },
    breakdown: {
      loanAmount: round2(loanAmount),
      processingFee: round2(processingFee),
      documentationFee: round2(documentationFee),
      adminFee: round2(adminFee),
      gstAmount: round2(gstAmount),
      gstPct: round2(gstPct),
      otherUpfrontCharges: round2(otherUpfrontCharges),
      insurancePremium: round2(insurancePremium),
      insuranceDeducted,
      upfrontDeductions: round2(upfrontDeductions),
      netDisbursed: round2(netDisbursed),
      monthlyCharge: round2(monthlyCharge),
      totalMonthlyCharges: round2(totalMonthlyExtras),
      totalInterest: round2(totalInterest),
      totalCharges: round2(totalCharges),
      totalInterestAndCharges: round2(totalCostOfCredit),
      totalRepaid: round2(totalRepaid),
    },
    redFlags,
  };

  return {
    ...baseResult,
    riskScore: calculateLoanRiskScore(baseResult, monthlyIncome),
  };
}
