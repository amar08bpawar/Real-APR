import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculateRealApr, ValidationError } from './apr.js';
import { extractLoanOffer, ExtractionConfigError, ExtractionError } from './extract.js';
import { calculateLoanRiskScore } from './risk.js';
import { runDocumentCheck } from './documentCheck.js';
import {
  startAgentSession,
  respondToAgentStep,
  cancelAgentSession,
} from './agent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, '..', 'public');
const threeDir = path.join(__dirname, '..', 'node_modules', 'three');

const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024; // 15 MB
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

function allowedFileFilter(_req, file, cb) {
  const normalizedMime = file.mimetype === 'image/jpg' ? 'image/jpeg' : file.mimetype;
  if (!ALLOWED_MIME_TYPES.has(normalizedMime)) {
    const err = new ValidationError(
      'Unsupported file type. Upload a PDF, PNG, JPG, or WebP file under 15 MB.'
    );
    return cb(err);
  }
  return cb(null, true);
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 1,
  },
  fileFilter: allowedFileFilter,
});

const agentUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 3,
  },
  fileFilter: allowedFileFilter,
});

function handleMulterError(uploadErr, res) {
  if (uploadErr.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      error: 'File is larger than 15 MB. Compress the PDF or upload a smaller image and try again.',
    });
  }
  if (uploadErr instanceof ValidationError) {
    return res.status(400).json({ error: uploadErr.message });
  }
  return res.status(400).json({
    error: 'Upload failed. Select a PDF, PNG, JPG, or WebP file under 15 MB and try again.',
  });
}

const app = express();

// Basic security headers without external dependency overhead
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(publicDir));
app.use(
  '/vendor/three/build',
  express.static(path.join(threeDir, 'build'), { maxAge: '7d', immutable: true })
);
app.use(
  '/vendor/three/addons',
  express.static(path.join(threeDir, 'examples', 'jsm'), { maxAge: '7d', immutable: true })
);

// Health check for Cloud Run / load balancers
app.get('/healthz', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'real-apr',
    extractionConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
  });
});

// Step 1 -> Step 2: Upload loan offer and extract structured fields via Gemini on the server
app.post('/api/extract', (req, res, next) => {
  upload.single('file')(req, res, async (uploadErr) => {
    if (uploadErr) return handleMulterError(uploadErr, res);

    if (!req.file) {
      return res.status(400).json({
        error: 'No file received. Choose a PDF, PNG, JPG, or WebP loan offer (max 15 MB) and upload it.',
      });
    }

    try {
      const normalizedMime =
        req.file.mimetype === 'image/jpg' ? 'image/jpeg' : req.file.mimetype;
      const result = await extractLoanOffer({
        buffer: req.file.buffer,
        mimeType: normalizedMime,
      });
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });
});

// Step 2 -> Step 3: Deterministic APR, red-flag, and Loan Risk Score calculation from confirmed values
app.post('/api/calculate', (req, res, next) => {
  try {
    if (!req.body || req.body.confirmed !== true) {
      return res.status(400).json({
        error: 'Confirm the reviewed loan numbers before calculating Real APR.',
      });
    }
    const result = calculateRealApr(req.body.values || {});
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

// Module 1 standalone endpoint: Deterministic Loan Risk Score (0-100)
app.post('/api/risk-score', (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.aprResult) {
      const score = calculateLoanRiskScore(body.aprResult, body.monthlyIncome ?? null);
      return res.status(200).json(score);
    }
    if (body.values) {
      const calc = calculateRealApr({
        ...body.values,
        monthlyIncome: body.monthlyIncome ?? body.values.monthlyIncome ?? null,
      });
      return res.status(200).json(calc.riskScore);
    }
    throw new ValidationError('Provide either confirmed loan "values" or an "aprResult" to score risk.');
  } catch (err) {
    return next(err);
  }
});

// Module 2: Document Check (inconsistency & warning-sign self-comparison via Gemini + math cross-check)
app.post('/api/document-check', (req, res, next) => {
  upload.single('file')(req, res, async (uploadErr) => {
    if (uploadErr) return handleMulterError(uploadErr, res);

    if (!req.file) {
      return res.status(400).json({
        error: 'No file received. Choose a PDF, PNG, JPG, or WebP loan offer (max 15 MB) to run Document Check.',
      });
    }

    try {
      const normalizedMime =
        req.file.mimetype === 'image/jpg' ? 'image/jpeg' : req.file.mimetype;
      const result = await runDocumentCheck({
        buffer: req.file.buffer,
        mimeType: normalizedMime,
      });
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  });
});

// Module 3: Start a human-approved Loan Agent session (2-3 offers, multipart files and/or manual JSON)
app.post('/api/agent/sessions', (req, res, next) => {
  const isMultipart = req.is('multipart/form-data');

  const runStart = async (offers, monthlyIncome) => {
    try {
      const view = await startAgentSession({ offers, monthlyIncome });
      return res.status(200).json(view);
    } catch (err) {
      return next(err);
    }
  };

  if (!isMultipart) {
    const body = req.body || {};
    return runStart(body.offers, body.monthlyIncome ?? null);
  }

  agentUpload.fields([
    { name: 'offerFile0', maxCount: 1 },
    { name: 'offerFile1', maxCount: 1 },
    { name: 'offerFile2', maxCount: 1 },
  ])(req, res, (uploadErr) => {
    if (uploadErr) return handleMulterError(uploadErr, res);

    let metadata;
    try {
      metadata = JSON.parse(req.body?.metadata || '{}');
    } catch {
      return res.status(400).json({
        error: 'Invalid offer metadata submitted. Reload the page and start the Loan Agent again.',
      });
    }

    const rawSlots = Array.isArray(metadata.offers) ? metadata.offers : [];
    const filesMap = req.files || {};
    const preparedOffers = rawSlots.map((slot, idx) => {
      const fieldKey = `offerFile${slot.slotIndex ?? idx}`;
      const uploadedFile = filesMap[fieldKey]?.[0] || null;

      if (slot.mode === 'file' && uploadedFile) {
        const normalizedMime =
          uploadedFile.mimetype === 'image/jpg' ? 'image/jpeg' : uploadedFile.mimetype;
        return {
          label: slot.label,
          filename: uploadedFile.originalname,
          mimeType: normalizedMime,
          buffer: uploadedFile.buffer,
        };
      }
      if (slot.mode === 'manual' && slot.values) {
        return {
          label: slot.label,
          values: slot.values,
        };
      }
      return {
        label: slot.label,
      };
    });

    return runStart(preparedOffers, metadata.monthlyIncome ?? null);
  });
});

// Module 3: Approve or reject the pending Loan Agent step
app.post('/api/agent/sessions/:id/approve', async (req, res, next) => {
  try {
    const view = await respondToAgentStep(req.params.id, req.body || {});
    return res.status(200).json(view);
  } catch (err) {
    return next(err);
  }
});

// Module 3: Cancel an active Loan Agent session and clear memory buffers
app.post('/api/agent/sessions/:id/cancel', (req, res, next) => {
  try {
    const view = cancelAgentSession(req.params.id);
    return res.status(200).json(view);
  } catch (err) {
    return next(err);
  }
});

// SPA fallback for direct navigation
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/vendor/')) {
    return res.status(404).json({ error: 'API endpoint not found.' });
  }
  return res.sendFile(path.join(publicDir, 'index.html'), (err) => {
    if (err) next(err);
  });
});

// Centralized error handler — actionable messages, no stack leaks
app.use((err, _req, res, _next) => {
  if (
    err instanceof ValidationError ||
    err instanceof ExtractionConfigError ||
    err instanceof ExtractionError
  ) {
    return res.status(err.statusCode).json({ error: err.message });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: 'Request body is not valid JSON. Reload the page and submit your confirmed numbers again.',
    });
  }
  console.error('Unhandled server error:', err?.message || err);
  return res.status(500).json({
    error: 'Unexpected server error while processing your request. Retry in a moment.',
  });
});

const port = Number(process.env.PORT) || 8080;
const host = '0.0.0.0';

app.listen(port, host, () => {
  console.log(`Real APR server running at http://localhost:${port} (bound to ${host}:${port})`);
});
