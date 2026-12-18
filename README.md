# Industrix — Real-Time Industry Operations Management System

Hackathon Project: **IT HAPPENS @ RAALE #18**

Industrix is a full-stack operations command platform uniting warehouse inventory & **Smart Stock Guardian** predictive intelligence, automated low-stock alerts, external face biometric attendance terminal integration, monthly workforce analytics, CRM accounts, and inbound supply-chain deliveries in a single Vercel-ready repository.

## Tech Stack
- **Frontend**: React 19, Vite 8, Recharts 3, plain CSS (`/frontend`)
- **Backend / Serverless API**: Node.js (CommonJS), Express 5 (`/backend` + Vercel entry `/api/index.js`)
- **Database**: PostgreSQL via `pg` (`DATABASE_URL` in production; `pg-mem` fallback only in local dev when `DATABASE_URL` is unset)

## Single-Project Vercel Deployment
1. Provision a persistent PostgreSQL database (**Neon**, **Supabase**, or **Vercel Postgres**) and copy its `DATABASE_URL`.
2. In **Vercel → Project Settings → Environment Variables**, add:
   - `DATABASE_URL` = your PostgreSQL connection string
   - `AUTH_SECRET` = a strong random secret string
   - *(Do not set `VITE_API_URL` so the frontend automatically uses `/api` on the same Vercel domain.)*
3. Keep Root Directory set to the repository root (`.`). `vercel.json` builds `frontend/dist` and routes `/api/*` to `/api/index.js`.
4. Optional manual CLI schema migration against your production DB:
   ```bash
   DATABASE_URL="postgres://..." npm run migrate
   ```
   *(The serverless handler also runs idempotent `CREATE TABLE IF NOT EXISTS` and seed checks automatically on cold start.)*

## Local Development
```bash
npm install
npm --prefix backend install
npm --prefix frontend install
npm run dev
```
- Frontend: **http://localhost:5174** (proxies `/api` to `http://localhost:4001`)
- Backend: **http://localhost:4001**

## Demo Login Credentials (Hackathon Prototype)
- **Admin / Manager**: `admin@industrix.io` (`ADM-001`) / `Admin@123`
- **Employee**: `priya@industrix.io` (`EMP-002`) / `Employee@123`
