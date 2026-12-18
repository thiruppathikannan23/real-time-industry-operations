# Industrix — Real-Time Industry Operations Management System

Hackathon Project: **IT HAPPENS @ RAALE #18**

Industrix is a full-stack operations command platform that unifies industrial inventory control, automated low-stock alerting, CRM accounts, shift attendance, inbound supply-chain deliveries, and full activity auditing in one real-time dashboard.

## Features
- **Live Operations Dashboard**: Auto-polling KPI cards (products, stock units, ₹ valuation, low-stock count, active alerts, CRM customers, present staff today, pending shipments) + Recharts visualizations (`Stock by Category`, `Stock In vs Out (7 Days)`, `Attendance Today`).
- **Inventory & Atomic Stock Ledger**: Product catalog CRUD, search/category filters, atomic `Stock In` / `Stock Out` transactions with balance tracking, insufficient-stock protection, and automatic low-stock threshold checks.
- **Automated Alerts & Resolution**: Low-stock `WARNING` / `CRITICAL` alerts auto-created when stock reaches or drops below threshold, and auto-resolved when restocked or delivered.
- **Supply Chain → Inventory Integration**: Manage suppliers and inbound shipments; marking a shipment `Delivered` automatically applies a `Stock In` transaction and resolves low-stock alerts.
- **CRM & Workforce Attendance**: Customer pipeline management (`Lead`, `Active`, `Inactive`) and daily shift attendance marking (`Present`, `Late`, `Absent`).
- **Activity History**: Real-time cross-module audit trail filterable by module.

## Tech Stack
- **Frontend**: React 19, Vite, plain CSS, Recharts, 5s polling via Vite `/api` proxy
- **Backend**: Node.js (CommonJS), Express 5, `better-sqlite3`, `cors`, `nodemon`
- **Database**: SQLite (`backend/operations.db`) with foreign keys & transactional stock updates

## How to Run

> Note: The backend runs on port `4001` by default (configurable via `PORT`) because port `4000` on this machine was already occupied by another service (`smartbite-backend`), and `frontend/vite.config.js` proxies `/api` to `http://localhost:4001`.

**Terminal 1 — Backend**
```bash
cd backend
npm install
npm run dev
```

**Terminal 2 — Frontend**
```bash
cd frontend
npm install
npm run dev
```

Open **http://localhost:5174** in your browser.

## API Endpoints

- `GET /api/health` — Backend health check
- `GET /api/dashboard` — KPI summary, recent transactions, active alerts, category breakdown, 7-day transaction chart data, today's attendance breakdown
- `GET /api/products` | `GET /api/products/:id` | `POST /api/products` | `PUT /api/products/:id` | `DELETE /api/products/:id`
- `POST /api/products/:id/stock-in` | `POST /api/products/:id/stock-out`
- `GET /api/transactions?product_id=`
- `GET /api/alerts?status=` | `PATCH /api/alerts/:id/resolve`
- `GET /api/activity?module=`
- `GET /api/customers` | `POST /api/customers` | `PUT /api/customers/:id` | `DELETE /api/customers/:id`
- `GET /api/employees` | `POST /api/employees` | `DELETE /api/employees/:id`
- `GET /api/attendance?date=YYYY-MM-DD` | `POST /api/attendance`
- `GET /api/suppliers` | `POST /api/suppliers`
- `GET /api/shipments` | `POST /api/shipments` | `PATCH /api/shipments/:id/status`

## Critical Workflow & Demo Script
1. Open **Inventory** and add a product (e.g., `TEST-001`, `Test Valve`, Qty `100`, Threshold `20`).
2. Click **Stock Out** on `Test Valve` and dispatch `85` units (`Order dispatch`).
3. Observe quantity drops to `15`, row highlights with a red `LOW STOCK` badge, a red low-stock toast fires, and the top-bar Alerts bell increments.
4. Open **Alerts** to view the active `WARNING` alert, **Dashboard** to see updated KPIs & 7-day bar chart, and **Activity History** to inspect the `PRODUCT_ADDED`, `STOCK_OUT`, and `LOW_STOCK_ALERT` audit entries.
5. Restock `50` units via **Stock In** (or mark an inbound shipment **Delivered** on **Supply Chain**) to bring stock above threshold (`65 > 20`) and watch the alert automatically resolve.
