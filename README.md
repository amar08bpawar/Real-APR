# Real APR

**The true cost of a loan, before you sign.**

Real APR helps Indian borrowers inspect the true annual percentage rate (APR) and hidden fees of a loan offer or sanction letter in English or Hindi. Real APR reports costs and risks. It does not advise whether to borrow.

## How it works

1. **Upload your loan offer** — Upload a PDF, PNG, JPG, or WebP (max 15 MB), or choose **Enter numbers by hand**. The server calls the Gemini API (`gemini-3.5-flash-lite`, `temperature: 0`) with a strict JSON response schema to extract values and the exact supporting phrase from the document. Missing values return `null` and are never guessed.
2. **Review and confirm** — Every extracted value is editable, with the exact phrase from your document shown beneath it (`From your document: ...`). Missing fields are highlighted in amber. You must confirm the reviewed values before any calculation runs.
3. **Real APR results** — A deterministic Express endpoint calculates advertised vs real APR (monthly IRR solved by bisection × 12) and effective annual rate (`(1 + m)^12 - 1`) in plain JavaScript, displays a full cost breakdown table, and flags key risks.

## Local setup

### Prerequisites
- Node.js 20+ (Node 24 recommended)
- A Gemini API key (optional if you only use manual entry)

### Steps

```bash
cd real-apr
npm install
cp .env.example .env
# Edit .env and set GEMINI_API_KEY
npm start
```

Open `http://localhost:8080`.

### Run unit tests

```bash
npm test
```

## API endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/healthz` | Health check returning `{ status: "ok", extractionConfigured: boolean }` |
| `POST` | `/api/extract` | `multipart/form-data` with field `file` (PDF/PNG/JPG/WebP, max 15 MB) → structured JSON `{ model, fields, meta }` |
| `POST` | `/api/calculate` | JSON `{ confirmed: true, values: { ... } }` → deterministic APR comparison, breakdown, and red flags |

## Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | Yes (for upload extraction) | — | Server-only Gemini API key. Never sent to the browser. |
| `GEMINI_MODEL` | No | `gemini-3.5-flash-lite` | Gemini model ID used by `POST /api/extract`. |
| `PORT` | No | `8080` | HTTP port bound on `0.0.0.0`. |

## Deploy to Google Cloud Run (with Secret Manager)

1. **Configure project and region**

   ```bash
   gcloud auth login
   gcloud config set project YOUR_PROJECT_ID
   gcloud config set run/region asia-south1
   ```

2. **Enable required APIs**

   ```bash
   gcloud services enable \
     run.googleapis.com \
     cloudbuild.googleapis.com \
     secretmanager.googleapis.com \
     artifactregistry.googleapis.com
   ```

3. **Store `GEMINI_API_KEY` in Secret Manager**

   ```bash
   printf '%s' 'YOUR_GEMINI_API_KEY' | \
     gcloud secrets create gemini-api-key --data-file=-
   ```

   To rotate the key later:

   ```bash
   printf '%s' 'YOUR_NEW_GEMINI_API_KEY' | \
     gcloud secrets versions add gemini-api-key --data-file=-
   ```

4. **Grant the Cloud Run runtime service account access to the secret**

   ```bash
   PROJECT_NUMBER=$(gcloud projects describe YOUR_PROJECT_ID --format='value(projectNumber)')
   gcloud secrets add-iam-policy-binding gemini-api-key \
     --member="serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" \
     --role="roles/secretmanager.secretAccessor"
   ```

   *(For production, consider creating a dedicated runtime service account instead of using the default Compute Engine service account and passing `--service-account=...` on deploy.)*

5. **Build and deploy from source**

   ```bash
   cd real-apr
   gcloud run deploy real-apr \
     --source . \
     --region asia-south1 \
     --no-invoker-iam-check \
     --set-secrets="GEMINI_API_KEY=gemini-api-key:latest" \
     --set-env-vars="GEMINI_MODEL=gemini-3.5-flash-lite" \
     --memory=512Mi \
     --max-instances=10
   ```

   *(If you prefer a private service that requires authentication, omit `--no-invoker-iam-check`.)*

6. **Verify the deployment**

   ```bash
   SERVICE_URL=$(gcloud run services describe real-apr --region asia-south1 --format='value(status.url)')
   curl "${SERVICE_URL}/healthz"
   ```

## Who it's for

- Financial literacy programs
- NGOs and social impact organizations
- Loan comparison platforms
- Lender compliance teams

*Bringing transparency to borrowing across India.*
