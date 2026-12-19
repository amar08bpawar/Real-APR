/**
 * Frontend controller for:
 * - Module tab navigation (Single Offer APR | Document Check | Loan Agent)
 * - Module 2: Document Check (warning signs & RBI verification)
 * - Module 3: Loan Agent (2–3 offers, Gemini function calling with human approval)
 */

import { prepareFileForUpload, startElapsedTimer } from './uploadOptimize.js';

const MAX_FILE_SIZE = 15 * 1024 * 1024;
const ALLOWED_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function formatInr(amount) {
  return `₹${Number(amount).toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatPct(value) {
  return Number(value).toFixed(2);
}

function validateFile(file) {
  if (!file) return 'Select a PDF, PNG, JPG, or WebP file first.';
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

function formatFileSize(size) {
  return size < 1024 * 1024
    ? `${Math.max(1, Math.round(size / 1024))} KB`
    : `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function showError(el, msg) {
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
}

function clearError(el) {
  if (!el) return;
  el.textContent = '';
  el.hidden = true;
}

function notifyScene3D(detail) {
  window.dispatchEvent(new CustomEvent('realapr:update', { detail }));
}

/* ============================================================================
   MODULE SWITCHER TABS
   ============================================================================ */
const tabButtons = Array.from(document.querySelectorAll('[data-module-tab]'));
const modulePanels = {
  single: document.getElementById('module-single'),
  doccheck: document.getElementById('module-doccheck'),
  agent: document.getElementById('module-agent'),
};

function switchModule(target) {
  if (!modulePanels[target]) return;

  for (const btn of tabButtons) {
    const isActive = btn.dataset.moduleTab === target;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
  }

  for (const [key, panel] of Object.entries(modulePanels)) {
    if (!panel) continue;
    const isTarget = key === target;
    panel.hidden = !isTarget;
    if (isTarget && !reducedMotion.matches) {
      const firstCard = panel.querySelector('.step-panel:not([hidden])');
      if (firstCard) {
        firstCard.classList.remove('is-entering');
        void firstCard.offsetWidth;
        firstCard.classList.add('is-entering');
      }
    }
  }
}

tabButtons.forEach((btn, idx) => {
  btn.addEventListener('click', () => switchModule(btn.dataset.moduleTab));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const nextIdx =
        e.key === 'ArrowRight'
          ? (idx + 1) % tabButtons.length
          : (idx - 1 + tabButtons.length) % tabButtons.length;
      tabButtons[nextIdx].focus();
      switchModule(tabButtons[nextIdx].dataset.moduleTab);
    }
  });
});

/* ============================================================================
   MODULE 2: DOCUMENT CHECK (WARNING SIGNS & RBI VERIFICATION)
   ============================================================================ */
const docState = {
  selectedFile: null,
  stagedSingleOfferFile: null,
};

const docEls = {
  dropzone: document.getElementById('doccheck-dropzone'),
  fileInput: document.getElementById('doccheck-file-input'),
  selectedFile: document.getElementById('doccheck-selected-file'),
  error: document.getElementById('doccheck-error'),
  status: document.getElementById('doccheck-status'),
  btnRun: document.getElementById('btn-run-doccheck'),
  btnReuse: document.getElementById('btn-doccheck-reuse'),
  results: document.getElementById('doccheck-results'),
  summary: document.getElementById('doccheck-summary'),
  impliedCard: document.getElementById('doccheck-implied-card'),
  matrix: document.getElementById('doccheck-matrix'),
  warningsList: document.getElementById('doccheck-warnings-list'),
  rbiPrompt: document.getElementById('doccheck-rbi-prompt'),
  rbiLinks: document.getElementById('doccheck-rbi-links'),
};

function stageDocCheckFile(file) {
  clearError(docEls.error);
  const err = validateFile(file);
  if (err) {
    docState.selectedFile = null;
    docEls.btnRun.disabled = true;
    docEls.selectedFile.hidden = true;
    showError(docEls.error, err);
    return false;
  }
  docState.selectedFile = file;
  docEls.selectedFile.textContent = `${file.name} (${formatFileSize(file.size)})`;
  docEls.selectedFile.hidden = false;
  docEls.btnRun.disabled = false;
  return true;
}

window.addEventListener('realapr:file-staged', (e) => {
  const file = e.detail?.file || null;
  docState.stagedSingleOfferFile = file;
  if (docEls.btnReuse) {
    docEls.btnReuse.hidden = !file;
    if (file) {
      docEls.btnReuse.textContent = `Use "${file.name}" from Single Offer`;
    }
  }
});

window.addEventListener('realapr:open-doccheck', (e) => {
  const file = e.detail?.file;
  switchModule('doccheck');
  if (file && stageDocCheckFile(file)) {
    runDocumentCheckRequest();
  }
});

if (docEls.dropzone) {
  docEls.dropzone.addEventListener('click', () => docEls.fileInput.click());
  docEls.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      docEls.fileInput.click();
    }
  });
  docEls.fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) stageDocCheckFile(file);
  });

  for (const evt of ['dragenter', 'dragover']) {
    docEls.dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      docEls.dropzone.classList.add('is-dragover');
    });
  }
  for (const evt of ['dragleave', 'drop']) {
    docEls.dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      docEls.dropzone.classList.remove('is-dragover');
    });
  }
  docEls.dropzone.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) stageDocCheckFile(file);
  });
}

docEls.btnReuse?.addEventListener('click', () => {
  if (docState.stagedSingleOfferFile) {
    stageDocCheckFile(docState.stagedSingleOfferFile);
  }
});

function renderDocumentCheckResults(data) {
  docEls.results.hidden = false;
  docEls.results.classList.remove('is-entering');
  if (!reducedMotion.matches) {
    void docEls.results.offsetWidth;
    docEls.results.classList.add('is-entering');
  }

  const warningCount = Array.isArray(data.warningSigns) ? data.warningSigns.length : 0;
  docEls.summary.textContent = data.summary || '';
  docEls.summary.classList.toggle('is-zero', warningCount === 0);

  // Implied rate cross-check
  const imp = data.impliedRateAnalysis;
  docEls.impliedCard.textContent = '';
  if (imp && imp.impliedReducingAprPct !== null) {
    docEls.impliedCard.hidden = false;
    const heading = document.createElement('strong');
    heading.textContent = 'Deterministic implied-rate check (from figures printed in the document)';
    const grid = document.createElement('div');
    grid.className = 'implied-rate-grid';

    const stats = [
      ['Stated loan', formatInr(imp.loanAmount)],
      ['Stated EMI', `${formatInr(imp.statedEmi)} × ${imp.tenureMonths}m`],
      [
        'Printed rate',
        imp.printedRatePct !== null
          ? `${formatPct(imp.printedRatePct)}%${imp.printedRateType ? ` (${imp.printedRateType})` : ''}`
          : 'Not printed',
      ],
      ['Rate implied by EMI', `${formatPct(imp.impliedReducingAprPct)}% p.a. (reducing)`],
    ];
    if (imp.differencePctPoints !== null) {
      const sign = imp.differencePctPoints >= 0 ? '+' : '';
      stats.push(['Difference', `${sign}${formatPct(imp.differencePctPoints)} pp`]);
    }
    for (const [label, value] of stats) {
      const box = document.createElement('div');
      box.className = 'implied-stat';
      const l = document.createElement('span');
      l.className = 'implied-stat-label';
      l.textContent = label;
      const v = document.createElement('span');
      v.className = 'implied-stat-val';
      v.textContent = value;
      box.append(l, v);
      grid.appendChild(box);
    }
    docEls.impliedCard.append(heading, grid);
  } else {
    docEls.impliedCard.hidden = true;
  }

  // 5-check audit matrix
  docEls.matrix.textContent = '';
  for (const check of data.checksRun || []) {
    const card = document.createElement('div');
    card.className = `check-matrix-card${
      check.status === 'warning_sign'
        ? ' is-warning'
        : check.status === 'clear'
          ? ' is-clear'
          : ''
    }`;

    const head = document.createElement('div');
    head.className = 'check-matrix-head';

    const title = document.createElement('span');
    title.className = 'check-matrix-title';
    title.textContent = check.label;

    const pill = document.createElement('span');
    pill.className = `check-status-pill status-${check.status}`;
    pill.textContent =
      check.status === 'warning_sign'
        ? 'Warning sign'
        : check.status === 'clear'
          ? 'Consistent'
          : 'Not stated';

    head.append(title, pill);

    const note = document.createElement('p');
    note.className = 'check-matrix-note';
    note.textContent = check.note;

    card.append(head, note);
    docEls.matrix.appendChild(card);
  }

  // Warning signs list with verbatim quoted sources
  docEls.warningsList.textContent = '';
  if (!data.warningSigns || data.warningSigns.length === 0) {
    const none = document.createElement('p');
    none.className = 'no-flags-note';
    none.textContent =
      'No internal inconsistency warning signs were flagged in this document. Still verify the lender directly on the RBI website before paying any fee or signing.';
    docEls.warningsList.appendChild(none);
  } else {
    data.warningSigns.forEach((item, idx) => {
      const card = document.createElement('article');
      card.className = `redflag-item${item.severity === 'high' ? ' is-high' : ''}`;
      card.style.setProperty('--flag-index', String(idx));

      const head = document.createElement('div');
      head.className = 'redflag-head';

      const pill = document.createElement('span');
      pill.className = 'severity-pill';
      pill.textContent =
        item.severity === 'high'
          ? 'High severity'
          : item.severity === 'medium'
            ? 'Medium severity'
            : 'Low severity';

      const title = document.createElement('h4');
      title.className = 'redflag-title';
      title.textContent = item.title;

      head.append(pill, title);

      const explanation = document.createElement('p');
      explanation.className = 'redflag-detail';
      explanation.textContent = item.explanation;

      const quote = document.createElement('p');
      quote.className = 'quoted-source-block';
      const qLabel = document.createElement('span');
      qLabel.className = 'quoted-source-label';
      qLabel.textContent = 'From your document:';
      const qText = document.createTextNode(` "${item.quotedSource}"`);
      quote.append(qLabel, qText);

      card.append(head, explanation, quote);
      docEls.warningsList.appendChild(card);
    });
  }

  // RBI Verification prompt
  const rbi = data.rbiVerification;
  docEls.rbiPrompt.textContent = rbi?.prompt || '';
  docEls.rbiLinks.textContent = '';
  for (const link of rbi?.links || []) {
    const a = document.createElement('a');
    a.className = 'btn btn-secondary btn-sm rbi-link-btn';
    a.href = link.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = `${link.label} ↗`;
    docEls.rbiLinks.appendChild(a);
  }

  const resultsHeading = document.getElementById('doccheck-results-heading');
  resultsHeading?.focus({ preventScroll: false });
}

async function runDocumentCheckRequest() {
  if (!docState.selectedFile) return;
  clearError(docEls.error);
  docEls.status.hidden = false;
  docEls.btnRun.disabled = true;
  notifyScene3D({ extracting: true, pillText: 'Auditing document…' });

  const statusTextEl = docEls.status.querySelector('span:last-child');
  const stopTimer = startElapsedTimer(
    statusTextEl,
    'Comparing printed rates, EMI maths, totals, and fine print on the server…'
  );

  try {
    const prepared = await prepareFileForUpload(docState.selectedFile);
    const formData = new FormData();
    formData.append('file', prepared.file);

    const res = await fetch('/api/document-check', {
      method: 'POST',
      body: formData,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        payload.error || 'Document Check could not read this file. Upload a legible PDF or image and retry.'
      );
    }
    renderDocumentCheckResults(payload);
    const count = payload.warningSigns?.length || 0;
    notifyScene3D({
      extracting: false,
      effectiveGapPct: count > 0 ? Math.min(12, count * 2.4) : 0,
      confirmed: true,
      pillText: count === 0 ? '0 warning signs' : `${count} warning sign${count === 1 ? '' : 's'}`,
    });
  } catch (err) {
    showError(docEls.error, err.message || 'Network error during Document Check. Retry in a moment.');
    notifyScene3D({ extracting: false, pillText: '0.00 pp gap' });
  } finally {
    stopTimer();
    docEls.status.hidden = true;
    docEls.btnRun.disabled = !docState.selectedFile;
  }
}

docEls.btnRun?.addEventListener('click', runDocumentCheckRequest);

/* ============================================================================
   MODULE 3: LOAN AGENT (GEMINI FUNCTION CALLING + HUMAN APPROVAL)
   ============================================================================ */
function createDefaultSlot(index) {
  const letters = ['A', 'B', 'C'];
  return {
    slotIndex: index,
    label: `Offer ${letters[index] || index + 1}`,
    mode: 'file', // 'file' | 'manual'
    file: null,
    values: {
      loanAmount: '',
      tenureMonths: '',
      annualRatePct: '',
      rateType: 'reducing',
      processingFeePct: '',
      processingFeeAmount: '',
      documentationFee: '',
      adminFee: '',
      otherUpfrontCharges: '',
      gstPct: '18',
      insurancePremium: '',
      insuranceDeducted: 'true',
      monthlyCharge: '',
      prepaymentChargePct: '',
      autoDebitMandate: 'false',
      penaltyTerms: '',
    },
  };
}

const agentState = {
  slots: [createDefaultSlot(0), createDefaultSlot(1)],
  sessionId: null,
  sessionView: null,
};

const agentEls = {
  intakeCard: document.getElementById('agent-intake-card'),
  slotsContainer: document.getElementById('agent-slots-container'),
  incomeInput: document.getElementById('agent-monthly-income'),
  btnToggleThird: document.getElementById('btn-agent-toggle-third'),
  intakeError: document.getElementById('agent-intake-error'),
  startStatus: document.getElementById('agent-start-status'),
  btnStart: document.getElementById('btn-agent-start'),
  sessionPanel: document.getElementById('agent-session-panel'),
  btnCancel: document.getElementById('btn-agent-cancel'),
  pendingCard: document.getElementById('agent-pending-card'),
  pendingTitle: document.getElementById('agent-pending-title'),
  pendingList: document.getElementById('agent-pending-list'),
  reviewEditors: document.getElementById('agent-review-editors'),
  stepError: document.getElementById('agent-step-error'),
  stepBusy: document.getElementById('agent-step-busy'),
  btnApprove: document.getElementById('btn-agent-approve'),
  btnReject: document.getElementById('btn-agent-reject'),
  stepsLog: document.getElementById('agent-steps-log'),
  resultsPanel: document.getElementById('agent-results'),
  rankingContainer: document.getElementById('agent-ranking-container'),
  explanation: document.getElementById('agent-explanation'),
  questionsContainer: document.getElementById('agent-questions-container'),
  btnReset: document.getElementById('btn-agent-reset'),
};

const MINI_FIELDS = [
  { key: 'loanAmount', label: 'Loan amount (₹) *', type: 'number', placeholder: '200000' },
  { key: 'tenureMonths', label: 'Tenure (months) *', type: 'number', placeholder: '24' },
  { key: 'annualRatePct', label: 'Annual rate (%) *', type: 'number', placeholder: '14' },
  {
    key: 'rateType',
    label: 'Rate type *',
    type: 'select',
    options: [
      ['reducing', 'Reducing balance'],
      ['flat', 'Flat rate'],
    ],
  },
  { key: 'processingFeePct', label: 'Processing fee (%)', type: 'number', placeholder: '2' },
  { key: 'processingFeeAmount', label: 'Processing fee (₹)', type: 'number', placeholder: '0' },
  { key: 'gstPct', label: 'GST (%)', type: 'number', placeholder: '18' },
  { key: 'insurancePremium', label: 'Insurance (₹)', type: 'number', placeholder: '0' },
  {
    key: 'insuranceDeducted',
    label: 'Insurance deducted?',
    type: 'select',
    options: [
      ['true', 'Yes (deducted)'],
      ['false', 'No (month 1)'],
    ],
  },
  { key: 'prepaymentChargePct', label: 'Prepayment (%)', type: 'number', placeholder: '0' },
  { key: 'monthlyCharge', label: 'Monthly extra (₹)', type: 'number', placeholder: '0' },
  {
    key: 'autoDebitMandate',
    label: 'Auto-debit mandate?',
    type: 'select',
    options: [
      ['false', 'No'],
      ['true', 'Yes'],
    ],
  },
];

function renderAgentSlots() {
  if (!agentEls.slotsContainer) return;
  agentEls.slotsContainer.textContent = '';

  agentState.slots.forEach((slot, idx) => {
    const card = document.createElement('div');
    card.className = 'offer-slot-card';
    card.dataset.slotIndex = String(idx);

    const head = document.createElement('div');
    head.className = 'offer-slot-head';

    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.className = 'offer-label-input';
    labelInput.value = slot.label;
    labelInput.maxLength = 60;
    labelInput.setAttribute('aria-label', `Label for offer ${idx + 1}`);
    labelInput.addEventListener('input', () => {
      slot.label = labelInput.value;
    });

    const toggle = document.createElement('div');
    toggle.className = 'slot-mode-toggle';
    toggle.setAttribute('role', 'group');
    toggle.setAttribute('aria-label', `Input mode for ${slot.label}`);

    const btnFile = document.createElement('button');
    btnFile.type = 'button';
    btnFile.className = `slot-mode-btn${slot.mode === 'file' ? ' is-active' : ''}`;
    btnFile.textContent = 'Upload file';
    btnFile.addEventListener('click', () => {
      slot.mode = 'file';
      renderAgentSlots();
    });

    const btnManual = document.createElement('button');
    btnManual.type = 'button';
    btnManual.className = `slot-mode-btn${slot.mode === 'manual' ? ' is-active' : ''}`;
    btnManual.textContent = 'Enter numbers';
    btnManual.addEventListener('click', () => {
      slot.mode = 'manual';
      renderAgentSlots();
    });

    toggle.append(btnFile, btnManual);
    head.append(labelInput, toggle);
    card.appendChild(head);

    if (slot.mode === 'file') {
      const fileBox = document.createElement('div');
      fileBox.className = 'slot-file-box';

      const meta = document.createElement('span');
      meta.className = `slot-file-meta${slot.file ? ' has-file' : ''}`;
      meta.textContent = slot.file
        ? `${slot.file.name} (${formatFileSize(slot.file.size)})`
        : 'PDF, PNG, JPG, or WebP (max 15 MB)';

      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = '.pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp';
      fileInput.hidden = true;
      fileInput.addEventListener('change', (e) => {
        const picked = e.target.files?.[0];
        if (!picked) return;
        const err = validateFile(picked);
        if (err) {
          showError(agentEls.intakeError, err);
          return;
        }
        clearError(agentEls.intakeError);
        slot.file = picked;
        renderAgentSlots();
      });

      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'btn btn-secondary btn-sm';
      pickBtn.textContent = slot.file ? 'Change file' : 'Choose offer file';
      pickBtn.addEventListener('click', () => fileInput.click());

      fileBox.append(meta, pickBtn, fileInput);
      card.appendChild(fileBox);
    } else {
      const grid = document.createElement('div');
      grid.className = 'slot-manual-grid';

      for (const f of MINI_FIELDS) {
        const wrap = document.createElement('div');
        wrap.className = 'slot-mini-field';
        const id = `agent-slot-${idx}-${f.key}`;

        const lbl = document.createElement('label');
        lbl.setAttribute('for', id);
        lbl.textContent = f.label;

        let ctrl;
        if (f.type === 'select') {
          ctrl = document.createElement('select');
          for (const [val, txt] of f.options) {
            const opt = document.createElement('option');
            opt.value = val;
            opt.textContent = txt;
            ctrl.appendChild(opt);
          }
          ctrl.value = String(slot.values[f.key] ?? f.options[0][0]);
        } else {
          ctrl = document.createElement('input');
          ctrl.type = 'number';
          ctrl.inputMode = 'decimal';
          ctrl.step = 'any';
          ctrl.min = '0';
          ctrl.placeholder = f.placeholder || '';
          ctrl.value = String(slot.values[f.key] ?? '');
        }
        ctrl.id = id;
        ctrl.addEventListener('input', () => {
          slot.values[f.key] = ctrl.value;
        });
        ctrl.addEventListener('change', () => {
          slot.values[f.key] = ctrl.value;
        });

        wrap.append(lbl, ctrl);
        grid.appendChild(wrap);
      }

      card.appendChild(grid);
    }

    agentEls.slotsContainer.appendChild(card);
  });

  if (agentEls.btnToggleThird) {
    agentEls.btnToggleThird.textContent =
      agentState.slots.length < 3 ? '+ Add 3rd offer' : '− Remove 3rd offer';
  }
}

agentEls.btnToggleThird?.addEventListener('click', () => {
  if (agentState.slots.length < 3) {
    agentState.slots.push(createDefaultSlot(2));
  } else {
    agentState.slots.pop();
  }
  renderAgentSlots();
});

function parseMiniValues(raw) {
  const numOrNull = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
  return {
    loanAmount: numOrNull(raw.loanAmount),
    tenureMonths: numOrNull(raw.tenureMonths),
    annualRatePct: numOrNull(raw.annualRatePct),
    rateType: raw.rateType || 'reducing',
    processingFeePct: numOrNull(raw.processingFeePct),
    processingFeeAmount: numOrNull(raw.processingFeeAmount),
    documentationFee: numOrNull(raw.documentationFee),
    adminFee: numOrNull(raw.adminFee),
    otherUpfrontCharges: numOrNull(raw.otherUpfrontCharges),
    gstPct: numOrNull(raw.gstPct),
    insurancePremium: numOrNull(raw.insurancePremium),
    insuranceDeducted: raw.insuranceDeducted === 'true' || raw.insuranceDeducted === true,
    monthlyCharge: numOrNull(raw.monthlyCharge),
    prepaymentChargePct: numOrNull(raw.prepaymentChargePct),
    autoDebitMandate: raw.autoDebitMandate === 'true' || raw.autoDebitMandate === true,
    penaltyTerms: raw.penaltyTerms ? String(raw.penaltyTerms).trim() : null,
  };
}

function renderAgentSessionView(view) {
  agentState.sessionId = view.sessionId;
  agentState.sessionView = view;

  agentEls.intakeCard.hidden = true;
  agentEls.sessionPanel.hidden = false;
  clearError(agentEls.stepError);

  // Completed step log
  agentEls.stepsLog.textContent = '';
  if (!view.completedSteps || view.completedSteps.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'agent-step-entry';
    empty.textContent = 'No steps executed yet — approve Step 1 above to begin.';
    agentEls.stepsLog.appendChild(empty);
  } else {
    for (const step of view.completedSteps) {
      const li = document.createElement('li');
      li.className = `agent-step-entry${step.status === 'skipped' ? ' is-skipped' : ''}`;

      const main = document.createElement('div');
      main.className = 'agent-step-main';

      const idx = document.createElement('strong');
      idx.textContent = `#${step.stepNumber}`;

      const code = document.createElement('span');
      code.className = 'tool-code-pill';
      code.textContent = step.tool;

      const statusPill = document.createElement('span');
      statusPill.className = `check-status-pill ${
        step.status === 'approved'
          ? 'status-clear'
          : step.status === 'skipped'
            ? 'status-not_applicable'
            : 'status-warning_sign'
      }`;
      statusPill.textContent =
        step.status === 'approved' ? 'Approved' : step.status === 'skipped' ? 'Skipped' : 'Error';

      main.append(idx, code, statusPill);

      const summary = document.createElement('span');
      summary.className = 'agent-step-summary';
      summary.textContent = step.summary;

      li.append(main, summary);
      agentEls.stepsLog.appendChild(li);
    }
  }

  // Pending approval card
  if (view.status === 'awaiting_approval' && view.pendingCalls?.length > 0) {
    agentEls.pendingCard.hidden = false;
    agentEls.resultsPanel.hidden = true;

    const toolListNames = [...new Set(view.pendingCalls.map((c) => c.name))].join(', ');
    agentEls.pendingTitle.textContent = `Proposed tool step: ${toolListNames}`;

    agentEls.pendingList.textContent = '';
    for (const call of view.pendingCalls) {
      const box = document.createElement('div');
      box.className = 'pending-call-item';

      const head = document.createElement('div');
      head.className = 'pending-call-head';

      const badge = document.createElement('span');
      badge.className = 'tool-code-pill';
      badge.textContent = call.name;

      const title = document.createElement('span');
      title.className = 'pending-call-title';
      title.textContent = call.title;

      head.append(badge, title);

      const desc = document.createElement('p');
      desc.className = 'pending-call-desc';
      desc.textContent = call.description;

      box.append(head, desc);
      agentEls.pendingList.appendChild(box);
    }

    // If calculate_apr is pending, show editable values per offer so the user confirms every number!
    const calcCalls = view.pendingCalls.filter((c) => c.needsValueReview && c.reviewOfferId);
    agentEls.reviewEditors.textContent = '';
    if (calcCalls.length > 0) {
      agentEls.reviewEditors.hidden = false;
      const seenOffers = new Set();
      for (const call of calcCalls) {
        if (seenOffers.has(call.reviewOfferId)) continue;
        seenOffers.add(call.reviewOfferId);
        const offerObj = view.offers.find((o) => o.offerId === call.reviewOfferId);
        if (!offerObj) continue;

        const editor = document.createElement('div');
        editor.className = 'agent-offer-editor';
        editor.dataset.reviewOfferId = offerObj.offerId;

        const h5 = document.createElement('h5');
        h5.textContent = `Confirm numbers for ${offerObj.label} before calculating Real APR`;
        editor.appendChild(h5);

        const grid = document.createElement('div');
        grid.className = 'slot-manual-grid';

        const vals = offerObj.values || {};
        const srcs = offerObj.sources || {};

        for (const f of MINI_FIELDS) {
          const wrap = document.createElement('div');
          const isRequired = ['loanAmount', 'tenureMonths', 'annualRatePct', 'rateType'].includes(f.key);
          const curVal = vals[f.key];
          const isMissing = curVal === null || curVal === undefined || curVal === '';
          wrap.className = `slot-mini-field${isMissing && isRequired ? ' is-missing' : ''}`;

          const inputId = `agent-rev-${offerObj.offerId}-${f.key}`;
          const lbl = document.createElement('label');
          lbl.setAttribute('for', inputId);
          lbl.textContent = f.label;

          let ctrl;
          if (f.type === 'select') {
            ctrl = document.createElement('select');
            if (f.key === 'rateType') {
              const blank = document.createElement('option');
              blank.value = '';
              blank.textContent = 'Select rate type';
              ctrl.appendChild(blank);
            }
            for (const [optVal, optTxt] of f.options) {
              const opt = document.createElement('option');
              opt.value = optVal;
              opt.textContent = optTxt;
              ctrl.appendChild(opt);
            }
            ctrl.value =
              curVal === null || curVal === undefined
                ? f.key === 'rateType'
                  ? ''
                  : f.options[0][0]
                : String(curVal);
          } else {
            ctrl = document.createElement('input');
            ctrl.type = 'number';
            ctrl.inputMode = 'decimal';
            ctrl.step = 'any';
            ctrl.min = '0';
            ctrl.placeholder = f.placeholder || '';
            ctrl.value = curVal === null || curVal === undefined ? '' : String(curVal);
          }
          ctrl.id = inputId;
          ctrl.dataset.reviewField = f.key;

          wrap.append(lbl, ctrl);
          if (srcs[f.key]) {
            const q = document.createElement('p');
            q.className = 'field-meta is-source';
            q.textContent = `From your document: "${srcs[f.key]}"`;
            wrap.appendChild(q);
          } else if (isMissing && isRequired) {
            const m = document.createElement('p');
            m.className = 'field-meta is-missing-note';
            m.textContent = 'Not found — enter before approving.';
            wrap.appendChild(m);
          }
          grid.appendChild(wrap);
        }

        editor.appendChild(grid);
        agentEls.reviewEditors.appendChild(editor);
      }
    } else {
      agentEls.reviewEditors.hidden = true;
    }

    agentEls.btnApprove.textContent =
      calcCalls.length > 0 ? 'Confirm numbers & run calculate_apr' : 'Approve & run step';
  } else {
    agentEls.pendingCard.hidden = true;
  }

  // Final results panel
  if (view.status === 'completed') {
    renderAgentFinalResults(view);
  }
}

function collectApprovedReviewValues() {
  const result = {};
  const editors = agentEls.reviewEditors.querySelectorAll('[data-review-offer-id]');
  for (const editor of editors) {
    const offerId = editor.dataset.reviewOfferId;
    const raw = {};
    const fields = editor.querySelectorAll('[data-review-field]');
    for (const ctrl of fields) {
      raw[ctrl.dataset.reviewField] = ctrl.value;
    }
    result[offerId] = parseMiniValues(raw);
  }
  return result;
}

function renderAgentFinalResults(view) {
  agentEls.resultsPanel.hidden = false;
  agentEls.resultsPanel.classList.remove('is-entering');
  if (!reducedMotion.matches) {
    void agentEls.resultsPanel.offsetWidth;
    agentEls.resultsPanel.classList.add('is-entering');
  }

  // Ranked cards
  agentEls.rankingContainer.textContent = '';
  const ranked = view.comparison?.ranked || [];

  if (ranked.length > 0) {
    const banner = document.createElement('p');
    banner.className = 'gap-sentence';
    banner.textContent = `${view.comparison.lowestRealAprLabel} has the lowest Real APR (${formatPct(ranked[0].realAprPct)}%), with a ${formatPct(view.comparison.aprSpreadPctPoints)} percentage point spread (${formatInr(view.comparison.totalCostSpreadInr)} total cost difference) to ${view.comparison.highestRealAprLabel}.`;
    agentEls.rankingContainer.appendChild(banner);

    const grid = document.createElement('div');
    grid.className = 'agent-ranking-cards';

    ranked.forEach((item, idx) => {
      const card = document.createElement('article');
      card.className = `rank-card${idx === 0 ? ' is-rank-1' : idx === ranked.length - 1 ? ' is-rank-last' : ''}`;

      const top = document.createElement('div');
      top.className = 'rank-card-top';

      const pill = document.createElement('span');
      pill.className = 'rank-pill';
      pill.textContent = idx === 0 ? '#1 Lowest Real APR' : `Rank #${item.rank}`;

      const riskBadge = document.createElement('span');
      const rClass = `risk-${String(item.riskLevel || 'Low').toLowerCase()}`;
      riskBadge.className = `risk-level-badge ${rClass}`;
      riskBadge.textContent =
        item.riskScore !== null ? `Risk ${item.riskScore}/100 · ${item.riskLevel}` : 'Not scored';

      top.append(pill, riskBadge);

      const name = document.createElement('h4');
      name.className = 'redflag-title';
      name.textContent = item.label;

      const aprBig = document.createElement('p');
      aprBig.className = 'rank-apr-big';
      aprBig.textContent = `${formatPct(item.realAprPct)}% `;
      const unit = document.createElement('span');
      unit.className = 'apr-unit';
      unit.textContent = 'Real APR';
      aprBig.appendChild(unit);

      const dl = document.createElement('dl');
      dl.className = 'rank-metrics-dl';
      const rows = [
        ['Advertised APR', `${formatPct(item.advertisedAprPct)}% (${item.rateType})`],
        ['Gap vs #1', idx === 0 ? 'Baseline' : `+${formatPct(item.deltaAprVsLowestPctPoints)} pp`],
        ['Net received', formatInr(item.netDisbursed)],
        ['Monthly outflow', formatInr(item.monthlyOutflow)],
        ['Upfront deductions', `${formatInr(item.upfrontDeductions)} (${formatPct(item.upfrontDeductionsPct)}%)`],
        ['Total cost of credit', formatInr(item.totalCostOfCredit)],
      ];
      for (const [dtTxt, ddTxt] of rows) {
        const div = document.createElement('div');
        const dt = document.createElement('dt');
        dt.textContent = dtTxt;
        const dd = document.createElement('dd');
        dd.textContent = ddTxt;
        div.append(dt, dd);
        dl.appendChild(div);
      }

      card.append(top, name, aprBig, dl);
      grid.appendChild(card);
    });

    agentEls.rankingContainer.appendChild(grid);

    notifyScene3D({
      step: 3,
      effectiveGapPct: view.comparison.aprSpreadPctPoints,
      confirmed: true,
      pillText: `${formatPct(view.comparison.aprSpreadPctPoints)} pp spread`,
    });
  } else {
    const note = document.createElement('p');
    note.className = 'panel-subtitle';
    note.textContent = 'Ranking was skipped or fewer than 2 offers were calculated.';
    agentEls.rankingContainer.appendChild(note);
  }

function appendInlineBold(parent, text) {
  const parts = String(text).split(/(\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      const strong = document.createElement('strong');
      strong.textContent = part.slice(2, -2);
      parent.appendChild(strong);
    } else if (part) {
      parent.appendChild(document.createTextNode(part));
    }
  }
}

function renderFormattedExplanation(container, rawText) {
  container.textContent = '';
  const lines = String(rawText || '').split(/\r?\n/);
  let currentList = null;

  const flushList = () => {
    if (currentList) {
      container.appendChild(currentList);
      currentList = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    if (/^#{1,4}\s+/.test(line)) {
      flushList();
      const h = document.createElement('h5');
      h.style.margin = '0.7rem 0 0.25rem';
      h.style.fontSize = '0.95rem';
      h.style.color = 'var(--navy)';
      appendInlineBold(h, line.replace(/^#{1,4}\s+/, ''));
      container.appendChild(h);
    } else if (/^[-*•]\s+/.test(line)) {
      if (!currentList) {
        currentList = document.createElement('ul');
        currentList.style.margin = '0.35rem 0 0.5rem';
        currentList.style.paddingLeft = '1.2rem';
      }
      const li = document.createElement('li');
      appendInlineBold(li, line.replace(/^[-*•]\s+/, ''));
      currentList.appendChild(li);
    } else {
      flushList();
      const p = document.createElement('p');
      p.style.margin = '0.35rem 0';
      appendInlineBold(p, line);
      container.appendChild(p);
    }
  }
  flushList();
}

  // Neutral plain-English explanation
  renderFormattedExplanation(agentEls.explanation, view.finalExplanation || '');

  // Drafted lender questions per offer
  agentEls.questionsContainer.textContent = '';
  const offersWithQ = (view.offers || []).filter((o) => o.draftedQuestions?.questions?.length);
  if (offersWithQ.length === 0) {
    const none = document.createElement('p');
    none.className = 'panel-subtitle';
    none.textContent = 'No lender questions were drafted in this run.';
    agentEls.questionsContainer.appendChild(none);
  } else {
    for (const offer of offersWithQ) {
      const dq = offer.draftedQuestions;
      const card = document.createElement('article');
      card.className = 'lender-questions-card';

      const head = document.createElement('div');
      head.className = 'lender-questions-head';

      const h4 = document.createElement('h4');
      h4.textContent = `Questions for ${offer.label}`;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-secondary btn-sm';
      copyBtn.textContent = 'Copy questions';
      copyBtn.addEventListener('click', async () => {
        const text = `Questions for ${offer.label}:\n` + dq.questions.map((q, i) => `${i + 1}. ${q}`).join('\n');
        try {
          await navigator.clipboard.writeText(text);
          copyBtn.textContent = 'Copied';
          setTimeout(() => {
            copyBtn.textContent = 'Copy questions';
          }, 1600);
        } catch {
          copyBtn.textContent = 'Select text to copy';
        }
      });

      head.append(h4, copyBtn);

      const ol = document.createElement('ol');
      ol.className = 'lender-questions-list';
      for (const q of dq.questions) {
        const li = document.createElement('li');
        li.textContent = q;
        ol.appendChild(li);
      }

      const foot = document.createElement('p');
      foot.className = 'draft-only-note';
      foot.textContent = dq.notice;

      card.append(head, ol, foot);
      agentEls.questionsContainer.appendChild(card);
    }
  }
}

agentEls.btnStart?.addEventListener('click', async () => {
  clearError(agentEls.intakeError);

  // Validate all active slots before sending
  const hasFiles = agentState.slots.some((s) => s.mode === 'file');
  for (const slot of agentState.slots) {
    if (slot.mode === 'file' && !slot.file) {
      showError(
        agentEls.intakeError,
        `${slot.label || 'An offer'} is set to "Upload file" without a file selected. Choose a file or switch it to "Enter numbers".`
      );
      return;
    }
    if (slot.mode === 'manual') {
      const parsed = parseMiniValues(slot.values);
      if (!parsed.loanAmount || parsed.loanAmount <= 0 || !parsed.tenureMonths || parsed.annualRatePct === null) {
        showError(
          agentEls.intakeError,
          `Enter Loan amount, Tenure (months), and Annual rate (%) for ${slot.label || 'each manual offer'}.`
        );
        return;
      }
    }
  }

  const incomeRaw = agentEls.incomeInput?.value?.trim() || '';
  const monthlyIncome = incomeRaw === '' ? null : Number(incomeRaw);
  if (monthlyIncome !== null && (!Number.isFinite(monthlyIncome) || monthlyIncome <= 0)) {
    showError(agentEls.intakeError, 'Optional monthly income must be greater than 0, or left blank.');
    return;
  }

  agentEls.startStatus.hidden = false;
  agentEls.btnStart.disabled = true;

  const startStatusTextEl = agentEls.startStatus.querySelector('span:last-child');
  const stopStartTimer = startElapsedTimer(
    startStatusTextEl,
    'Starting Loan Agent session and preparing Step 1 for your approval…'
  );

  try {
    let res;
    if (hasFiles) {
      const formData = new FormData();
      const metadataOffers = await Promise.all(
        agentState.slots.map(async (slot, idx) => {
          if (slot.mode === 'file') {
            const prepared = await prepareFileForUpload(slot.file);
            formData.append(`offerFile${idx}`, prepared.file);
            return { slotIndex: idx, label: slot.label, mode: 'file' };
          }
          return {
            slotIndex: idx,
            label: slot.label,
            mode: 'manual',
            values: parseMiniValues(slot.values),
          };
        })
      );
      formData.append(
        'metadata',
        JSON.stringify({ monthlyIncome, offers: metadataOffers })
      );
      res = await fetch('/api/agent/sessions', { method: 'POST', body: formData });
    } else {
      const payload = {
        monthlyIncome,
        offers: agentState.slots.map((slot) => ({
          label: slot.label,
          values: parseMiniValues(slot.values),
        })),
      };
      res = await fetch('/api/agent/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    }

    const view = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(view.error || 'Could not start Loan Agent session. Check your offers and retry.');
    }

    renderAgentSessionView(view);
  } catch (err) {
    showError(agentEls.intakeError, err.message || 'Network error while starting Loan Agent.');
  } finally {
    stopStartTimer();
    agentEls.startStatus.hidden = true;
    agentEls.btnStart.disabled = false;
  }
});

async function submitAgentDecision(decision) {
  if (!agentState.sessionId) return;
  clearError(agentEls.stepError);

  const approvedValuesByOffer =
    decision === 'approve' ? collectApprovedReviewValues() : {};

  agentEls.stepBusy.hidden = false;
  agentEls.btnApprove.disabled = true;
  agentEls.btnReject.disabled = true;
  notifyScene3D({ extracting: true, pillText: 'Running step…' });

  try {
    const res = await fetch(`/api/agent/sessions/${encodeURIComponent(agentState.sessionId)}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, approvedValuesByOffer }),
    });
    const view = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(view.error || 'Step could not be completed. Review the numbers and try again.');
    }
    renderAgentSessionView(view);
  } catch (err) {
    showError(agentEls.stepError, err.message || 'Network error while advancing Loan Agent.');
  } finally {
    agentEls.stepBusy.hidden = true;
    agentEls.btnApprove.disabled = false;
    agentEls.btnReject.disabled = false;
    notifyScene3D({ extracting: false });
  }
}

agentEls.btnApprove?.addEventListener('click', () => submitAgentDecision('approve'));
agentEls.btnReject?.addEventListener('click', () => submitAgentDecision('reject'));

function resetAgentWorkspace() {
  agentState.sessionId = null;
  agentState.sessionView = null;
  agentEls.sessionPanel.hidden = true;
  agentEls.resultsPanel.hidden = true;
  agentEls.pendingCard.hidden = true;
  agentEls.intakeCard.hidden = false;
  clearError(agentEls.intakeError);
  clearError(agentEls.stepError);
  notifyScene3D({ reset: true, step: 1 });
}

agentEls.btnCancel?.addEventListener('click', async () => {
  const id = agentState.sessionId;
  resetAgentWorkspace();
  if (id) {
    fetch(`/api/agent/sessions/${encodeURIComponent(id)}/cancel`, { method: 'POST' }).catch(() => {});
  }
});

agentEls.btnReset?.addEventListener('click', resetAgentWorkspace);

// Initialize 2 default offer slots
renderAgentSlots();
