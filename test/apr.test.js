import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateEmi,
  calculateRealApr,
  solveMonthlyIrr,
  ValidationError,
} from '../src/apr.js';

describe('Real APR calculator', () => {
  it('returns APR equal to stated rate for a no-fee reducing-balance loan', () => {
    const result = calculateRealApr({
      loanAmount: 500000,
      tenureMonths: 36,
      annualRatePct: 12,
      rateType: 'reducing',
    });

    assert.equal(result.advertised.aprPct, 12);
    assert.equal(result.real.aprPct, 12);
    assert.equal(result.gap.aprPctPoints, 0);
    assert.equal(result.real.netDisbursed, 500000);
    assert.equal(result.breakdown.totalCharges, 0);
    // EAR = (1 + 0.01)^12 - 1 = 12.6825%
    assert.ok(Math.abs(result.real.earPct - 12.68) < 0.02, `Expected EAR ~12.68, got ${result.real.earPct}`);
  });

  it('gives ~17.8–18.0% APR for a flat 10% loan over 12 months with no fees', () => {
    const result = calculateRealApr({
      loanAmount: 100000,
      tenureMonths: 12,
      annualRatePct: 10,
      rateType: 'flat',
    });

    // Exact nominal APR for 10% flat / 12 months is 17.97% (EAR 19.53%)
    assert.equal(result.real.emi, 9166.67);
    assert.ok(
      result.real.aprPct > 17.5 && result.real.aprPct < 18.2,
      `Expected APR around 17.8-18.0%, got ${result.real.aprPct}%`
    );
    assert.equal(result.advertised.aprPct, result.real.aprPct);
    assert.ok(result.gap.vsStatedRatePctPoints > 7.5);
    assert.ok(result.redFlags.some((f) => f.id === 'flat-rate-loan'));
  });

  it('raises APR when upfront fees and GST (default 18%) are added', () => {
    const noFee = calculateRealApr({
      loanAmount: 200000,
      tenureMonths: 24,
      annualRatePct: 14,
      rateType: 'reducing',
    });

    const withFees = calculateRealApr({
      loanAmount: 200000,
      tenureMonths: 24,
      annualRatePct: 14,
      rateType: 'reducing',
      processingFeePct: 2, // 4000
      documentationFee: 1000, // 1000
      adminFee: 500, // 500 -> taxable = 5500, GST 18% = 990
      otherUpfrontCharges: 500,
    });

    assert.equal(withFees.breakdown.processingFee, 4000);
    assert.equal(withFees.breakdown.gstPct, 18);
    assert.equal(withFees.breakdown.gstAmount, 990);
    assert.equal(withFees.breakdown.upfrontDeductions, 6990);
    assert.equal(withFees.real.netDisbursed, 193010);
    assert.ok(withFees.real.aprPct > noFee.real.aprPct);
    assert.ok(withFees.gap.aprPctPoints > 3, `Expected gap > 3pp, got ${withFees.gap.aprPctPoints}`);
  });

  it('prefers fixed processingFeeAmount over processingFeePct when both are given', () => {
    const result = calculateRealApr({
      loanAmount: 100000,
      tenureMonths: 12,
      annualRatePct: 12,
      rateType: 'reducing',
      processingFeeAmount: 2500,
      processingFeePct: 5,
      gstPct: 0,
    });

    assert.equal(result.breakdown.processingFee, 2500);
    assert.equal(result.inputs.processingFeeSourceMode, 'amount');
    assert.equal(result.real.netDisbursed, 97500);
  });

  it('handles insurance deducted from disbursal vs added to first instalment', () => {
    const deducted = calculateRealApr({
      loanAmount: 100000,
      tenureMonths: 12,
      annualRatePct: 12,
      rateType: 'reducing',
      insurancePremium: 3000,
      insuranceDeducted: true,
    });

    const firstInstalment = calculateRealApr({
      loanAmount: 100000,
      tenureMonths: 12,
      annualRatePct: 12,
      rateType: 'reducing',
      insurancePremium: 3000,
      insuranceDeducted: false,
    });

    assert.equal(deducted.real.netDisbursed, 97000);
    assert.equal(deducted.real.firstMonthOutflow, deducted.real.monthlyOutflow);

    assert.equal(firstInstalment.real.netDisbursed, 100000);
    assert.equal(
      firstInstalment.real.firstMonthOutflow,
      Number((firstInstalment.real.monthlyOutflow + 3000).toFixed(2))
    );
    // Deducting upfront reduces t0 immediately so its APR is slightly higher than paying at t1
    assert.ok(deducted.real.aprPct > firstInstalment.real.aprPct);
    assert.ok(deducted.redFlags.some((f) => f.id === 'bundled-insurance'));
    assert.ok(firstInstalment.redFlags.some((f) => f.id === 'bundled-insurance'));
  });

  it('includes recurring monthly charges in cash flows and raises APR', () => {
    const base = calculateRealApr({
      loanAmount: 100000,
      tenureMonths: 12,
      annualRatePct: 15,
      rateType: 'reducing',
    });

    const withMonthly = calculateRealApr({
      loanAmount: 100000,
      tenureMonths: 12,
      annualRatePct: 15,
      rateType: 'reducing',
      monthlyCharge: 200,
    });

    assert.equal(withMonthly.breakdown.totalMonthlyCharges, 2400);
    assert.equal(withMonthly.real.monthlyOutflow, Number((base.real.monthlyOutflow + 200).toFixed(2)));
    assert.ok(withMonthly.real.aprPct > base.real.aprPct);
  });

  it('triggers all six red flags when applicable', () => {
    const result = calculateRealApr({
      loanAmount: 100000,
      tenureMonths: 12,
      annualRatePct: 10,
      rateType: 'flat',
      processingFeePct: 2.5, // + 18% GST = 2.95% upfront
      insurancePremium: 1500,
      insuranceDeducted: true,
      autoDebitMandate: true,
      prepaymentChargePct: 3,
      penaltyTerms: 'Late payment attracts 2% per month plus Rs 500 bounce fee.',
    });

    const flagIds = new Set(result.redFlags.map((f) => f.id));
    assert.ok(flagIds.has('high-upfront-deductions'));
    assert.ok(flagIds.has('bundled-insurance'));
    assert.ok(flagIds.has('auto-debit-mandate'));
    assert.ok(flagIds.has('heavy-prepayment-charge'));
    assert.ok(flagIds.has('flat-rate-loan'));
    assert.ok(flagIds.has('penalty-terms'));
  });

  it('keeps totalRepaid - netDisbursed equal to totalInterestAndCharges', () => {
    const result = calculateRealApr({
      loanAmount: 350000,
      tenureMonths: 36,
      annualRatePct: 16.5,
      rateType: 'reducing',
      processingFeePct: 1.75,
      documentationFee: 750,
      adminFee: 500,
      otherUpfrontCharges: 300,
      gstPct: 18,
      insurancePremium: 4200,
      insuranceDeducted: false,
      monthlyCharge: 99,
    });

    const lhs = result.real.totalRepaid - result.real.netDisbursed;
    const rhs = result.breakdown.totalInterestAndCharges;
    assert.ok(Math.abs(lhs - rhs) < 0.05, `Expected ${lhs} ≈ ${rhs}`);
  });

  it('rejects invalid inputs with clear ValidationError', () => {
    assert.throws(
      () => calculateRealApr({ loanAmount: 0, tenureMonths: 12, annualRatePct: 10, rateType: 'reducing' }),
      ValidationError
    );
    assert.throws(
      () => calculateRealApr({ loanAmount: 10000, tenureMonths: 12, annualRatePct: 10, rateType: 'reducing', processingFeeAmount: 10000 }),
      ValidationError
    );
    assert.throws(
      () => calculateRealApr({ loanAmount: 10000, tenureMonths: 12.5, annualRatePct: 10, rateType: 'reducing' }),
      ValidationError
    );
  });

  it('computes 0% loan EMI and IRR cleanly', () => {
    const emi = calculateEmi({ loanAmount: 60000, tenureMonths: 12, annualRatePct: 0, rateType: 'reducing' });
    assert.equal(emi, 5000);
    const irr = solveMonthlyIrr([60000, ...Array(12).fill(-5000)]);
    assert.equal(irr, 0);
  });
});
