import { prepareFileForUpload, startElapsedTimer } from './uploadOptimize.js';

const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15 MB
const ALLOWED_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

const FIELD_NAMES = [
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

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const state = {
  currentStep: 1,
  maxReachedStep: 1,
  selectedFile: null,
  fromExtraction: false,
  sources: {}, // fieldName -> exact phrase string | null
  missingFields: new Set(),
  activeAnimations: new Set(),
  lastCalculationResult: null,
};

// Elements
const els = {
  globalAlert: document.getElementById('global-alert'),
  globalAlertText: document.getElementById('global-alert-text'),
  stepPanels: {
    1: document.getElementById('step-1'),
    2: document.getElementById('step-2'),
    3: document.getElementById('step-3'),
  },
  stepIndicators: Array.from(document.querySelectorAll('[data-step-indicator]')),
  stepperRailFill: document.getElementById('stepper-rail-fill'),
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('file-input'),
  selectedFileName: document.getElementById('selected-file-name'),
  uploadError: document.getElementById('upload-error'),
  extractStatus: document.getElementById('extract-status'),
  btnExtract: document.getElementById('btn-extract'),
  btnManual: document.getElementById('btn-manual'),
  extractionSummary: document.getElementById('extraction-summary'),
  reviewForm: document.getElementById('review-form'),
  confirmCheckbox: document.getElementById('confirm-values'),
  reviewError: document.getElementById('review-error'),
  btnCalculate: document.getElementById('btn-calculate'),
  btnBackUpload: document.getElementById('btn-back-upload'),
  gapSentence: document.getElementById('results-gap-sentence'),
  advApr: document.getElementById('adv-apr'),
  advEar: document.getElementById('adv-ear'),
  advSub: document.getElementById('adv-sub'),
  advEmi: document.getElementById('adv-emi'),
  advDisbursed: document.getElementById('adv-disbursed'),
  advOutflow: document.getElementById('adv-outflow'),
  realApr: document.getElementById('real-apr'),
  realEar: document.getElementById('real-ear'),
  realEmi: document.getElementById('real-emi'),
  realDisbursed: document.getElementById('real-disbursed'),
  realOutflow: document.getElementById('real-outflow'),
  firstMonthNote: document.getElementById('first-month-note'),
  breakdownTbody: document.getElementById('breakdown-tbody'),
  redflagsContainer: document.getElementById('redflags-container'),
  btnEditNumbers: document.getElementById('btn-edit-numbers'),
  btnCheckAnother: document.getElementById('btn-check-another'),
  btnStep1DocCheck: document.getElementById('btn-step1-doccheck'),
  btnResultsDocCheck: document.getElementById('btn-results-doccheck'),
  monthlyIncomeInput: document.getElementById('f-monthlyIncome'),
  riskScoreBadge: document.getElementById('risk-score-badge'),
  riskScoreValue: document.getElementById('risk-score-value'),
  riskGaugeArc: document.getElementById('risk-gauge-arc'),
  riskScoreSummary: document.getElementById('risk-score-summary'),
  riskIncomeForm: document.getElementById('risk-income-form'),
  riskIncomeInput: document.getElementById('risk-income-input'),
  riskIncomeError: document.getElementById('risk-income-error'),
  btnUpdateRiskIncome: document.getElementById('btn-update-risk-income'),
  riskContributorsList: document.getElementById('risk-contributors-list'),
  riskAllFactorsList: document.getElementById('risk-all-factors-list'),
  methodologyModal: document.getElementById('methodology-modal'),
  btnOpenMethodology: document.getElementById('btn-open-methodology'),
  btnCloseModal: document.getElementById('btn-close-modal'),
  btnModalDone: document.getElementById('btn-modal-done'),
};

function notifyScene3D(detail) {
  window.dispatchEvent(new CustomEvent('realapr:update', { detail }));
}

function formatInr(amount) {
  return `₹${Number(amount).toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatInrPlain(amount) {
  return Number(amount).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatPct(value) {
  return Number(value).toFixed(2);
}

function cancelActiveNumberAnimations() {
  for (const rafId of state.activeAnimations) {
    cancelAnimationFrame(rafId);
  }
  state.activeAnimations.clear();
}

function animatePctText(el, targetValue, durationMs = 520) {
  if (!el) return;
  const finalStr = formatPct(targetValue);
  if (reducedMotion.matches) {
    el.textContent = finalStr;
    return;
  }

  const startTime = performance.now();
  const endNum = Number(targetValue);

  function tick(now) {
    const progress = Math.min(1, (now - startTime) / durationMs);
    // Smooth critically-damped ease-out
    const eased = 1 - Math.pow(1 - progress, 3.4);
    if (progress < 1) {
      el.textContent = formatPct(endNum * eased);
      const id = requestAnimationFrame(tick);
      state.activeAnimations.add(id);
    } else {
      el.textContent = finalStr;
    }
  }

  const firstId = requestAnimationFrame(tick);
  state.activeAnimations.add(firstId);
}

function showInlineError(el, message) {
  el.textContent = message;
  el.hidden = false;
}

function clearInlineError(el) {
  el.textContent = '';
  el.hidden = true;
}

function clearGlobalAlert() {
  els.globalAlertText.textContent = '';
  els.globalAlert.hidden = true;
}

function updateStepperProgress(stepNumber) {
  if (els.stepperRailFill) {
    const pct = ((stepNumber - 1) / 2) * 100;
    els.stepperRailFill.style.width = `${pct}%`;
  }

  for (const indicator of els.stepIndicators) {
    const num = Number(indicator.dataset.stepIndicator);
    indicator.classList.toggle('is-active', num === stepNumber);
    indicator.classList.toggle('is-done', num < stepNumber);
    const canJumpBack = num < stepNumber;
    indicator.classList.toggle('is-clickable', canJumpBack);
    if (canJumpBack) {
      indicator.setAttribute('tabindex', '0');
      indicator.setAttribute('role', 'button');
    } else {
      indicator.removeAttribute('tabindex');
      indicator.removeAttribute('role');
    }

    if (num === stepNumber) {
      indicator.setAttribute('aria-current', 'step');
    } else {
      indicator.removeAttribute('aria-current');
    }
  }
}

function goToStep(stepNumber) {
  state.currentStep = stepNumber;
  state.maxReachedStep = Math.max(state.maxReachedStep, stepNumber);
  clearGlobalAlert();

  for (const [step, panel] of Object.entries(els.stepPanels)) {
    const isTarget = Number(step) === stepNumber;
    panel.hidden = !isTarget;
    panel.classList.remove('is-entering');
    if (isTarget && !reducedMotion.matches) {
      // Force reflow so spring cascade replays smoothly on step transitions
      void panel.offsetWidth;
      panel.classList.add('is-entering');
    }
  }

  updateStepperProgress(stepNumber);
  notifyScene3D({ step: stepNumber });

  const heading = document.getElementById(`step-${stepNumber}-heading`);
  if (heading) {
    heading.focus({ preventScroll: true });
  }
  window.scrollTo({ top: 0, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
}

function validateFile(file) {
  if (!file) {
    return 'Select a PDF, PNG, JPG, or WebP file first.';
  }
  const type = file.type === 'image/jpg' ? 'image/jpeg' : file.type;
  const extOk = /\.(pdf|png|jpe?g|webp)$/i.test(file.name);
  if (!ALLOWED_TYPES.has(type) && !extOk) {
    return `Unsupported file type ("${file.name}"). Upload a PDF, PNG, JPG, or WebP file under 15 MB.`;
  }
  if (file.size > MAX_FILE_SIZE) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    return `This file is ${mb} MB. Upload a PDF or image that is 15 MB or smaller.`;
  }
  return null;
}

function handleSelectedFile(file) {
  clearInlineError(els.uploadError);
  const error = validateFile(file);
  if (error) {
    state.selectedFile = null;
    els.btnExtract.disabled = true;
    els.selectedFileName.hidden = true;
    showInlineError(els.uploadError, error);
    return;
  }

  state.selectedFile = file;
  const sizeLabel =
    file.size < 1024 * 1024
      ? `${Math.max(1, Math.round(file.size / 1024))} KB`
      : `${(file.size / (1024 * 1024)).toFixed(1)} MB`;
  els.selectedFileName.textContent = `${file.name} (${sizeLabel})`;
  els.selectedFileName.hidden = false;
  els.btnExtract.disabled = false;
  if (els.btnStep1DocCheck) els.btnStep1DocCheck.hidden = false;
  if (els.btnResultsDocCheck) els.btnResultsDocCheck.hidden = false;
  window.dispatchEvent(new CustomEvent('realapr:file-staged', { detail: { file } }));
  notifyScene3D({ step: 1, pillText: 'Ready to read', effectiveGapPct: 1.2 });
}

function resetReviewForm() {
  els.reviewForm.reset();
  els.confirmCheckbox.checked = false;
  clearInlineError(els.reviewError);
  state.sources = {};
  state.missingFields.clear();
  state.fromExtraction = false;
  els.extractionSummary.hidden = true;
  els.extractionSummary.classList.remove('is-complete');

  for (const name of FIELD_NAMES) {
    const wrap = document.querySelector(`[data-field-wrap="${name}"]`);
    const meta = document.querySelector(`[data-source-for="${name}"]`);
    if (wrap) wrap.classList.remove('is-missing');
    if (meta) {
      meta.textContent = '';
      meta.className = 'field-meta';
    }
  }
}

function populateFromExtraction(data) {
  resetReviewForm();
  state.fromExtraction = true;

  const fields = data.fields || {};
  let foundCount = 0;
  let missingCount = 0;

  for (const name of FIELD_NAMES) {
    const entry = fields[name] || { value: null, source: null };
    const input = document.getElementById(`f-${name}`);
    const wrap = document.querySelector(`[data-field-wrap="${name}"]`);
    const meta = document.querySelector(`[data-source-for="${name}"]`);

    if (!input || !wrap || !meta) continue;

    if (entry.value !== null && entry.value !== undefined) {
      foundCount += 1;
      if (typeof entry.value === 'boolean') {
        input.value = entry.value ? 'true' : 'false';
      } else {
        input.value = String(entry.value);
      }
      state.sources[name] = entry.source || null;
      wrap.classList.remove('is-missing');
      if (entry.source) {
        meta.textContent = `From your document: "${entry.source}"`;
        meta.className = 'field-meta is-source';
      } else {
        meta.textContent = 'Extracted from your document. Double-check this value.';
        meta.className = 'field-meta is-source';
      }
    } else {
      missingCount += 1;
      state.missingFields.add(name);
      input.value = '';
      wrap.classList.add('is-missing');
      meta.textContent = 'Not found in your document. Fill it in if your offer states it, or leave blank.';
      meta.className = 'field-meta is-missing-note';
    }
  }

  els.extractionSummary.hidden = false;
  if (missingCount === 0) {
    els.extractionSummary.classList.add('is-complete');
    els.extractionSummary.textContent = `Found all ${foundCount} fields from your document. Verify each phrase below before confirming.`;
  } else {
    els.extractionSummary.classList.remove('is-complete');
    els.extractionSummary.textContent = `Found ${foundCount} of ${FIELD_NAMES.length} fields. ${missingCount} field${missingCount === 1 ? ' is' : 's are'} highlighted in amber because the document did not state ${missingCount === 1 ? 'it' : 'them'} — never guessed.`;
  }

  previewBalanceFromForm();
}

function collectFormValues() {
  const values = {};
  for (const name of FIELD_NAMES) {
    const input = document.getElementById(`f-${name}`);
    if (!input) continue;
    const raw = input.value.trim();

    if (raw === '') {
      values[name] = null;
      continue;
    }

    if (name === 'insuranceDeducted' || name === 'autoDebitMandate') {
      values[name] = raw === 'true';
    } else if (name === 'rateType' || name === 'penaltyTerms') {
      values[name] = raw;
    } else {
      values[name] = Number(raw);
    }
  }
  const incomeRaw = els.monthlyIncomeInput?.value?.trim() || '';
  values.monthlyIncome = incomeRaw === '' ? null : Number(incomeRaw);
  return values;
}

// Lightweight client-side preview hint solely to tilt the 3D hero balance while editing Step 2
function previewBalanceFromForm() {
  const v = collectFormValues();
  const P = v.loanAmount && v.loanAmount > 0 ? v.loanAmount : 0;
  if (!P) {
    notifyScene3D({ step: 2, effectiveGapPct: 0, confirmed: false, pillText: 'Enter figures' });
    return;
  }

  const pf = v.processingFeeAmount > 0
    ? v.processingFeeAmount
    : v.processingFeePct > 0
      ? (P * v.processingFeePct) / 100
      : 0;
  const gst = v.gstPct !== null && Number.isFinite(v.gstPct) ? v.gstPct : 18;
  const upfront =
    (pf + (v.documentationFee || 0) + (v.adminFee || 0)) * (1 + gst / 100) +
    (v.otherUpfrontCharges || 0) +
    (v.insurancePremium || 0);
  const tenureYears = Math.max(0.25, (v.tenureMonths || 12) / 12);
  const flatBoost = v.rateType === 'flat' && v.annualRatePct > 0 ? v.annualRatePct * 0.78 : 0;
  const feeApprox = (upfront / P / tenureYears) * 100 * 1.65;
  const approxGap = Math.max(0, flatBoost + feeApprox);

  notifyScene3D({
    step: 2,
    effectiveGapPct: approxGap,
    confirmed: false,
    pillText: 'Live preview',
  });
}

function appendBreakdownRow(tbody, item, note, amount, rowClass = '', rowIndex = 0) {
  const tr = document.createElement('tr');
  tr.className = rowClass ? `${rowClass} row-stagger` : 'row-stagger';
  tr.style.setProperty('--row-index', String(rowIndex));

  const tdItem = document.createElement('td');
  tdItem.textContent = item;

  const tdNote = document.createElement('td');
  tdNote.className = 'table-note';
  tdNote.textContent = note;

  const tdAmount = document.createElement('td');
  tdAmount.className = 'num';
  tdAmount.textContent = formatInrPlain(amount);

  tr.append(tdItem, tdNote, tdAmount);
  tbody.appendChild(tr);
}

function buildRiskFactorElement(factor) {
  const row = document.createElement('div');
  row.className = `risk-factor-row${factor.points === 0 ? ' is-zero' : ''}`;

  const top = document.createElement('div');
  top.className = 'risk-factor-top';

  const title = document.createElement('span');
  title.className = 'risk-factor-title';
  title.textContent = factor.title;

  const pills = document.createElement('div');
  pills.className = 'risk-factor-pills';

  const metric = document.createElement('span');
  metric.className = 'risk-metric-pill';
  metric.textContent = factor.metric;

  const pts = document.createElement('span');
  const ratio = factor.maxPoints > 0 ? factor.points / factor.maxPoints : 0;
  pts.className = `risk-pts-pill${factor.points === 0 ? ' is-zero' : ratio >= 0.75 ? ' is-heavy' : ''}`;
  pts.textContent = `+${factor.points} / ${factor.maxPoints} pts`;

  pills.append(metric, pts);
  top.append(title, pills);

  const bar = document.createElement('div');
  bar.className = 'risk-factor-bar';
  const fill = document.createElement('div');
  fill.className = 'risk-factor-bar-fill';
  fill.style.width = `${Math.round(ratio * 100)}%`;
  bar.appendChild(fill);

  const reason = document.createElement('p');
  reason.className = 'risk-factor-reason';
  reason.textContent = factor.reason;

  row.append(top, bar, reason);
  return row;
}

function renderRiskScore(riskScore) {
  if (!riskScore || !els.riskScoreValue) return;
  const levelClass = `risk-${String(riskScore.level || 'Low').toLowerCase()}`;

  els.riskScoreValue.textContent = String(riskScore.score);
  if (els.riskScoreBadge) {
    els.riskScoreBadge.textContent = riskScore.label;
    els.riskScoreBadge.className = `risk-level-badge ${levelClass}`;
  }
  if (els.riskGaugeArc) {
    const circumference = 314.16;
    const offset = circumference * (1 - Math.min(100, Math.max(0, riskScore.score)) / 100);
    els.riskGaugeArc.style.strokeDashoffset = String(offset.toFixed(2));
    els.riskGaugeArc.setAttribute('class', `risk-gauge-arc ${levelClass}`);
  }
  if (els.riskIncomeInput) {
    els.riskIncomeInput.value =
      riskScore.monthlyIncome !== null && riskScore.monthlyIncome !== undefined
        ? String(riskScore.monthlyIncome)
        : '';
  }
  if (els.riskScoreSummary) {
    const count = riskScore.contributors.length;
    if (count === 0) {
      els.riskScoreSummary.textContent =
        'Scored 0 / 100 — no cost-risk triggers were added from the confirmed terms.';
    } else {
      els.riskScoreSummary.textContent = `${count} cost-risk factor${count === 1 ? '' : 's'} contributed ${riskScore.score} of 100 points${riskScore.incomeProvided ? ` (including ${riskScore.emiToIncomePct.toFixed(1)}% EMI-to-income ratio)` : ' (enter optional monthly income below to include EMI-to-income burden)'}.`;
    }
  }

  if (els.riskContributorsList) {
    els.riskContributorsList.textContent = '';
    if (riskScore.contributors.length === 0) {
      const clean = document.createElement('p');
      clean.className = 'no-flags-note';
      clean.textContent =
        'No cost-risk points triggered from fees, rate structure, prepayment, or insurance.';
      els.riskContributorsList.appendChild(clean);
    } else {
      for (const factor of riskScore.contributors) {
        els.riskContributorsList.appendChild(buildRiskFactorElement(factor));
      }
    }
  }

  if (els.riskAllFactorsList) {
    els.riskAllFactorsList.textContent = '';
    for (const factor of riskScore.factors || []) {
      els.riskAllFactorsList.appendChild(buildRiskFactorElement(factor));
    }
  }
}

function renderResults(result) {
  cancelActiveNumberAnimations();
  state.lastCalculationResult = result;
  const { inputs, advertised, real, gap, breakdown, redFlags, riskScore } = result;

  // Advertised cost card
  animatePctText(els.advApr, advertised.aprPct);
  els.advEar.textContent = formatPct(advertised.earPct);
  els.advEmi.textContent = formatInr(advertised.emi);
  els.advDisbursed.textContent = formatInr(advertised.netDisbursed);
  els.advOutflow.textContent = formatInr(advertised.monthlyOutflow);

  if (inputs.rateType === 'flat') {
    els.advSub.textContent = '';
    const line1 = document.createTextNode(
      `Stated as ${formatPct(advertised.statedRatePct)}% flat · zero-fee EAR: `
    );
    const strong = document.createElement('strong');
    strong.textContent = formatPct(advertised.earPct);
    const pct = document.createTextNode('%');
    els.advSub.append(line1, strong, pct);
  } else {
    els.advSub.textContent = '';
    const line1 = document.createTextNode('Effective annual rate: ');
    const strong = document.createElement('strong');
    strong.textContent = formatPct(advertised.earPct);
    const pct = document.createTextNode('%');
    els.advSub.append(line1, strong, pct);
  }

  // Real cost card
  animatePctText(els.realApr, real.aprPct);
  els.realEar.textContent = formatPct(real.earPct);
  els.realEmi.textContent = formatInr(real.emi);
  els.realDisbursed.textContent = formatInr(real.netDisbursed);
  els.realOutflow.textContent = formatInr(real.monthlyOutflow);

  if (real.firstMonthOutflow > real.monthlyOutflow) {
    els.firstMonthNote.hidden = false;
    els.firstMonthNote.textContent = `Month 1 outflow is ${formatInr(real.firstMonthOutflow)} (includes non-deducted insurance premium of ${formatInr(breakdown.insurancePremium)}).`;
  } else {
    els.firstMonthNote.hidden = true;
    els.firstMonthNote.textContent = '';
  }

  // Gap sentence & 3D balance update
  const feeGap = formatPct(gap.aprPctPoints);
  if (inputs.rateType === 'flat') {
    const totalGap = formatPct(gap.vsStatedRatePctPoints);
    els.gapSentence.classList.remove('is-zero');
    els.gapSentence.textContent = `The real APR is ${totalGap} percentage points above the stated ${formatPct(inputs.annualRatePct)}% flat rate (${feeGap} percentage points from fees and charges alone, after the flat-rate structure).`;
    notifyScene3D({
      step: 3,
      effectiveGapPct: Math.max(0, gap.vsStatedRatePctPoints),
      confirmed: true,
      pillText: `+${totalGap} pp gap`,
    });
  } else if (gap.aprPctPoints <= 0) {
    els.gapSentence.classList.add('is-zero');
    els.gapSentence.textContent = 'There is a 0.00 percentage point gap between the advertised cost and the real cost based on the numbers you confirmed.';
    notifyScene3D({
      step: 3,
      effectiveGapPct: 0,
      confirmed: true,
      pillText: '0.00 pp gap',
    });
  } else {
    els.gapSentence.classList.remove('is-zero');
    els.gapSentence.textContent = `Hidden fees and charges create a gap of ${feeGap} percentage points — raising your true APR from ${formatPct(advertised.aprPct)}% to ${formatPct(real.aprPct)}%.`;
    notifyScene3D({
      step: 3,
      effectiveGapPct: gap.aprPctPoints,
      confirmed: true,
      pillText: `+${feeGap} pp gap`,
    });
  }

  // Breakdown table
  els.breakdownTbody.textContent = '';
  let rowIdx = 0;
  appendBreakdownRow(
    els.breakdownTbody,
    'Sanctioned loan amount',
    `${inputs.tenureMonths} months at ${formatPct(inputs.annualRatePct)}% (${inputs.rateType})`,
    breakdown.loanAmount,
    '',
    rowIdx++
  );

  const pfNote =
    inputs.processingFeeSourceMode === 'percent'
      ? `${formatPct(inputs.processingFeePctUsed)}% of loan amount`
      : inputs.processingFeeSourceMode === 'amount'
        ? 'Fixed INR fee'
        : 'None entered';
  appendBreakdownRow(els.breakdownTbody, 'Processing fee', pfNote, breakdown.processingFee, '', rowIdx++);
  appendBreakdownRow(els.breakdownTbody, 'Documentation fee', 'One-time upfront', breakdown.documentationFee, '', rowIdx++);
  appendBreakdownRow(els.breakdownTbody, 'Admin fee', 'One-time upfront', breakdown.adminFee, '', rowIdx++);
  appendBreakdownRow(
    els.breakdownTbody,
    `GST (${formatPct(breakdown.gstPct)}%)`,
    'On processing, documentation, and admin fees',
    breakdown.gstAmount,
    '',
    rowIdx++
  );
  appendBreakdownRow(
    els.breakdownTbody,
    'Other upfront charges',
    'Stamp duty, login, or other one-time fees',
    breakdown.otherUpfrontCharges,
    '',
    rowIdx++
  );
  appendBreakdownRow(
    els.breakdownTbody,
    'Insurance premium',
    breakdown.insurancePremium === 0
      ? 'None entered'
      : breakdown.insuranceDeducted
        ? 'Deducted from disbursal'
        : 'Added to first instalment',
    breakdown.insurancePremium,
    '',
    rowIdx++
  );
  appendBreakdownRow(
    els.breakdownTbody,
    'Net amount actually received',
    `Loan minus ${formatInr(breakdown.upfrontDeductions)} upfront deductions (${formatPct(real.upfrontDeductionsPct)}%)`,
    breakdown.netDisbursed,
    'row-disbursed',
    rowIdx++
  );
  appendBreakdownRow(
    els.breakdownTbody,
    'Extra monthly charge',
    breakdown.monthlyCharge > 0
      ? `${formatInr(breakdown.monthlyCharge)}/month × ${inputs.tenureMonths} months`
      : 'None entered',
    breakdown.totalMonthlyCharges,
    '',
    rowIdx++
  );
  appendBreakdownRow(
    els.breakdownTbody,
    'Total interest over the loan',
    'Total EMI minus principal',
    breakdown.totalInterest,
    'row-subtotal',
    rowIdx++
  );
  appendBreakdownRow(
    els.breakdownTbody,
    'Total fees, GST, insurance & monthly charges',
    'All non-interest charges combined',
    breakdown.totalCharges,
    'row-subtotal',
    rowIdx++
  );
  appendBreakdownRow(
    els.breakdownTbody,
    'Total interest and charges',
    'Total cost of borrowing above net received',
    breakdown.totalInterestAndCharges,
    'row-total',
    rowIdx++
  );

  // Red flags
  els.redflagsContainer.textContent = '';
  if (!redFlags || redFlags.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'no-flags-note';
    empty.textContent =
      'No standard red flags were triggered by the numbers you confirmed. Still check your full agreement for clauses not entered here.';
    els.redflagsContainer.appendChild(empty);
  } else {
    redFlags.forEach((flag, idx) => {
      const card = document.createElement('article');
      card.className = `redflag-item${flag.severity === 'high' ? ' is-high' : ''}`;
      card.style.setProperty('--flag-index', String(idx));

      const head = document.createElement('div');
      head.className = 'redflag-head';

      const pill = document.createElement('span');
      pill.className = 'severity-pill';
      pill.textContent = flag.severity === 'high' ? 'High risk' : 'Watch';

      const title = document.createElement('h4');
      title.className = 'redflag-title';
      title.textContent = flag.title;

      const detail = document.createElement('p');
      detail.className = 'redflag-detail';
      detail.textContent = flag.detail;

      head.append(pill, title);
      card.append(head, detail);
      els.redflagsContainer.appendChild(card);
    });
  }

  renderRiskScore(riskScore);
  if (els.btnResultsDocCheck) {
    els.btnResultsDocCheck.hidden = !state.selectedFile;
  }
}

// Micro-interactions: pointer specular sheen on buttons & 3D micro-tilt on comparison cards
function wireTactileSurfaces() {
  document.addEventListener('pointermove', (e) => {
    const btn = e.target.closest?.('.btn');
    if (btn && !btn.disabled) {
      const rect = btn.getBoundingClientRect();
      btn.style.setProperty('--mx', `${e.clientX - rect.left}px`);
      btn.style.setProperty('--my', `${e.clientY - rect.top}px`);
    }
  });

  const tiltCards = document.querySelectorAll('.tilt-card');
  for (const card of tiltCards) {
    card.addEventListener('pointermove', (e) => {
      if (reducedMotion.matches) return;
      const rect = card.getBoundingClientRect();
      const px = (e.clientX - rect.left) / Math.max(1, rect.width);
      const py = (e.clientY - rect.top) / Math.max(1, rect.height);
      const ry = (px - 0.5) * 4.2;
      const rx = (0.5 - py) * 3.4;
      card.style.setProperty('--rx', `${rx.toFixed(2)}deg`);
      card.style.setProperty('--ry', `${ry.toFixed(2)}deg`);
      card.style.setProperty('--cx', `${(px * 100).toFixed(1)}%`);
      card.style.setProperty('--cy', `${(py * 100).toFixed(1)}%`);
    });

    card.addEventListener('pointerleave', () => {
      card.style.setProperty('--rx', '0deg');
      card.style.setProperty('--ry', '0deg');
    });
  }
}

// Stepper click-back navigation on completed steps
for (const indicator of els.stepIndicators) {
  const activateStep = () => {
    const targetStep = Number(indicator.dataset.stepIndicator);
    if (targetStep < state.currentStep) {
      goToStep(targetStep);
    }
  };
  indicator.addEventListener('click', activateStep);
  indicator.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activateStep();
    }
  });
}

// Methodology <dialog> modal wiring
if (els.methodologyModal && els.btnOpenMethodology) {
  els.btnOpenMethodology.addEventListener('click', () => {
    if (typeof els.methodologyModal.showModal === 'function') {
      els.methodologyModal.showModal();
    } else {
      els.methodologyModal.setAttribute('open', '');
    }
  });

  const closeModal = () => {
    if (typeof els.methodologyModal.close === 'function') {
      els.methodologyModal.close();
    } else {
      els.methodologyModal.removeAttribute('open');
    }
    els.btnOpenMethodology.focus();
  };

  els.btnCloseModal?.addEventListener('click', closeModal);
  els.btnModalDone?.addEventListener('click', closeModal);

  els.methodologyModal.addEventListener('click', (e) => {
    if (e.target === els.methodologyModal) {
      closeModal();
    }
  });
}

// Event wiring: Step 1
els.dropzone.addEventListener('click', () => els.fileInput.click());
els.dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    els.fileInput.click();
  }
});

els.fileInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) handleSelectedFile(file);
});

for (const evtName of ['dragenter', 'dragover']) {
  els.dropzone.addEventListener(evtName, (e) => {
    e.preventDefault();
    e.stopPropagation();
    els.dropzone.classList.add('is-dragover');
  });
}

for (const evtName of ['dragleave', 'drop']) {
  els.dropzone.addEventListener(evtName, (e) => {
    e.preventDefault();
    e.stopPropagation();
    els.dropzone.classList.remove('is-dragover');
  });
}

els.dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) handleSelectedFile(file);
});

els.btnExtract.addEventListener('click', async () => {
  if (!state.selectedFile) return;

  clearInlineError(els.uploadError);
  els.extractStatus.hidden = false;
  els.btnExtract.disabled = true;
  els.btnManual.disabled = true;
  notifyScene3D({ extracting: true, pillText: 'Scanning offer…' });

  const statusTextEl = els.extractStatus.querySelector('span:last-child');
  const stopTimer = startElapsedTimer(
    statusTextEl,
    'Reading your document on the server and checking each fee clause…'
  );

  try {
    const prepared = await prepareFileForUpload(state.selectedFile);
    const formData = new FormData();
    formData.append('file', prepared.file);

    const res = await fetch('/api/extract', {
      method: 'POST',
      body: formData,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        payload.error || 'Could not read the uploaded file. Check the file format and retry, or enter numbers by hand.'
      );
    }

    populateFromExtraction(payload);
    goToStep(2);
  } catch (err) {
    notifyScene3D({ extracting: false, pillText: '0.00 pp gap' });
    showInlineError(
      els.uploadError,
      err.message || 'Network error while uploading the document. Check your connection and try again.'
    );
  } finally {
    stopTimer();
    els.extractStatus.hidden = true;
    els.btnExtract.disabled = !state.selectedFile;
    els.btnManual.disabled = false;
    notifyScene3D({ extracting: false });
  }
});

els.btnManual.addEventListener('click', () => {
  resetReviewForm();
  goToStep(2);
  previewBalanceFromForm();
});

// Clear missing highlight softly once user edits a missing field + update 3D preview
for (const name of FIELD_NAMES) {
  const input = document.getElementById(`f-${name}`);
  const wrap = document.querySelector(`[data-field-wrap="${name}"]`);
  if (!input || !wrap) continue;

  const onFieldEdit = () => {
    if (state.missingFields.has(name) && input.value.trim() !== '') {
      wrap.classList.remove('is-missing');
    } else if (state.missingFields.has(name) && input.value.trim() === '') {
      wrap.classList.add('is-missing');
    }
    els.confirmCheckbox.checked = false;
    previewBalanceFromForm();
  };

  input.addEventListener('input', onFieldEdit);
  input.addEventListener('change', onFieldEdit);
}

// Step 2 submit
els.reviewForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  clearInlineError(els.reviewError);

  if (!els.confirmCheckbox.checked) {
    showInlineError(
      els.reviewError,
      'Tick the confirmation box first to confirm you have checked these numbers against your offer.'
    );
    els.confirmCheckbox.focus();
    return;
  }

  const values = collectFormValues();
  if (!values.loanAmount || values.loanAmount <= 0) {
    showInlineError(els.reviewError, 'Enter a loan amount greater than 0.');
    document.getElementById('f-loanAmount').focus();
    return;
  }
  if (!values.tenureMonths || !Number.isInteger(values.tenureMonths) || values.tenureMonths < 1) {
    showInlineError(els.reviewError, 'Enter the loan tenure as a whole number of months (for example, 24).');
    document.getElementById('f-tenureMonths').focus();
    return;
  }
  if (values.annualRatePct === null || Number.isNaN(values.annualRatePct) || values.annualRatePct < 0) {
    showInlineError(els.reviewError, 'Enter the annual interest rate percentage (for example, 14 or 0).');
    document.getElementById('f-annualRatePct').focus();
    return;
  }
  if (values.rateType !== 'flat' && values.rateType !== 'reducing') {
    showInlineError(els.reviewError, 'Select whether the interest rate is reducing balance or flat rate.');
    document.getElementById('f-rateType').focus();
    return;
  }

  els.btnCalculate.disabled = true;
  els.btnCalculate.textContent = 'Calculating…';

  try {
    const res = await fetch('/api/calculate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmed: true, values }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        payload.error || 'Calculation failed. Review your entered numbers and try again.'
      );
    }

    renderResults(payload);
    goToStep(3);
  } catch (err) {
    showInlineError(
      els.reviewError,
      err.message || 'Network error while calculating Real APR. Retry in a moment.'
    );
  } finally {
    els.btnCalculate.disabled = false;
    els.btnCalculate.textContent = 'Calculate Real APR';
  }
});

els.btnBackUpload.addEventListener('click', () => goToStep(1));

// Step 3 actions
els.btnEditNumbers.addEventListener('click', () => {
  clearInlineError(els.reviewError);
  goToStep(2);
});

els.btnCheckAnother.addEventListener('click', () => {
  state.selectedFile = null;
  state.lastCalculationResult = null;
  els.fileInput.value = '';
  els.selectedFileName.hidden = true;
  els.btnExtract.disabled = true;
  if (els.btnStep1DocCheck) els.btnStep1DocCheck.hidden = true;
  if (els.btnResultsDocCheck) els.btnResultsDocCheck.hidden = true;
  clearInlineError(els.uploadError);
  resetReviewForm();
  notifyScene3D({ reset: true, step: 1 });
  goToStep(1);
});

// Inline optional monthly income update directly on Step 3 Risk Score card
if (els.riskIncomeForm) {
  els.riskIncomeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.lastCalculationResult) return;
    clearInlineError(els.riskIncomeError);

    const raw = els.riskIncomeInput.value.trim();
    const monthlyIncome = raw === '' ? null : Number(raw);
    if (monthlyIncome !== null && (!Number.isFinite(monthlyIncome) || monthlyIncome <= 0)) {
      showInlineError(els.riskIncomeError, 'Enter a positive monthly income in INR, or leave blank.');
      return;
    }

    els.btnUpdateRiskIncome.disabled = true;
    els.btnUpdateRiskIncome.textContent = 'Updating…';
    try {
      const res = await fetch('/api/risk-score', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          aprResult: state.lastCalculationResult,
          monthlyIncome,
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(payload.error || 'Could not update Loan Risk Score.');
      }
      state.lastCalculationResult.riskScore = payload;
      if (els.monthlyIncomeInput) {
        els.monthlyIncomeInput.value = monthlyIncome !== null ? String(monthlyIncome) : '';
      }
      renderRiskScore(payload);
    } catch (err) {
      showInlineError(els.riskIncomeError, err.message || 'Could not recalculate Loan Risk Score.');
    } finally {
      els.btnUpdateRiskIncome.disabled = false;
      els.btnUpdateRiskIncome.textContent = 'Update EMI ratio';
    }
  });
}

// Bridge uploaded Single Offer file into Document Check tab
for (const btn of [els.btnStep1DocCheck, els.btnResultsDocCheck]) {
  btn?.addEventListener('click', () => {
    if (!state.selectedFile) return;
    window.dispatchEvent(
      new CustomEvent('realapr:open-doccheck', { detail: { file: state.selectedFile } })
    );
  });
}

wireTactileSurfaces();
updateStepperProgress(1);
