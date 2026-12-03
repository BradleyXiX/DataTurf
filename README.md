![Next.js](https://img.shields.io/badge/Next.js-000000?style=flat&logo=nextdotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)
![Express](https://img.shields.io/badge/Express-000000?style=flat&logo=express&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=flat&logo=postgresql&logoColor=white)
![Python](https://img.shields.io/badge/Python-3776AB?style=flat&logo=python&logoColor=white)
![pytest](https://img.shields.io/badge/pytest-0A9EDC?style=flat&logo=pytest&logoColor=white)

# DataTurf

**[Live Demo →](https://data-turf.vercel.app/?demo=true)** — Explore bundled EPL demo fixtures with zero login required.

![DataTurf EPL dashboard showing club comparisons and snapshot provenance](docs/assets/dashboard-desktop.png)

DataTurf is a full-stack football analytics dashboard for comparing Premier League clubs, filtering performance by venue, and tracing metrics back to individual matches. A Next.js and TypeScript frontend presents validated snapshots, supported by an Express API, PostgreSQL storage, and a Python ingestion pipeline.

The demo uses bundled fixtures, so reviewers can explore without credentials or a live data provider. Demo data is explicitly labelled and requires opt-in through `?demo=true`.

## Tech Stack

* **Frontend:** Next.js, TypeScript, React, Tailwind CSS, Recharts (Hosted on **Vercel**)
* **Backend:** Node.js, Express, PostgreSQL (Hosted on **Render Free Tier**)
* **Data Ingestion:** Python (BeautifulSoup/Pandas), Scheduled Worker (Hosted on **Render Free Tier**)
* **Database:** Managed PostgreSQL (Hosted on **Supabase**)

## Data Reliability & Testing

The snapshot importer is covered by deterministic fixture tests in [`data-ingestion/tests/test_snapshot_importer.py`](data-ingestion/tests/test_snapshot_importer.py), runnable with **pytest** without database access or provider credentials.

| Fixture scenario | Verified behavior |
| --- | --- |
| `duplicate_match_id` | Rejects duplicate provider match IDs. |
| `malformed_score` | Rejects completed matches with missing scores. |
| `invalid_missing_team` | Rejects matches referencing an unknown team. |
| `corrected_result` | Replaces an earlier result with the corrected score. |

The suite also checks deterministic normalization, null scores for scheduled or postponed matches, rate-limit retries, timeout exhaustion, and preservation of the last known good snapshot when a refresh fails.

Run from the repository root with Python installed:

```sh
python -m pip install pytest
python -m pytest data-ingestion/tests/test_snapshot_importer.py -q
```

## Cloud Deployment (100% Free Tier)

### 1. Database (Supabase)
1. Create a free project on [Supabase](https://supabase.com).
2. Run the SQL schema from `backend/db/init.sql` in Supabase's SQL Editor.
3. Copy the PostgreSQL connection URI from **Project Settings > Database > Connection string > URI**.

### 2. Backend & Data Ingestion (Render)
1. Sign in to [Render](https://render.com) and connect your GitHub repository.
2. Select **Blueprints** and point it to `render.yaml`.
3. Set the `DATABASE_URL` environment variable for both `dataturf-backend` and `dataturf-data-ingestion` to your Supabase connection URI.
4. Render deploys both services on the free tier.

### 3. Frontend (Vercel)
1. Import the repository in [Vercel](https://vercel.com).
2. Set the **Root Directory** to `frontend`.
3. Set the following environment variable:
   * `BACKEND_URL`: Your Render backend service URL (e.g., `https://dataturf-backend.onrender.com`).
   * *(Optional)* `NEXT_PUBLIC_API_URL`: Set if direct client-side requests are preferred over Next.js rewrites.
4. Click **Deploy**.

## Local Development

1. Clone the repository.
2. Run `docker compose up -d` to spin up local PostgreSQL, backend, and data-ingestion containers, or run each locally with local `.env` files.
3. Run `npm install` and `npm run dev` in the `frontend` directory.

For a locally run backend, copy `backend/.env.example` to `backend/.env` and replace the password placeholder. `DB_PORT=5434` matches the database port exposed by Docker Compose. Set `DATABASE_URL` for a connection URI; when non-empty, it takes precedence over the individual `DB_*` values. Local `.env` files are ignored by Git.
