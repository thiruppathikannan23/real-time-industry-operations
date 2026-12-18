const crypto = require('node:crypto');
const express = require('express');
const cors = require('cors');
const db = require('./db');

const app = express();
const AUTH_SECRET =
  process.env.AUTH_SECRET || 'industrix-hackathon-signing-key-2026';

const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:5174',
  'http://localhost:5173',
  'http://127.0.0.1:5174',
  'http://127.0.0.1:5173',
  'https://real-time-industry-operations-44y4.vercel.app',
];

const envOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const allowedOrigins = new Set([...DEFAULT_ALLOWED_ORIGINS, ...envOrigins]);

app.use(
  cors({
    origin(origin, callback) {
      if (
        !origin ||
        allowedOrigins.has(origin) ||
        /^https:\/\/real-time-industry-operations(-[a-z0-9-]+)?\.vercel\.app$/.test(origin)
      ) {
        return callback(null, true);
      }
      return callback(new Error(`Origin ${origin} not allowed by CORS`));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);
app.use(express.json({ limit: '1mb' }));

// Ensure PostgreSQL schema & initial seed are initialized before handling requests
app.use(async (req, res, next) => {
  try {
    await db.ensureInitialized();
    return next();
  } catch (err) {
    return next(err);
  }
});

// Formatting & helper functions
function formatTs(val) {
  if (!val) return null;
  if (val instanceof Date) {
    return val.toISOString().slice(0, 19).replace('T', ' ');
  }
  return String(val);
}

function fmtRow(row) {
  if (!row) return null;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? formatTs(v) : v;
  }
  return out;
}

function fmtRows(rows) {
  return (rows || []).map(fmtRow);
}

function formatProduct(product) {
  if (!product) return null;
  const clean = fmtRow(product);
  return {
    ...clean,
    unit_price: Number(clean.unit_price || 0),
    quantity: Number(clean.quantity || 0),
    reorder_threshold: Number(clean.reorder_threshold || 0),
    low_stock: Number(clean.quantity) <= Number(clean.reorder_threshold),
  };
}

function sanitizeEmployee(row) {
  if (!row) return null;
  const clean = fmtRow(row);
  return {
    id: clean.id,
    employee_code: clean.employee_code,
    name: clean.name,
    department: clean.department,
    role: clean.role,
    created_at: clean.created_at,
    today_status: clean.today_status || null,
    today_check_in: clean.today_check_in || null,
    today_check_out: clean.today_check_out || null,
    today_working_minutes: Number(clean.today_working_minutes || 0),
  };
}

function parseId(rawId) {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return null;
  return id;
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

async function logActivity(moduleName, action, details, client = null) {
  await db.query(
    'INSERT INTO activity_log (module, action, details) VALUES ($1, $2, $3)',
    [moduleName, action, details],
    client
  );
}

async function getSetting(key, fallback, client = null) {
  const row = await db.get(
    'SELECT value FROM app_settings WHERE key = $1',
    [key],
    client
  );
  return row ? row.value : fallback;
}

async function getWeeklyHolidays(client = null) {
  try {
    const raw = await getSetting('weekly_holidays', '[0]', client);
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(Number) : [0];
  } catch {
    return [0];
  }
}

function toMinutes(hhmm) {
  if (typeof hhmm !== 'string' || !/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function computeWorkingMinutes(checkIn, checkOut) {
  const start = toMinutes(checkIn);
  const end = toMinutes(checkOut);
  if (start === null || end === null) return 0;
  return Math.max(0, end - start);
}

function nowTimeHHMM() {
  return new Date().toTimeString().slice(0, 5);
}

// Auth token helpers (HMAC-SHA256)
function signToken(user, rememberMe = false) {
  const ttlMs = rememberMe ? 7 * 24 * 3600 * 1000 : 24 * 3600 * 1000;
  const payload = {
    uid: user.id,
    role: user.role,
    exp: Date.now() + ttlMs,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

async function verifyToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expectedSig = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(body)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.uid || !payload.exp || Date.now() > payload.exp) return null;
    const user = await db.get(
      'SELECT id, employee_id, email, employee_code, name, role, created_at FROM users WHERE id = $1',
      [payload.uid]
    );
    return fmtRow(user);
  } catch {
    return null;
  }
}

async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const user = await verifyToken(token);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.user = user;
    return next();
  } catch (err) {
    return next(err);
  }
}

function requireAdmin(req, res, next) {
  return requireAuth(req, res, () => {
    if (req.user.role !== 'admin') {
      return res
        .status(403)
        .json({ error: 'Administrator permission required' });
    }
    return next();
  });
}

// Inventory helpers
async function checkLowStock(productId, client = null) {
  const product = await db.get(
    'SELECT * FROM products WHERE id = $1',
    [productId],
    client
  );
  if (!product) return;

  const activeAlert = await db.get(
    "SELECT * FROM alerts WHERE product_id = $1 AND type = 'LOW_STOCK' AND status = 'ACTIVE'",
    [productId],
    client
  );

  if (Number(product.quantity) <= Number(product.reorder_threshold)) {
    if (!activeAlert) {
      const severity = Number(product.quantity) === 0 ? 'CRITICAL' : 'WARNING';
      const message = `Low stock: ${product.name} has ${product.quantity} units (threshold ${product.reorder_threshold})`;
      await db.query(
        "INSERT INTO alerts (product_id, type, severity, message, status) VALUES ($1, 'LOW_STOCK', $2, $3, 'ACTIVE')",
        [productId, severity, message],
        client
      );
      await logActivity('Alerts', 'LOW_STOCK_ALERT', message, client);
    }
  } else if (activeAlert) {
    await db.query(
      "UPDATE alerts SET status = 'RESOLVED', resolved_at = CURRENT_TIMESTAMP WHERE product_id = $1 AND type = 'LOW_STOCK' AND status = 'ACTIVE'",
      [productId],
      client
    );
    await logActivity(
      'Alerts',
      'ALERT_RESOLVED',
      `Resolved low stock alert for ${product.name} (quantity ${product.quantity} > threshold ${product.reorder_threshold})`,
      client
    );
  }
}

async function applyStockWithClient(client, productId, type, qty, note) {
  if (!['IN', 'OUT'].includes(type)) {
    throw httpError(400, 'Invalid stock transaction type');
  }

  const quantity = Number(qty);
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw httpError(400, 'quantity must be a positive integer');
  }

  const current = await db.get(
    'SELECT * FROM products WHERE id = $1',
    [productId],
    client
  );
  if (!current) {
    throw httpError(404, 'Product not found');
  }

  if (type === 'OUT' && quantity > Number(current.quantity)) {
    throw httpError(400, 'Insufficient stock');
  }

  const newBalance =
    type === 'IN'
      ? Number(current.quantity) + quantity
      : Number(current.quantity) - quantity;
  const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null;

  await db.query(
    'UPDATE products SET quantity = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
    [newBalance, productId],
    client
  );

  const transaction = await db.get(
    `INSERT INTO stock_transactions (product_id, type, quantity, balance_after, note)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [productId, type, quantity, newBalance, cleanNote],
    client
  );

  await logActivity(
    'Inventory',
    type === 'IN' ? 'STOCK_IN' : 'STOCK_OUT',
    `Stock ${type} ${type === 'IN' ? '+' : '-'}${quantity} for ${current.name} (balance ${newBalance})${
      cleanNote ? `: ${cleanNote}` : ''
    }`,
    client
  );

  await checkLowStock(productId, client);

  const product = await db.get(
    'SELECT * FROM products WHERE id = $1',
    [productId],
    client
  );
  const alerts = await db.all(
    "SELECT * FROM alerts WHERE product_id = $1 AND status = 'ACTIVE' ORDER BY created_at DESC, id DESC",
    [productId],
    client
  );

  return {
    product: formatProduct(product),
    transaction: fmtRow(transaction),
    alerts: fmtRows(alerts),
  };
}

async function applyStock(productId, type, qty, note, existingClient = null) {
  if (existingClient) {
    return applyStockWithClient(existingClient, productId, type, qty, note);
  }
  return db.transaction((client) =>
    applyStockWithClient(client, productId, type, qty, note)
  );
}

// Smart Stock Guardian predictive engine
function addDaysISO(dateStr, days) {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function daysBetweenISO(startVal, endVal) {
  const startStr = formatTs(startVal);
  const endStr = formatTs(endVal);
  if (!startStr || !endStr) return 0;
  const a = new Date(
    startStr.length === 10
      ? `${startStr}T00:00:00Z`
      : startStr.replace(' ', 'T') + (startStr.includes('Z') ? '' : 'Z')
  );
  const b = new Date(
    endStr.length === 10
      ? `${endStr}T00:00:00Z`
      : endStr.replace(' ', 'T') + (endStr.includes('Z') ? '' : 'Z')
  );
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return 0;
  return Math.max(0, Math.floor((b.getTime() - a.getTime()) / 86400000));
}

async function computeInventoryIntelligence(overrideDeadDays = null) {
  const deadStockDays =
    overrideDeadDays !== null
      ? Number(overrideDeadDays)
      : Number(await getSetting('dead_stock_days', '30')) || 30;
  const abnormalMultiplier =
    Number(await getSetting('abnormal_usage_multiplier', '2.0')) || 2.0;
  const defaultLeadTime =
    Number(await getSetting('default_lead_time_days', '5')) || 5;

  const today = new Date().toISOString().slice(0, 10);
  const nowIso = new Date().toISOString();
  const window30Start = addDaysISO(today, -29);
  const recent3Start = addDaysISO(today, -2);

  const products = fmtRows(
    await db.all('SELECT * FROM products ORDER BY id ASC')
  );
  const allOutTx = fmtRows(
    await db.all(
      `SELECT id, product_id, quantity, note, created_at
       FROM stock_transactions
       WHERE type = 'OUT'
       ORDER BY created_at DESC, id DESC`
    )
  );

  const items = products.map((p) => {
    const qty = Number(p.quantity || 0);
    const threshold = Number(p.reorder_threshold || 0);
    const productOuts = allOutTx.filter((t) => t.product_id === p.id);
    const outs30 = productOuts.filter(
      (t) => t.created_at.slice(0, 10) >= window30Start
    );
    const outsRecent3 = productOuts.filter(
      (t) => t.created_at.slice(0, 10) >= recent3Start
    );
    const outsBaselineOlder = outs30.filter(
      (t) => t.created_at.slice(0, 10) < recent3Start
    );

    const totalOut30 = outs30.reduce((s, t) => s + Number(t.quantity || 0), 0);
    const recent3Total = outsRecent3.reduce(
      (s, t) => s + Number(t.quantity || 0),
      0
    );

    let windowDays = 1;
    if (outs30.length > 0) {
      const earliest30 = outs30[outs30.length - 1].created_at.slice(0, 10);
      windowDays = Math.max(1, daysBetweenISO(earliest30, today) + 1);
    }

    let usageSource = 'INSUFFICIENT_DATA';
    let avgDailyUsage = 0;
    let calculationNote =
      'No historical OUT transactions or configured estimate available.';

    if (outs30.length > 0) {
      usageSource = 'ACTUAL_TRANSACTIONS';
      avgDailyUsage = Number((totalOut30 / windowDays).toFixed(2));
      calculationNote = `Actual: ${totalOut30} units dispatched across ${outs30.length} OUT tx over ${windowDays} day(s) = ${avgDailyUsage}/day.`;
    } else if (Number(p.estimated_daily_usage) > 0) {
      usageSource = 'CONFIGURED_ESTIMATE';
      avgDailyUsage = Number(Number(p.estimated_daily_usage).toFixed(2));
      calculationNote = `Configured estimate: ${avgDailyUsage} units/day (0 actual OUT transactions in last 30 days).`;
    }

    const leadTimeDays =
      Number(p.lead_time_days) > 0 ? Number(p.lead_time_days) : defaultLeadTime;
    const safetyStock =
      p.safety_stock !== null && p.safety_stock !== undefined
        ? Number(p.safety_stock)
        : avgDailyUsage > 0
          ? Math.ceil(avgDailyUsage * 2)
          : Math.max(1, Math.ceil(threshold * 0.5));

    const daysUntilStockOut =
      avgDailyUsage > 0 ? Number((qty / avgDailyUsage).toFixed(1)) : null;
    const estimatedStockOutDate =
      daysUntilStockOut !== null
        ? addDaysISO(today, Math.floor(qty / avgDailyUsage))
        : null;

    const reorderPoint = Math.max(
      threshold,
      Math.ceil(avgDailyUsage * leadTimeDays + safetyStock)
    );

    const suggestedReorderQty =
      avgDailyUsage > 0
        ? Math.max(
            0,
            Math.ceil(avgDailyUsage * (leadTimeDays + 14) + safetyStock - qty)
          )
        : Math.max(0, threshold * 2 - qty);

    let whenToReorder = 'Monitor (insufficient usage data)';
    let reorderDate = null;
    if (qty <= reorderPoint) {
      whenToReorder = 'Reorder immediately';
      reorderDate = today;
    } else if (avgDailyUsage > 0) {
      const daysToReorder = Math.max(
        0,
        Math.floor((qty - reorderPoint) / avgDailyUsage)
      );
      reorderDate = addDaysISO(today, daysToReorder);
      whenToReorder = `In ${daysToReorder} day(s) (${reorderDate})`;
    }

    let urgency = 'LOW';
    if (
      qty === 0 ||
      (daysUntilStockOut !== null && daysUntilStockOut <= leadTimeDays)
    ) {
      urgency = 'CRITICAL';
    } else if (
      qty <= threshold ||
      (daysUntilStockOut !== null && daysUntilStockOut <= leadTimeDays * 2)
    ) {
      urgency = 'HIGH';
    } else if (qty <= reorderPoint) {
      urgency = 'MEDIUM';
    }

    const lastOut = productOuts[0] || null;
    const daysSinceLastOut = lastOut
      ? daysBetweenISO(lastOut.created_at, nowIso)
      : daysBetweenISO(p.created_at, nowIso);
    const isDeadStock = qty > 0 && (!lastOut || daysSinceLastOut >= deadStockDays);

    const recentDailyRate = Number((recent3Total / 3).toFixed(2));
    let baselineAvg = avgDailyUsage;
    if (outsBaselineOlder.length > 0) {
      const olderTotal = outsBaselineOlder.reduce(
        (s, t) => s + Number(t.quantity || 0),
        0
      );
      const olderSpan = Math.max(1, windowDays - 3);
      baselineAvg = olderTotal / olderSpan;
    }

    let isAbnormalUsage = false;
    let abnormalReason = null;
    if (
      outs30.length >= 2 &&
      baselineAvg > 0 &&
      recentDailyRate >= baselineAvg * abnormalMultiplier
    ) {
      isAbnormalUsage = true;
      abnormalReason = `Recent 3-day consumption (${recentDailyRate}/day) is ${(
        recentDailyRate / baselineAvg
      ).toFixed(1)}× above historical baseline (${baselineAvg.toFixed(2)}/day).`;
    } else if (outsRecent3.length > 0) {
      const latestSpike = outsRecent3[0];
      const priorBalance = qty + Number(latestSpike.quantity);
      if (priorBalance > 0 && Number(latestSpike.quantity) / priorBalance >= 0.5) {
        isAbnormalUsage = true;
        abnormalReason = `High single-transaction burst: ${latestSpike.quantity} units dispatched (${Math.round(
          (Number(latestSpike.quantity) / priorBalance) * 100
        )}% of available stock).`;
      }
    }

    return {
      product_id: p.id,
      sku: p.sku,
      name: p.name,
      category: p.category || 'General',
      unit_price: Number(p.unit_price || 0),
      currentStock: qty,
      reorderThreshold: threshold,
      leadTimeDays,
      safetyStock,
      estimatedDailyUsageConfig: p.estimated_daily_usage,
      usageSource,
      lowSampleConfidence: outs30.length === 1,
      outTransactions30d: outs30.length,
      totalOut30d: totalOut30,
      avgDailyUsage,
      recentDailyRate,
      daysUntilStockOut,
      estimatedStockOutDate,
      reorderPoint,
      suggestedReorderQty,
      whenToReorder,
      reorderDate,
      urgency,
      lastOutAt: lastOut ? lastOut.created_at : null,
      daysSinceLastOut,
      neverMoved: !lastOut,
      isDeadStock,
      isAbnormalUsage,
      abnormalReason,
      calculationNote,
      atRisk: urgency === 'CRITICAL' || urgency === 'HIGH',
    };
  });

  const urgencyRank = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  const actionList = [...items]
    .filter((i) => i.urgency !== 'LOW' || i.isDeadStock || i.isAbnormalUsage)
    .sort((a, b) => {
      const diff = urgencyRank[a.urgency] - urgencyRank[b.urgency];
      if (diff !== 0) return diff;
      if (a.isAbnormalUsage !== b.isAbnormalUsage) return a.isAbnormalUsage ? -1 : 1;
      return (a.daysUntilStockOut ?? 9999) - (b.daysUntilStockOut ?? 9999);
    });

  return {
    generatedAt: nowIso,
    config: {
      deadStockDays,
      abnormalMultiplier,
      defaultLeadTimeDays: defaultLeadTime,
    },
    summary: {
      atRiskCount: items.filter((i) => i.atRisk).length,
      predictedStockOutsSoon: items.filter(
        (i) => i.daysUntilStockOut !== null && i.daysUntilStockOut <= 14
      ).length,
      reorderCount: items.filter((i) => i.currentStock <= i.reorderPoint).length,
      deadStockCount: items.filter((i) => i.isDeadStock).length,
      abnormalUsageCount: items.filter((i) => i.isAbnormalUsage).length,
    },
    products: items,
    actionList,
  };
}

// External biometric ingestion engine
function parseBiometricTimestamp(rawTs) {
  if (typeof rawTs !== 'string' || !rawTs.trim()) return null;
  const s = rawTs.trim();
  const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  if (isoMatch) {
    return {
      date: isoMatch[1],
      time: isoMatch[2],
      normalized: `${isoMatch[1]} ${isoMatch[2]}`,
    };
  }
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) return null;
  const date = dt.toISOString().slice(0, 10);
  const time = dt.toTimeString().slice(0, 5);
  return { date, time, normalized: `${date} ${time}` };
}

function normalizeDeviceEventType(rawType) {
  if (!rawType) return 'SCAN';
  const up = String(rawType).trim().toUpperCase();
  if (['CHECK_IN', 'IN', 'CLOCK_IN', 'ENTRY'].includes(up)) return 'CHECK_IN';
  if (['CHECK_OUT', 'OUT', 'CLOCK_OUT', 'EXIT'].includes(up)) return 'CHECK_OUT';
  return 'SCAN';
}

async function logFailedBiometricEvent(fields) {
  try {
    await db.query(
      `INSERT INTO biometric_events (
         external_event_id, device_id, employee_code, event_timestamp, event_type,
         resolved_action, source, is_demo, status, error_message, raw_payload
       ) VALUES ($1, $2, $3, $4, $5, 'FAILED', $6, $7, 'FAILED', $8, $9)`,
      [
        fields.externalEventId || null,
        fields.deviceId || 'UNKNOWN',
        fields.employeeCode || 'UNKNOWN',
        fields.eventTimestamp || '',
        fields.eventType || 'SCAN',
        fields.source || 'machine_api',
        fields.isDemo || 0,
        fields.message,
        fields.rawPayload,
      ]
    );
  } catch {
    // ignore duplicate failed event ID log errors
  }
}

async function ingestBiometricEvent(payload, options = {}) {
  const source = options.source || 'machine_api';
  const isDemo = options.isDemo ? 1 : 0;

  const deviceId =
    typeof payload.device_id === 'string' ? payload.device_id.trim() : '';
  const empCodeRaw =
    typeof payload.employee_code === 'string'
      ? payload.employee_code.trim()
      : typeof payload.employee_id === 'string'
        ? payload.employee_id.trim()
        : '';
  const empIdNum =
    Number.isInteger(Number(payload.employee_id)) &&
    Number(payload.employee_id) > 0
      ? Number(payload.employee_id)
      : null;
  const externalEventId =
    typeof payload.event_id === 'string' && payload.event_id.trim()
      ? payload.event_id.trim()
      : typeof payload.external_event_id === 'string' &&
          payload.external_event_id.trim()
        ? payload.external_event_id.trim()
        : null;
  const eventType = normalizeDeviceEventType(payload.event_type);
  const parsedTs = parseBiometricTimestamp(
    payload.event_timestamp || payload.timestamp
  );

  const device = deviceId
    ? await db.get(
        'SELECT * FROM biometric_devices WHERE device_id = $1',
        [deviceId]
      )
    : null;

  if (!device) {
    const msg = `Unknown or unregistered biometric device_id: "${deviceId || 'missing'}"`;
    await logFailedBiometricEvent({
      externalEventId,
      deviceId: deviceId || 'UNKNOWN',
      employeeCode: empCodeRaw || String(empIdNum || 'UNKNOWN'),
      eventTimestamp: payload.event_timestamp || new Date().toISOString(),
      eventType,
      source,
      isDemo,
      message: msg,
      rawPayload: JSON.stringify(payload),
    });
    throw httpError(400, msg);
  }

  if (!parsedTs) {
    const msg =
      'Invalid or missing event_timestamp (expected ISO or YYYY-MM-DD HH:MM)';
    await db.query(
      'UPDATE biometric_devices SET last_error = $1 WHERE id = $2',
      [msg, device.id]
    );
    await logFailedBiometricEvent({
      externalEventId,
      deviceId: device.device_id,
      employeeCode: empCodeRaw || String(empIdNum || 'UNKNOWN'),
      eventTimestamp: String(payload.event_timestamp || ''),
      eventType,
      source,
      isDemo,
      message: msg,
      rawPayload: JSON.stringify(payload),
    });
    throw httpError(400, msg);
  }

  const employee = empIdNum
    ? await db.get('SELECT * FROM employees WHERE id = $1', [empIdNum])
    : empCodeRaw
      ? await db.get(
          'SELECT * FROM employees WHERE LOWER(employee_code) = LOWER($1)',
          [empCodeRaw]
        )
      : null;

  if (!employee) {
    const msg = `Employee not found for identifier "${empCodeRaw || empIdNum || 'missing'}"`;
    await db.query(
      'UPDATE biometric_devices SET last_error = $1 WHERE id = $2',
      [msg, device.id]
    );
    await logFailedBiometricEvent({
      externalEventId,
      deviceId: device.device_id,
      employeeCode: empCodeRaw || String(empIdNum || 'UNKNOWN'),
      eventTimestamp: parsedTs.normalized,
      eventType,
      source,
      isDemo,
      message: msg,
      rawPayload: JSON.stringify(payload),
    });
    throw httpError(404, msg);
  }

  const dedupKey = `${device.device_id}|${employee.employee_code}|${parsedTs.normalized}|${eventType}`;
  if (externalEventId) {
    const dupById = await db.get(
      'SELECT id FROM biometric_events WHERE external_event_id = $1',
      [externalEventId]
    );
    if (dupById) {
      throw httpError(409, `Duplicate event ignored (event_id: ${externalEventId})`);
    }
  }
  const dupByKey = await db.get(
    'SELECT id FROM biometric_events WHERE dedup_key = $1',
    [dedupKey]
  );
  if (dupByKey) {
    throw httpError(
      409,
      `Duplicate biometric event ignored for ${employee.employee_code} at ${parsedTs.normalized}`
    );
  }

  return db.transaction(async (client) => {
    const existing = await db.get(
      'SELECT * FROM attendance WHERE employee_id = $1 AND date = $2',
      [employee.id, parsedTs.date],
      client
    );

    let resolvedAction = eventType;
    if (eventType === 'SCAN') {
      if (!existing || !existing.check_in) {
        resolvedAction = 'CHECK_IN';
      } else {
        const inMins = toMinutes(existing.check_in);
        const scanMins = toMinutes(parsedTs.time);
        if (
          inMins !== null &&
          scanMins !== null &&
          Math.abs(scanMins - inMins) <= 2
        ) {
          throw httpError(
            409,
            `Duplicate rapid gate scan ignored within 2 minutes of check-in (${existing.check_in})`
          );
        }
        resolvedAction = 'CHECK_OUT';
      }
    }

    const methodTag = isDemo ? 'demo_terminal' : source;
    const allowedTime = await getSetting(
      'allowed_check_in_time',
      '09:15',
      client
    );

    if (resolvedAction === 'CHECK_IN') {
      if (existing && existing.check_in) {
        throw httpError(
          400,
          `${employee.name} is already checked in on ${parsedTs.date} at ${existing.check_in}`
        );
      }
      const attStatus = parsedTs.time > allowedTime ? 'Late' : 'Present';
      await db.query(
        `INSERT INTO attendance (
           employee_id, date, status, check_in, verification_method, updated_at
         ) VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
         ON CONFLICT (employee_id, date) DO UPDATE SET
           status = EXCLUDED.status,
           check_in = EXCLUDED.check_in,
           verification_method = EXCLUDED.verification_method,
           updated_at = CURRENT_TIMESTAMP`,
        [employee.id, parsedTs.date, attStatus, parsedTs.time, methodTag],
        client
      );
    } else if (resolvedAction === 'CHECK_OUT') {
      if (!existing || !existing.check_in) {
        throw httpError(
          400,
          `Cannot check out ${employee.name} on ${parsedTs.date} before check-in`
        );
      }
      if (existing.check_out && eventType === 'CHECK_OUT') {
        throw httpError(
          400,
          `${employee.name} already checked out on ${parsedTs.date} at ${existing.check_out}`
        );
      }
      const workingMinutes = computeWorkingMinutes(
        existing.check_in,
        parsedTs.time
      );
      await db.query(
        `UPDATE attendance
         SET check_out = $1, working_minutes = $2, verification_method = $3, updated_at = CURRENT_TIMESTAMP
         WHERE id = $4`,
        [parsedTs.time, workingMinutes, methodTag, existing.id],
        client
      );
    }

    const eventRow = await db.get(
      `INSERT INTO biometric_events (
         external_event_id, dedup_key, device_id, employee_id, employee_code,
         event_timestamp, event_type, resolved_action, source, is_demo, status, raw_payload
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PROCESSED', $11)
       RETURNING *`,
      [
        externalEventId,
        dedupKey,
        device.device_id,
        employee.id,
        employee.employee_code,
        parsedTs.normalized,
        eventType,
        resolvedAction,
        source,
        isDemo,
        JSON.stringify(payload),
      ],
      client
    );

    await db.query(
      `UPDATE biometric_devices
       SET last_sync_at = CURRENT_TIMESTAMP,
           last_event_at = CURRENT_TIMESTAMP,
           last_error = NULL
       WHERE id = $1`,
      [device.id],
      client
    );

    const attendance = await db.get(
      `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
       FROM attendance a
       JOIN employees e ON a.employee_id = e.id
       WHERE a.employee_id = $1 AND a.date = $2`,
      [employee.id, parsedTs.date],
      client
    );

    await logActivity(
      isDemo ? 'Biometric (Demo)' : 'Biometric Machine',
      resolvedAction,
      `${isDemo ? '[DEMO] ' : ''}${employee.name} (${employee.employee_code}) ${resolvedAction} via ${device.device_id} at ${parsedTs.normalized}`,
      client
    );

    return {
      event: fmtRow(eventRow),
      attendance: fmtRow(attendance),
      employee: sanitizeEmployee(employee),
      resolvedAction,
      isDemo: Boolean(isDemo),
    };
  });
}

// Monthly analytics calculator
async function buildMonthlyAttendanceReport(
  monthStr,
  employeeFilterId = null
) {
  const targetMonth =
    typeof monthStr === 'string' && /^\d{4}-\d{2}$/.test(monthStr)
      ? monthStr
      : new Date().toISOString().slice(0, 7);

  const [yearNum, monthNum] = targetMonth.split('-').map(Number);
  const daysInMonth = new Date(yearNum, monthNum, 0).getDate();
  const todayStr = new Date().toISOString().slice(0, 10);
  const weeklyHolidays = await getWeeklyHolidays();

  const holidayRows = fmtRows(
    await db.all('SELECT * FROM holidays WHERE date LIKE $1', [
      `${targetMonth}-%`,
    ])
  );
  const holidayMap = new Map(holidayRows.map((h) => [h.date, h.name]));

  const employeesQuery = fmtRows(
    employeeFilterId
      ? await db.all(
          'SELECT id, employee_code, name, department, role, created_at FROM employees WHERE id = $1 ORDER BY id ASC',
          [employeeFilterId]
        )
      : await db.all(
          'SELECT id, employee_code, name, department, role, created_at FROM employees ORDER BY id ASC'
        )
  );

  const attendanceRows = fmtRows(
    employeeFilterId
      ? await db.all(
          `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
           FROM attendance a
           JOIN employees e ON a.employee_id = e.id
           WHERE a.date LIKE $1 AND a.employee_id = $2
           ORDER BY a.date DESC, e.id ASC`,
          [`${targetMonth}-%`, employeeFilterId]
        )
      : await db.all(
          `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
           FROM attendance a
           JOIN employees e ON a.employee_id = e.id
           WHERE a.date LIKE $1
           ORDER BY a.date DESC, e.id ASC`,
          [`${targetMonth}-%`]
        )
  );

  let totalWorkingDays = 0;
  let elapsedWorkingDays = 0;
  const calendar = [];
  const weeklyBuckets = new Map();

  for (let day = 1; day <= daysInMonth; day += 1) {
    const dateStr = `${targetMonth}-${String(day).padStart(2, '0')}`;
    const weekday = new Date(`${dateStr}T00:00:00`).getDay();
    const isWeeklyOff = weeklyHolidays.includes(weekday);
    const holidayName = holidayMap.get(dateStr) || null;
    const isHoliday = Boolean(holidayName);
    const isWorkingDay = !isWeeklyOff && !isHoliday;

    if (isWorkingDay) {
      totalWorkingDays += 1;
      if (dateStr <= todayStr) {
        elapsedWorkingDays += 1;
      }
    }

    const dayRecords = attendanceRows.filter((r) => r.date === dateStr);
    const present = dayRecords.filter((r) => r.status === 'Present').length;
    const late = dayRecords.filter((r) => r.status === 'Late').length;
    const absent = dayRecords.filter((r) => r.status === 'Absent').length;

    calendar.push({
      date: dateStr,
      day,
      weekday,
      isWeeklyOff,
      isHoliday,
      holidayName,
      isWorkingDay,
      present,
      late,
      absent,
    });

    const weekNum = Math.ceil(day / 7);
    const weekKey = `Week ${weekNum}`;
    const bucket = weeklyBuckets.get(weekKey) || {
      week: weekKey,
      present: 0,
      late: 0,
      absent: 0,
    };
    bucket.present += present;
    bucket.late += late;
    bucket.absent += absent;
    weeklyBuckets.set(weekKey, bucket);
  }

  const effectiveDenominator = elapsedWorkingDays;

  const employeeReport = employeesQuery.map((emp) => {
    const empRecords = attendanceRows.filter((r) => r.employee_id === emp.id);
    const presentDays = empRecords.filter((r) => r.status === 'Present').length;
    const lateDays = empRecords.filter((r) => r.status === 'Late').length;
    const explicitAbsent = empRecords.filter((r) => r.status === 'Absent').length;
    const attendedDays = presentDays + lateDays;
    const absentDays =
      effectiveDenominator > 0
        ? Math.max(explicitAbsent, effectiveDenominator - attendedDays)
        : explicitAbsent;
    const attendancePercentage =
      effectiveDenominator > 0
        ? Math.min(
            100,
            Math.round((attendedDays / effectiveDenominator) * 1000) / 10
          )
        : 0;
    const totalWorkingMinutes = empRecords.reduce(
      (sum, r) => sum + (Number(r.working_minutes) || 0),
      0
    );

    return {
      employee_id: emp.id,
      employee_code: emp.employee_code,
      name: emp.name,
      department: emp.department,
      role: emp.role,
      workingDays: totalWorkingDays,
      elapsedWorkingDays: effectiveDenominator,
      presentDays,
      lateDays,
      absentDays,
      attendancePercentage,
      totalWorkingMinutes,
    };
  });

  const totals = employeeReport.reduce(
    (acc, item) => {
      acc.presentDays += item.presentDays;
      acc.lateArrivals += item.lateDays;
      acc.absentDays += item.absentDays;
      return acc;
    },
    { presentDays: 0, lateArrivals: 0, absentDays: 0 }
  );

  const avgPct =
    employeeReport.length > 0
      ? Math.round(
          (employeeReport.reduce((s, e) => s + e.attendancePercentage, 0) /
            employeeReport.length) *
            10
        ) / 10
      : 0;

  return {
    month: targetMonth,
    totalWorkingDays,
    elapsedWorkingDays,
    weeklyHolidays,
    holidays: holidayRows,
    summary: {
      totalWorkingDays,
      elapsedWorkingDays,
      presentDays: totals.presentDays,
      absentDays: totals.absentDays,
      lateArrivals: totals.lateArrivals,
      attendancePercentage: avgPct,
    },
    calendar,
    weeklyChart: Array.from(weeklyBuckets.values()),
    employeeReport,
    history: attendanceRows,
  };
}

// ==========================================
// HEALTH & AUTH ROUTES
// ==========================================

app.get('/api/health', async (req, res) => {
  try {
    await db.get('SELECT 1 AS ok');
    res.json({
      status: 'ok',
      database: db.isUsingInMemoryFallback() ? 'pg-mem-local' : 'postgresql',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const body = req.body || {};
    const identifier =
      typeof body.identifier === 'string' ? body.identifier.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const rememberMe = Boolean(body.rememberMe);

    if (!identifier || !password) {
      return res
        .status(400)
        .json({ error: 'Email / Employee ID and password are required' });
    }

    const user = await db.get(
      'SELECT * FROM users WHERE LOWER(email) = LOWER($1) OR LOWER(employee_code) = LOWER($2)',
      [identifier, identifier]
    );

    if (!user || !db.verifyPassword(password, user.password_hash)) {
      return res
        .status(401)
        .json({ error: 'Invalid credentials. Please check your ID and password.' });
    }

    const token = signToken(user, rememberMe);
    await logActivity('Auth', 'USER_LOGIN', `${user.name} (${user.role}) signed in`);

    res.json({
      token,
      user: {
        id: user.id,
        employee_id: user.employee_id,
        email: user.email,
        employee_code: user.employee_code,
        name: user.name,
        role: user.role,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

app.post('/api/auth/logout', requireAuth, async (req, res) => {
  try {
    await logActivity('Auth', 'USER_LOGOUT', `${req.user.name} signed out`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const body = req.body || {};
    const identifier =
      typeof body.identifier === 'string' ? body.identifier.trim() : '';
    if (!identifier) {
      return res
        .status(400)
        .json({ error: 'Please enter your Email or Employee ID first' });
    }
    await logActivity(
      'Auth',
      'PASSWORD_RESET_REQUESTED',
      `Password reset requested for ${identifier} (prototype notice)`
    );
    res.json({
      ok: true,
      message:
        'Prototype notice: Contact your Operations Administrator to reset credentials or use the seeded demo accounts.',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// PRODUCTS & INVENTORY ROUTES
// ==========================================

app.get('/api/products', requireAuth, async (req, res) => {
  try {
    const rows = await db.all('SELECT * FROM products ORDER BY id ASC');
    res.json(rows.map(formatProduct));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/products/:id', requireAuth, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const product = await db.get('SELECT * FROM products WHERE id = $1', [id]);
    if (!product) return res.status(404).json({ error: 'Product not found' });

    res.json(formatProduct(product));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/products', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const sku = typeof body.sku === 'string' ? body.sku.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const category =
      typeof body.category === 'string' && body.category.trim()
        ? body.category.trim()
        : 'General';

    if (!sku || !name) {
      return res.status(400).json({ error: 'sku and name are required' });
    }

    const quantity = body.quantity === undefined ? 0 : Number(body.quantity);
    if (!Number.isInteger(quantity) || quantity < 0) {
      return res
        .status(400)
        .json({ error: 'quantity must be a non-negative integer' });
    }

    const unitPrice =
      body.unit_price === undefined ? 0 : Number(body.unit_price);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      return res
        .status(400)
        .json({ error: 'unit_price must be a non-negative number' });
    }

    const reorderThreshold =
      body.reorder_threshold === undefined
        ? 10
        : Number(body.reorder_threshold);
    if (!Number.isInteger(reorderThreshold) || reorderThreshold < 0) {
      return res
        .status(400)
        .json({ error: 'reorder_threshold must be a non-negative integer' });
    }

    const created = await db.transaction(async (client) => {
      const inserted = await db.get(
        `INSERT INTO products (sku, name, category, unit_price, quantity, reorder_threshold)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [sku, name, category, unitPrice, quantity, reorderThreshold],
        client
      );

      if (quantity > 0) {
        await db.query(
          `INSERT INTO stock_transactions (product_id, type, quantity, balance_after, note)
           VALUES ($1, 'IN', $2, $3, $4)`,
          [inserted.id, quantity, quantity, 'Initial stock'],
          client
        );
      }

      await logActivity(
        'Inventory',
        'PRODUCT_ADDED',
        `Added product ${name} (${sku}) with quantity ${quantity}`,
        client
      );
      await checkLowStock(inserted.id, client);

      return db.get('SELECT * FROM products WHERE id = $1', [inserted.id], client);
    });

    res.status(201).json(formatProduct(created));
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'SKU already exists' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const existing = await db.get('SELECT * FROM products WHERE id = $1', [id]);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const body = req.body || {};
    const name =
      body.name !== undefined
        ? typeof body.name === 'string'
          ? body.name.trim()
          : ''
        : existing.name;
    if (!name) {
      return res.status(400).json({ error: 'name cannot be empty' });
    }

    const category =
      body.category !== undefined
        ? typeof body.category === 'string' && body.category.trim()
          ? body.category.trim()
          : existing.category
        : existing.category;

    const unitPrice =
      body.unit_price !== undefined
        ? Number(body.unit_price)
        : Number(existing.unit_price);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      return res
        .status(400)
        .json({ error: 'unit_price must be a non-negative number' });
    }

    const reorderThreshold =
      body.reorder_threshold !== undefined
        ? Number(body.reorder_threshold)
        : Number(existing.reorder_threshold);
    if (!Number.isInteger(reorderThreshold) || reorderThreshold < 0) {
      return res
        .status(400)
        .json({ error: 'reorder_threshold must be a non-negative integer' });
    }

    const leadTimeDays =
      body.lead_time_days !== undefined
        ? Number(body.lead_time_days)
        : Number(existing.lead_time_days || 5);
    if (!Number.isInteger(leadTimeDays) || leadTimeDays < 1) {
      return res
        .status(400)
        .json({ error: 'lead_time_days must be a positive integer' });
    }

    const safetyStock =
      body.safety_stock !== undefined
        ? body.safety_stock === null || body.safety_stock === ''
          ? null
          : Number(body.safety_stock)
        : existing.safety_stock;
    if (safetyStock !== null && (!Number.isInteger(safetyStock) || safetyStock < 0)) {
      return res
        .status(400)
        .json({ error: 'safety_stock must be a non-negative integer' });
    }

    const estimatedDailyUsage =
      body.estimated_daily_usage !== undefined
        ? body.estimated_daily_usage === null || body.estimated_daily_usage === ''
          ? null
          : Number(body.estimated_daily_usage)
        : existing.estimated_daily_usage;
    if (
      estimatedDailyUsage !== null &&
      (!Number.isFinite(estimatedDailyUsage) || estimatedDailyUsage < 0)
    ) {
      return res
        .status(400)
        .json({ error: 'estimated_daily_usage must be a non-negative number' });
    }

    const updated = await db.transaction(async (client) => {
      await db.query(
        `UPDATE products
         SET name = $1, category = $2, unit_price = $3, reorder_threshold = $4,
             lead_time_days = $5, safety_stock = $6, estimated_daily_usage = $7,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $8`,
        [
          name,
          category,
          unitPrice,
          reorderThreshold,
          leadTimeDays,
          safetyStock,
          estimatedDailyUsage,
          id,
        ],
        client
      );

      await logActivity(
        'Inventory',
        'PRODUCT_UPDATED',
        `Updated product ${name} (#${id})`,
        client
      );
      await checkLowStock(id, client);

      return db.get('SELECT * FROM products WHERE id = $1', [id], client);
    });

    res.json(formatProduct(updated));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/inventory/intelligence', requireAdmin, async (req, res) => {
  try {
    const deadDays = req.query.dead_days ? Number(req.query.dead_days) : null;
    if (deadDays !== null && (!Number.isInteger(deadDays) || deadDays < 1)) {
      return res
        .status(400)
        .json({ error: 'dead_days must be a positive integer' });
    }
    res.json(await computeInventoryIntelligence(deadDays));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const existing = await db.get('SELECT * FROM products WHERE id = $1', [id]);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    await db.transaction(async (client) => {
      await db.query('DELETE FROM products WHERE id = $1', [id], client);
      await logActivity(
        'Inventory',
        'PRODUCT_DELETED',
        `Deleted product ${existing.name} (${existing.sku})`,
        client
      );
    });

    res.json({ deleted: true, id });
  } catch (err) {
    if (err.code === '23503') {
      return res
        .status(400)
        .json({ error: 'Cannot delete product referenced by shipments' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/products/:id/stock-in', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const body = req.body || {};
    res.json(await applyStock(id, 'IN', body.quantity, body.note));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post('/api/products/:id/stock-out', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const body = req.body || {};
    res.json(await applyStock(id, 'OUT', body.quantity, body.note));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.get('/api/transactions', requireAuth, async (req, res) => {
  try {
    const productIdParam = req.query.product_id;
    let rows;

    if (productIdParam !== undefined && productIdParam !== '') {
      const productId = parseId(productIdParam);
      if (!productId) {
        return res.status(400).json({ error: 'Invalid product_id' });
      }
      rows = await db.all(
        `SELECT t.*, p.name AS product_name, p.sku AS product_sku
         FROM stock_transactions t
         JOIN products p ON t.product_id = p.id
         WHERE t.product_id = $1
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT 100`,
        [productId]
      );
    } else {
      rows = await db.all(
        `SELECT t.*, p.name AS product_name, p.sku AS product_sku
         FROM stock_transactions t
         JOIN products p ON t.product_id = p.id
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT 100`
      );
    }

    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/alerts', requireAuth, async (req, res) => {
  try {
    const status = req.query.status;
    const rows = status
      ? await db.all(
          `SELECT a.*, p.name AS product_name, p.sku AS product_sku
           FROM alerts a
           LEFT JOIN products p ON a.product_id = p.id
           WHERE a.status = $1
           ORDER BY a.created_at DESC, a.id DESC`,
          [status]
        )
      : await db.all(
          `SELECT a.*, p.name AS product_name, p.sku AS product_sku
           FROM alerts a
           LEFT JOIN products p ON a.product_id = p.id
           ORDER BY a.created_at DESC, a.id DESC`
        );

    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/alerts/:id/resolve', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid alert ID' });

    const alert = await db.get('SELECT * FROM alerts WHERE id = $1', [id]);
    if (!alert) return res.status(404).json({ error: 'Alert not found' });

    await db.query(
      "UPDATE alerts SET status = 'RESOLVED', resolved_at = CURRENT_TIMESTAMP WHERE id = $1",
      [id]
    );

    await logActivity(
      'Alerts',
      'ALERT_RESOLVED',
      `Manually resolved alert #${id}: ${alert.message}`
    );

    const updated = await db.get(
      `SELECT a.*, p.name AS product_name, p.sku AS product_sku
       FROM alerts a
       LEFT JOIN products p ON a.product_id = p.id
       WHERE a.id = $1`,
      [id]
    );

    res.json(fmtRow(updated));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/activity', requireAuth, async (req, res) => {
  try {
    const moduleFilter = req.query.module;
    const rows = moduleFilter
      ? await db.all(
          'SELECT * FROM activity_log WHERE module = $1 ORDER BY created_at DESC, id DESC LIMIT 100',
          [moduleFilter]
        )
      : await db.all(
          'SELECT * FROM activity_log ORDER BY created_at DESC, id DESC LIMIT 100'
        );
    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// CUSTOMERS (CRM)
// ==========================================

app.get('/api/customers', requireAdmin, async (req, res) => {
  try {
    const status = req.query.status;
    const rows = status
      ? await db.all(
          'SELECT * FROM customers WHERE status = $1 ORDER BY id DESC',
          [status]
        )
      : await db.all('SELECT * FROM customers ORDER BY id DESC');
    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/customers', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'name is required' });

    const company = typeof body.company === 'string' ? body.company.trim() : null;
    const email = typeof body.email === 'string' ? body.email.trim() : null;
    const phone = typeof body.phone === 'string' ? body.phone.trim() : null;
    const status =
      typeof body.status === 'string' && body.status.trim()
        ? body.status.trim()
        : 'Lead';

    const created = await db.get(
      `INSERT INTO customers (name, company, email, phone, status)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [name, company, email, phone, status]
    );
    await logActivity(
      'CRM',
      'CUSTOMER_ADDED',
      `Added customer ${name}${company ? ` (${company})` : ''}`
    );
    res.status(201).json(fmtRow(created));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/customers/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid customer ID' });

    const existing = await db.get('SELECT * FROM customers WHERE id = $1', [id]);
    if (!existing) return res.status(404).json({ error: 'Customer not found' });

    const body = req.body || {};
    const name =
      body.name !== undefined
        ? typeof body.name === 'string'
          ? body.name.trim()
          : ''
        : existing.name;
    if (!name) return res.status(400).json({ error: 'name cannot be empty' });

    const company =
      body.company !== undefined
        ? typeof body.company === 'string'
          ? body.company.trim()
          : null
        : existing.company;
    const email =
      body.email !== undefined
        ? typeof body.email === 'string'
          ? body.email.trim()
          : null
        : existing.email;
    const phone =
      body.phone !== undefined
        ? typeof body.phone === 'string'
          ? body.phone.trim()
          : null
        : existing.phone;
    const status =
      body.status !== undefined &&
      typeof body.status === 'string' &&
      body.status.trim()
        ? body.status.trim()
        : existing.status;

    const updated = await db.get(
      `UPDATE customers
       SET name = $1, company = $2, email = $3, phone = $4, status = $5
       WHERE id = $6
       RETURNING *`,
      [name, company, email, phone, status, id]
    );
    await logActivity(
      'CRM',
      'CUSTOMER_UPDATED',
      `Updated customer ${name} (#${id}, status: ${status})`
    );
    res.json(fmtRow(updated));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/customers/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid customer ID' });

    const existing = await db.get('SELECT * FROM customers WHERE id = $1', [id]);
    if (!existing) return res.status(404).json({ error: 'Customer not found' });

    await db.query('DELETE FROM customers WHERE id = $1', [id]);
    await logActivity('CRM', 'CUSTOMER_DELETED', `Deleted customer ${existing.name}`);
    res.json({ deleted: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// EMPLOYEES & EXTERNAL BIOMETRIC INTEGRATION
// ==========================================

app.get('/api/employees', requireAuth, async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const rows = await db.all(
      `SELECT e.id, e.employee_code, e.name, e.department, e.role, e.created_at,
              a.status AS today_status, a.check_in AS today_check_in,
              a.check_out AS today_check_out, a.working_minutes AS today_working_minutes
       FROM employees e
       LEFT JOIN attendance a ON a.employee_id = e.id AND a.date = $1
       ORDER BY e.id ASC`,
      [today]
    );

    const list =
      req.user.role === 'employee' && req.user.employee_id
        ? rows.filter((r) => r.id === req.user.employee_id)
        : rows;

    res.json(list.map(sanitizeEmployee));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/employees', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'name is required' });

    const department =
      typeof body.department === 'string' ? body.department.trim() : null;
    const role = typeof body.role === 'string' ? body.role.trim() : null;

    const inserted = await db.get(
      `INSERT INTO employees (name, department, role)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [name, department, role]
    );

    const code =
      typeof body.employee_code === 'string' && body.employee_code.trim()
        ? body.employee_code.trim()
        : `EMP-${String(inserted.id).padStart(3, '0')}`;

    const created = await db.get(
      `UPDATE employees
       SET employee_code = $1
       WHERE id = $2
       RETURNING id, employee_code, name, department, role, created_at`,
      [code, inserted.id]
    );

    await logActivity(
      'Attendance',
      'EMPLOYEE_ADDED',
      `Added employee ${name} (${code})${role ? ` - ${role}` : ''}`
    );
    res.status(201).json(sanitizeEmployee(created));
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'employee_code already exists' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/employees/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid employee ID' });

    const existing = await db.get('SELECT * FROM employees WHERE id = $1', [id]);
    if (!existing) return res.status(404).json({ error: 'Employee not found' });

    await db.query('DELETE FROM employees WHERE id = $1', [id]);
    await logActivity(
      'Attendance',
      'EMPLOYEE_DELETED',
      `Deleted employee ${existing.name}`
    );
    res.json({ deleted: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/biometric/devices', requireAuth, async (req, res) => {
  try {
    const rows = await db.all('SELECT * FROM biometric_devices ORDER BY id ASC');
    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/biometric/devices', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const deviceId =
      typeof body.device_id === 'string' ? body.device_id.trim() : '';
    const deviceName =
      typeof body.device_name === 'string' ? body.device_name.trim() : '';
    if (!deviceId || !deviceName) {
      return res
        .status(400)
        .json({ error: 'device_id and device_name are required' });
    }

    const location = typeof body.location === 'string' ? body.location.trim() : null;
    const connectionMode =
      typeof body.connection_mode === 'string' && body.connection_mode.trim()
        ? body.connection_mode.trim()
        : 'Webhook';
    const apiEndpoint =
      typeof body.api_endpoint === 'string' && body.api_endpoint.trim()
        ? body.api_endpoint.trim()
        : null;
    const pairingRule = ['first_in_last_out', 'explicit_only'].includes(
      body.pairing_rule
    )
      ? body.pairing_rule
      : 'first_in_last_out';
    const connectionStatus =
      typeof body.connection_status === 'string' && body.connection_status.trim()
        ? body.connection_status.trim()
        : apiEndpoint
          ? 'Configured'
          : 'Demo Mode';

    const created = await db.get(
      `INSERT INTO biometric_devices (
         device_id, device_name, location, connection_mode, api_endpoint, pairing_rule, connection_status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        deviceId,
        deviceName,
        location,
        connectionMode,
        apiEndpoint,
        pairingRule,
        connectionStatus,
      ]
    );
    await logActivity(
      'Biometric Machine',
      'DEVICE_ADDED',
      `Registered terminal ${deviceName} (${deviceId})`
    );
    res.status(201).json(fmtRow(created));
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'device_id already exists' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/biometric/devices/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid device ID' });

    const existing = await db.get(
      'SELECT * FROM biometric_devices WHERE id = $1',
      [id]
    );
    if (!existing) return res.status(404).json({ error: 'Device not found' });

    const body = req.body || {};
    const deviceName =
      body.device_name !== undefined &&
      typeof body.device_name === 'string' &&
      body.device_name.trim()
        ? body.device_name.trim()
        : existing.device_name;
    const location =
      body.location !== undefined
        ? typeof body.location === 'string'
          ? body.location.trim()
          : null
        : existing.location;
    const connectionMode =
      body.connection_mode !== undefined &&
      typeof body.connection_mode === 'string'
        ? body.connection_mode.trim()
        : existing.connection_mode;
    const apiEndpoint =
      body.api_endpoint !== undefined
        ? typeof body.api_endpoint === 'string' && body.api_endpoint.trim()
          ? body.api_endpoint.trim()
          : null
        : existing.api_endpoint;
    const pairingRule =
      body.pairing_rule !== undefined &&
      ['first_in_last_out', 'explicit_only'].includes(body.pairing_rule)
        ? body.pairing_rule
        : existing.pairing_rule;
    const connectionStatus =
      body.connection_status !== undefined &&
      typeof body.connection_status === 'string'
        ? body.connection_status.trim()
        : existing.connection_status;

    const updated = await db.get(
      `UPDATE biometric_devices
       SET device_name = $1, location = $2, connection_mode = $3, api_endpoint = $4,
           pairing_rule = $5, connection_status = $6
       WHERE id = $7
       RETURNING *`,
      [
        deviceName,
        location,
        connectionMode,
        apiEndpoint,
        pairingRule,
        connectionStatus,
        id,
      ]
    );
    await logActivity(
      'Biometric Machine',
      'DEVICE_UPDATED',
      `Updated terminal ${updated.device_name} (${updated.device_id})`
    );
    res.json(fmtRow(updated));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/biometric/devices/:id/sync', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid device ID' });

    const device = await db.get(
      'SELECT * FROM biometric_devices WHERE id = $1',
      [id]
    );
    if (!device) return res.status(404).json({ error: 'Device not found' });

    if (!device.api_endpoint) {
      const msg =
        'No physical device API endpoint configured. In Demo Mode, use Event Simulator, Webhook/API ingestion, or CSV Import.';
      await db.query(
        'UPDATE biometric_devices SET last_sync_at = CURRENT_TIMESTAMP, last_error = $1 WHERE id = $2',
        [msg, device.id]
      );
      return res.status(400).json({ error: msg, deviceId: device.device_id });
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const response = await fetch(device.api_endpoint, {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (!response.ok) {
        throw new Error(`Device endpoint returned HTTP ${response.status}`);
      }
      const payload = await response.json();
      const events = Array.isArray(payload)
        ? payload
        : Array.isArray(payload.events)
          ? payload.events
          : [];
      let processed = 0;
      let duplicates = 0;
      let failed = 0;
      for (const evt of events) {
        try {
          await ingestBiometricEvent(
            { ...evt, device_id: evt.device_id || device.device_id },
            { source: 'scheduled_sync', isDemo: false }
          );
          processed += 1;
        } catch (err) {
          if (err.statusCode === 409) duplicates += 1;
          else failed += 1;
        }
      }
      await db.query(
        "UPDATE biometric_devices SET connection_status = 'Connected', last_sync_at = CURRENT_TIMESTAMP, last_error = NULL WHERE id = $1",
        [device.id]
      );
      res.json({ ok: true, processed, duplicates, failed });
    } catch (err) {
      const msg = `Hardware sync unreachable (${err.message})`;
      await db.query(
        "UPDATE biometric_devices SET connection_status = 'Sync Error', last_sync_at = CURRENT_TIMESTAMP, last_error = $1 WHERE id = $2",
        [msg, device.id]
      );
      await logActivity(
        'Biometric Machine',
        'SYNC_FAILED',
        `${device.device_id}: ${msg}`
      );
      res.status(502).json({ error: msg });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/biometric/events', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    if (Array.isArray(body.events)) {
      const results = [];
      let processed = 0;
      let duplicates = 0;
      let failed = 0;
      for (const evt of body.events) {
        try {
          const out = await ingestBiometricEvent(evt, {
            source: 'machine_api',
            isDemo: Boolean(evt.is_demo),
          });
          processed += 1;
          results.push({ ok: true, ...out });
        } catch (err) {
          if (err.statusCode === 409) duplicates += 1;
          else failed += 1;
          results.push({
            ok: false,
            error: err.message,
            status: err.statusCode || 400,
          });
        }
      }
      return res.json({ processed, duplicates, failed, results });
    }

    const result = await ingestBiometricEvent(body, {
      source: 'machine_api',
      isDemo: Boolean(body.is_demo),
    });
    res.status(201).json(result);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post('/api/biometric/webhook', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await ingestBiometricEvent(body, {
      source: 'webhook',
      isDemo: false,
    });
    res.status(201).json(result);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post('/api/biometric/import-csv', requireAdmin, async (req, res) => {
  try {
    const csvText = typeof req.body?.csv === 'string' ? req.body.csv.trim() : '';
    if (!csvText) {
      return res.status(400).json({ error: 'CSV content is required' });
    }

    const lines = csvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      return res.status(400).json({ error: 'CSV contains no rows' });
    }

    const firstLower = lines[0].toLowerCase();
    const startIdx =
      firstLower.includes('employee') || firstLower.includes('device') ? 1 : 0;

    let processed = 0;
    let duplicates = 0;
    let failed = 0;
    const results = [];

    for (let i = startIdx; i < lines.length; i += 1) {
      const cols = lines[i].split(',').map((c) => c.trim());
      if (cols.length < 3) {
        failed += 1;
        results.push({
          line: i + 1,
          ok: false,
          error:
            'Expected at least 3 columns: employee_code,device_id,event_timestamp',
        });
        continue;
      }
      const [employee_code, device_id, event_timestamp, event_type, event_id] =
        cols;
      try {
        const out = await ingestBiometricEvent(
          { employee_code, device_id, event_timestamp, event_type, event_id },
          { source: 'csv_import', isDemo: false }
        );
        processed += 1;
        results.push({
          line: i + 1,
          ok: true,
          resolvedAction: out.resolvedAction,
          employee: out.employee.employee_code,
        });
      } catch (err) {
        if (err.statusCode === 409) duplicates += 1;
        else failed += 1;
        results.push({ line: i + 1, ok: false, error: err.message });
      }
    }

    res.json({ processed, duplicates, failed, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/biometric/demo/simulate', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await ingestBiometricEvent(
      {
        employee_id: body.employee_id,
        employee_code: body.employee_code,
        device_id: body.device_id || 'TERM-GATE-01',
        event_timestamp:
          body.event_timestamp ||
          `${new Date().toISOString().slice(0, 10)} ${nowTimeHHMM()}`,
        event_type: body.event_type || 'SCAN',
        event_id:
          body.event_id ||
          `DEMO-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      },
      { source: 'demo_simulation', isDemo: true }
    );
    res.status(201).json(result);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.get('/api/biometric/events', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(200, Number(req.query.limit) || 50);
    const statusFilter = req.query.status;
    let sql = `
      SELECT be.*, e.name AS employee_name, e.department
      FROM biometric_events be
      LEFT JOIN employees e ON be.employee_id = e.id
      WHERE 1=1
    `;
    const params = [];
    if (req.user.role === 'employee' && req.user.employee_id) {
      params.push(req.user.employee_id);
      sql += ` AND be.employee_id = $${params.length}`;
    }
    if (statusFilter) {
      params.push(statusFilter);
      sql += ` AND be.status = $${params.length}`;
    }
    params.push(limit);
    sql += ` ORDER BY be.id DESC LIMIT $${params.length}`;

    const rows = await db.all(sql, params);
    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// ATTENDANCE, MONTHLY REPORTS & CORRECTIONS
// ==========================================

app.post('/api/attendance/check-in', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const empId = parseId(body.employee_id);
    if (!empId) return res.status(400).json({ error: 'Valid employee_id is required' });

    const empRow = await db.get('SELECT * FROM employees WHERE id = $1', [empId]);
    if (!empRow) return res.status(404).json({ error: 'Employee not found' });

    const targetDate =
      typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
        ? body.date
        : new Date().toISOString().slice(0, 10);
    const checkInTime =
      typeof body.check_in === 'string' && /^\d{2}:\d{2}$/.test(body.check_in)
        ? body.check_in
        : nowTimeHHMM();

    const existing = await db.get(
      'SELECT * FROM attendance WHERE employee_id = $1 AND date = $2',
      [empRow.id, targetDate]
    );

    if (existing && existing.check_in) {
      return res.status(400).json({
        error: `${empRow.name} is already checked in on ${targetDate} at ${existing.check_in}`,
      });
    }

    const allowedTime = await getSetting('allowed_check_in_time', '09:15');
    const status = checkInTime > allowedTime ? 'Late' : 'Present';

    await db.query(
      `INSERT INTO attendance (employee_id, date, status, check_in, verification_method, updated_at)
       VALUES ($1, $2, $3, $4, 'manual', CURRENT_TIMESTAMP)
       ON CONFLICT (employee_id, date) DO UPDATE SET
         status = EXCLUDED.status,
         check_in = EXCLUDED.check_in,
         verification_method = 'manual',
         updated_at = CURRENT_TIMESTAMP`,
      [empRow.id, targetDate, status, checkInTime]
    );

    const record = await db.get(
      `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
       FROM attendance a
       JOIN employees e ON a.employee_id = e.id
       WHERE a.employee_id = $1 AND a.date = $2`,
      [empRow.id, targetDate]
    );

    await logActivity(
      'Attendance',
      'MANUAL_CHECK_IN',
      `${empRow.name} (${empRow.employee_code}) manual check-in at ${checkInTime} [${status}]`
    );

    res.json({
      message: `${empRow.name} checked in (${status}) at ${checkInTime}`,
      attendance: fmtRow(record),
      employee: sanitizeEmployee(empRow),
      status,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/attendance/check-out', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const empId = parseId(body.employee_id);
    if (!empId) return res.status(400).json({ error: 'Valid employee_id is required' });

    const empRow = await db.get('SELECT * FROM employees WHERE id = $1', [empId]);
    if (!empRow) return res.status(404).json({ error: 'Employee not found' });

    const targetDate =
      typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
        ? body.date
        : new Date().toISOString().slice(0, 10);
    const checkOutTime =
      typeof body.check_out === 'string' && /^\d{2}:\d{2}$/.test(body.check_out)
        ? body.check_out
        : nowTimeHHMM();

    const existing = await db.get(
      'SELECT * FROM attendance WHERE employee_id = $1 AND date = $2',
      [empRow.id, targetDate]
    );

    if (!existing || !existing.check_in) {
      return res.status(400).json({
        error: `${empRow.name} has not checked in on ${targetDate}`,
      });
    }
    if (existing.check_out) {
      return res.status(400).json({
        error: `${empRow.name} already checked out on ${targetDate} at ${existing.check_out}`,
      });
    }

    const workingMinutes = computeWorkingMinutes(existing.check_in, checkOutTime);
    await db.query(
      `UPDATE attendance
       SET check_out = $1, working_minutes = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [checkOutTime, workingMinutes, existing.id]
    );

    const record = await db.get(
      `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
       FROM attendance a
       JOIN employees e ON a.employee_id = e.id
       WHERE a.id = $1`,
      [existing.id]
    );

    await logActivity(
      'Attendance',
      'MANUAL_CHECK_OUT',
      `${empRow.name} (${empRow.employee_code}) manual check-out at ${checkOutTime} (${workingMinutes} mins)`
    );

    res.json({
      message: `${empRow.name} checked out at ${checkOutTime} (${workingMinutes} mins)`,
      attendance: fmtRow(record),
      employee: sanitizeEmployee(empRow),
      working_minutes: workingMinutes,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/attendance', requireAuth, async (req, res) => {
  try {
    const targetDate = req.query.date || new Date().toISOString().slice(0, 10);
    const rows =
      req.user.role === 'employee' && req.user.employee_id
        ? await db.all(
            `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
             FROM attendance a
             JOIN employees e ON a.employee_id = e.id
             WHERE a.date = $1 AND a.employee_id = $2
             ORDER BY e.id ASC`,
            [targetDate, req.user.employee_id]
          )
        : await db.all(
            `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
             FROM attendance a
             JOIN employees e ON a.employee_id = e.id
             WHERE a.date = $1
             ORDER BY e.id ASC`,
            [targetDate]
          );
    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/attendance', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const employeeId = parseId(body.employee_id);
    if (!employeeId) {
      return res.status(400).json({ error: 'Valid employee_id is required' });
    }

    const emp = await db.get('SELECT * FROM employees WHERE id = $1', [
      employeeId,
    ]);
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    const status = body.status;
    if (!['Present', 'Absent', 'Late'].includes(status)) {
      return res
        .status(400)
        .json({ error: 'status must be Present, Absent, or Late' });
    }

    const date =
      typeof body.date === 'string' && body.date.trim()
        ? body.date.trim()
        : new Date().toISOString().slice(0, 10);

    const checkIn =
      status === 'Absent'
        ? null
        : typeof body.check_in === 'string' && body.check_in.trim()
          ? body.check_in.trim()
          : nowTimeHHMM();

    await db.query(
      `INSERT INTO attendance (employee_id, date, status, check_in, verification_method, updated_at)
       VALUES ($1, $2, $3, $4, 'manual', CURRENT_TIMESTAMP)
       ON CONFLICT (employee_id, date) DO UPDATE SET
         status = EXCLUDED.status,
         check_in = EXCLUDED.check_in,
         verification_method = 'manual',
         updated_at = CURRENT_TIMESTAMP`,
      [employeeId, date, status, checkIn]
    );

    const record = await db.get(
      `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
       FROM attendance a
       JOIN employees e ON a.employee_id = e.id
       WHERE a.employee_id = $1 AND a.date = $2`,
      [employeeId, date]
    );

    await logActivity(
      'Attendance',
      'ATTENDANCE_MARKED',
      `Marked ${emp.name} as ${status} on ${date}`
    );
    res.json(fmtRow(record));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/attendance/monthly', requireAuth, async (req, res) => {
  try {
    const requestedEmpId = req.query.employee_id
      ? parseId(req.query.employee_id)
      : null;
    const scopedEmpId =
      req.user.role === 'employee' && req.user.employee_id
        ? req.user.employee_id
        : requestedEmpId;

    const report = await buildMonthlyAttendanceReport(
      req.query.month,
      scopedEmpId
    );
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/attendance/history', requireAuth, async (req, res) => {
  try {
    const requestedEmpId = req.query.employee_id
      ? parseId(req.query.employee_id)
      : null;
    const empId =
      req.user.role === 'employee' && req.user.employee_id
        ? req.user.employee_id
        : requestedEmpId;

    const month =
      typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month)
        ? req.query.month
        : null;

    let sql = `
      SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
      FROM attendance a
      JOIN employees e ON a.employee_id = e.id
      WHERE 1=1
    `;
    const params = [];
    if (empId) {
      params.push(empId);
      sql += ` AND a.employee_id = $${params.length}`;
    }
    if (month) {
      params.push(`${month}-%`);
      sql += ` AND a.date LIKE $${params.length}`;
    }
    sql += ' ORDER BY a.date DESC, a.id DESC LIMIT 200';

    const rows = await db.all(sql, params);
    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/attendance/admin', requireAdmin, async (req, res) => {
  try {
    const month =
      typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month)
        ? req.query.month
        : new Date().toISOString().slice(0, 7);
    const department =
      typeof req.query.department === 'string' ? req.query.department.trim() : '';
    const search =
      typeof req.query.search === 'string'
        ? req.query.search.trim().toLowerCase()
        : '';
    const targetDate =
      typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
        ? req.query.date
        : new Date().toISOString().slice(0, 10);

    let sql = `
      SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
      FROM attendance a
      JOIN employees e ON a.employee_id = e.id
      WHERE a.date LIKE $1
    `;
    const params = [`${month}-%`];

    if (department && department !== 'ALL') {
      params.push(department);
      sql += ` AND e.department = $${params.length}`;
    }
    if (search) {
      params.push(`%${search}%`);
      const pLike = params.length;
      params.push(search);
      const pExact = params.length;
      sql += ` AND (LOWER(e.name) LIKE $${pLike} OR LOWER(e.employee_code) LIKE $${pLike} OR CAST(e.id AS TEXT) = $${pExact})`;
    }
    sql += ' ORDER BY a.date DESC, e.id ASC';

    const records = fmtRows(await db.all(sql, params));

    const notCheckedInRows = await db.all(
      `SELECT e.id, e.employee_code, e.name, e.department, e.role, e.created_at
       FROM employees e
       LEFT JOIN attendance a ON a.employee_id = e.id AND a.date = $1
       WHERE a.id IS NULL OR a.check_in IS NULL
       ORDER BY e.id ASC`,
      [targetDate]
    );

    const corrections = fmtRows(
      await db.all(
        `SELECT c.*, e.name AS employee_name, e.employee_code, e.department
         FROM attendance_corrections c
         JOIN employees e ON c.employee_id = e.id
         ORDER BY c.created_at DESC, c.id DESC
         LIMIT 50`
      )
    );

    res.json({
      month,
      date: targetDate,
      records,
      notCheckedIn: notCheckedInRows.map(sanitizeEmployee),
      corrections,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/attendance/correct', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const employeeId = parseId(body.employee_id);
    if (!employeeId) {
      return res.status(400).json({ error: 'Valid employee_id is required' });
    }

    const emp = await db.get('SELECT * FROM employees WHERE id = $1', [
      employeeId,
    ]);
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    const date =
      typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
        ? body.date
        : new Date().toISOString().slice(0, 10);
    const status = body.status;
    if (!['Present', 'Absent', 'Late'].includes(status)) {
      return res
        .status(400)
        .json({ error: 'status must be Present, Absent, or Late' });
    }

    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason) {
      return res
        .status(400)
        .json({ error: 'Correction reason is required for audit compliance' });
    }

    const newCheckIn =
      status === 'Absent'
        ? null
        : typeof body.check_in === 'string' && /^\d{2}:\d{2}$/.test(body.check_in)
          ? body.check_in
          : null;
    const newCheckOut =
      status === 'Absent'
        ? null
        : typeof body.check_out === 'string' && /^\d{2}:\d{2}$/.test(body.check_out)
          ? body.check_out
          : null;
    const workingMinutes = computeWorkingMinutes(newCheckIn, newCheckOut);

    const result = await db.transaction(async (client) => {
      const existing = await db.get(
        'SELECT * FROM attendance WHERE employee_id = $1 AND date = $2',
        [employeeId, date],
        client
      );

      let attendanceId;
      if (existing) {
        await db.query(
          `UPDATE attendance
           SET status = $1, check_in = $2, check_out = $3, working_minutes = $4,
               verification_method = 'admin_correction', updated_at = CURRENT_TIMESTAMP
           WHERE id = $5`,
          [status, newCheckIn, newCheckOut, workingMinutes, existing.id],
          client
        );
        attendanceId = existing.id;
      } else {
        const ins = await db.get(
          `INSERT INTO attendance (employee_id, date, status, check_in, check_out, working_minutes, verification_method, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'admin_correction', CURRENT_TIMESTAMP)
           RETURNING id`,
          [employeeId, date, status, newCheckIn, newCheckOut, workingMinutes],
          client
        );
        attendanceId = ins.id;
      }

      const corrIns = await db.get(
        `INSERT INTO attendance_corrections (
           attendance_id, employee_id, date,
           previous_status, new_status,
           previous_check_in, new_check_in,
           previous_check_out, new_check_out,
           reason, corrected_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id`,
        [
          attendanceId,
          employeeId,
          date,
          existing ? existing.status : null,
          status,
          existing ? existing.check_in : null,
          newCheckIn,
          existing ? existing.check_out : null,
          newCheckOut,
          reason,
          req.user.name,
        ],
        client
      );

      await logActivity(
        'Attendance',
        'ATTENDANCE_CORRECTED',
        `Corrected ${emp.name} (${date}) to ${status} — Reason: ${reason}`,
        client
      );

      const updatedRecord = await db.get(
        `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
         FROM attendance a
         JOIN employees e ON a.employee_id = e.id
         WHERE a.id = $1`,
        [attendanceId],
        client
      );

      const correction = await db.get(
        `SELECT c.*, e.name AS employee_name, e.employee_code, e.department
         FROM attendance_corrections c
         JOIN employees e ON c.employee_id = e.id
         WHERE c.id = $1`,
        [corrIns.id],
        client
      );

      return {
        attendance: fmtRow(updatedRecord),
        correction: fmtRow(correction),
      };
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/attendance/corrections', requireAdmin, async (req, res) => {
  try {
    const rows = await db.all(
      `SELECT c.*, e.name AS employee_name, e.employee_code, e.department
       FROM attendance_corrections c
       JOIN employees e ON c.employee_id = e.id
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT 100`
    );
    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// SETTINGS & HOLIDAY CONFIGURATION
// ==========================================

app.get('/api/settings', requireAuth, async (req, res) => {
  try {
    const holidays = fmtRows(
      await db.all('SELECT * FROM holidays ORDER BY date ASC')
    );
    res.json({
      allowed_check_in_time: await getSetting('allowed_check_in_time', '09:15'),
      weekly_holidays: await getWeeklyHolidays(),
      dead_stock_days: Number(await getSetting('dead_stock_days', '30')),
      abnormal_usage_multiplier: Number(
        await getSetting('abnormal_usage_multiplier', '2.0')
      ),
      default_lead_time_days: Number(
        await getSetting('default_lead_time_days', '5')
      ),
      holidays,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/settings', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const upsertSql = `
      INSERT INTO app_settings (key, value, updated_at)
      VALUES ($1, $2, CURRENT_TIMESTAMP)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
    `;

    if (body.allowed_check_in_time !== undefined) {
      if (!/^\d{2}:\d{2}$/.test(body.allowed_check_in_time)) {
        return res
          .status(400)
          .json({ error: 'allowed_check_in_time must be HH:MM' });
      }
      await db.query(upsertSql, ['allowed_check_in_time', body.allowed_check_in_time]);
    }

    if (body.dead_stock_days !== undefined) {
      const ds = Number(body.dead_stock_days);
      if (!Number.isInteger(ds) || ds < 1 || ds > 365) {
        return res
          .status(400)
          .json({ error: 'dead_stock_days must be an integer between 1 and 365' });
      }
      await db.query(upsertSql, ['dead_stock_days', String(ds)]);
    }

    if (body.abnormal_usage_multiplier !== undefined) {
      const mult = Number(body.abnormal_usage_multiplier);
      if (!Number.isFinite(mult) || mult < 1.2 || mult > 10) {
        return res.status(400).json({
          error: 'abnormal_usage_multiplier must be between 1.2 and 10',
        });
      }
      await db.query(upsertSql, ['abnormal_usage_multiplier', String(mult)]);
    }

    if (body.default_lead_time_days !== undefined) {
      const lt = Number(body.default_lead_time_days);
      if (!Number.isInteger(lt) || lt < 1 || lt > 90) {
        return res.status(400).json({
          error: 'default_lead_time_days must be between 1 and 90',
        });
      }
      await db.query(upsertSql, ['default_lead_time_days', String(lt)]);
    }

    if (body.weekly_holidays !== undefined) {
      if (
        !Array.isArray(body.weekly_holidays) ||
        body.weekly_holidays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)
      ) {
        return res.status(400).json({
          error: 'weekly_holidays must be an array of weekday integers (0-6)',
        });
      }
      await db.query(upsertSql, [
        'weekly_holidays',
        JSON.stringify(body.weekly_holidays),
      ]);
    }

    await logActivity(
      'Settings',
      'SETTINGS_UPDATED',
      `Updated operations settings by ${req.user.name}`
    );

    res.json({
      allowed_check_in_time: await getSetting('allowed_check_in_time', '09:15'),
      weekly_holidays: await getWeeklyHolidays(),
      dead_stock_days: Number(await getSetting('dead_stock_days', '30')),
      abnormal_usage_multiplier: Number(
        await getSetting('abnormal_usage_multiplier', '2.0')
      ),
      default_lead_time_days: Number(
        await getSetting('default_lead_time_days', '5')
      ),
      holidays: fmtRows(await db.all('SELECT * FROM holidays ORDER BY date ASC')),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/holidays', requireAuth, async (req, res) => {
  try {
    res.json(fmtRows(await db.all('SELECT * FROM holidays ORDER BY date ASC')));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/holidays', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const date = typeof body.date === 'string' ? body.date.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !name) {
      return res
        .status(400)
        .json({ error: 'Valid YYYY-MM-DD date and holiday name are required' });
    }

    const created = await db.get(
      'INSERT INTO holidays (date, name) VALUES ($1, $2) RETURNING *',
      [date, name]
    );
    await logActivity('Settings', 'HOLIDAY_ADDED', `Added holiday ${name} (${date})`);
    res.status(201).json(fmtRow(created));
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Holiday already exists for this date' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/holidays/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid holiday ID' });

    const existing = await db.get('SELECT * FROM holidays WHERE id = $1', [id]);
    if (!existing) return res.status(404).json({ error: 'Holiday not found' });

    await db.query('DELETE FROM holidays WHERE id = $1', [id]);
    await logActivity(
      'Settings',
      'HOLIDAY_DELETED',
      `Removed holiday ${existing.name} (${existing.date})`
    );
    res.json({ deleted: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// SUPPLIERS & SHIPMENTS
// ==========================================

app.get('/api/suppliers', requireAdmin, async (req, res) => {
  try {
    const rows = await db.all('SELECT * FROM suppliers ORDER BY id ASC');
    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/suppliers', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'name is required' });

    const contact = typeof body.contact === 'string' ? body.contact.trim() : null;
    const phone = typeof body.phone === 'string' ? body.phone.trim() : null;

    const created = await db.get(
      'INSERT INTO suppliers (name, contact, phone) VALUES ($1, $2, $3) RETURNING *',
      [name, contact, phone]
    );
    await logActivity('Supply Chain', 'SUPPLIER_ADDED', `Added supplier ${name}`);
    res.status(201).json(fmtRow(created));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/shipments', requireAdmin, async (req, res) => {
  try {
    const rows = await db.all(
      `SELECT sh.*, s.name AS supplier_name, p.name AS product_name, p.sku AS product_sku
       FROM shipments sh
       LEFT JOIN suppliers s ON sh.supplier_id = s.id
       LEFT JOIN products p ON sh.product_id = p.id
       ORDER BY sh.created_at DESC, sh.id DESC`
    );
    res.json(fmtRows(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/shipments', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const supplierId = parseId(body.supplier_id);
    const productId = parseId(body.product_id);
    const quantity = Number(body.quantity);

    if (!supplierId || !productId) {
      return res
        .status(400)
        .json({ error: 'Valid supplier_id and product_id are required' });
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return res
        .status(400)
        .json({ error: 'quantity must be a positive integer' });
    }

    const supplier = await db.get('SELECT * FROM suppliers WHERE id = $1', [
      supplierId,
    ]);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    const product = await db.get('SELECT * FROM products WHERE id = $1', [
      productId,
    ]);
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const status =
      typeof body.status === 'string' && body.status.trim()
        ? body.status.trim()
        : 'Ordered';
    const expectedDate =
      typeof body.expected_date === 'string' && body.expected_date.trim()
        ? body.expected_date.trim()
        : null;

    const created = await db.transaction(async (client) => {
      const inserted = await db.get(
        `INSERT INTO shipments (supplier_id, product_id, quantity, status, expected_date)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [supplierId, productId, quantity, status, expectedDate],
        client
      );

      await logActivity(
        'Supply Chain',
        'SHIPMENT_CREATED',
        `Ordered ${quantity}x ${product.name} from ${supplier.name} (${status})`,
        client
      );

      if (status === 'Delivered') {
        await applyStock(
          productId,
          'IN',
          quantity,
          `Shipment #${inserted.id} delivered`,
          client
        );
      }

      return db.get(
        `SELECT sh.*, s.name AS supplier_name, p.name AS product_name, p.sku AS product_sku
         FROM shipments sh
         LEFT JOIN suppliers s ON sh.supplier_id = s.id
         LEFT JOIN products p ON sh.product_id = p.id
         WHERE sh.id = $1`,
        [inserted.id],
        client
      );
    });

    res.status(201).json(fmtRow(created));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.patch('/api/shipments/:id/status', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid shipment ID' });

    const existing = await db.get('SELECT * FROM shipments WHERE id = $1', [id]);
    if (!existing) return res.status(404).json({ error: 'Shipment not found' });

    const body = req.body || {};
    const status = typeof body.status === 'string' ? body.status.trim() : '';
    if (!['Ordered', 'In Transit', 'Delivered'].includes(status)) {
      return res
        .status(400)
        .json({ error: 'status must be Ordered, In Transit, or Delivered' });
    }

    const updated = await db.transaction(async (client) => {
      await db.query(
        'UPDATE shipments SET status = $1 WHERE id = $2',
        [status, id],
        client
      );

      const product = await db.get(
        'SELECT * FROM products WHERE id = $1',
        [existing.product_id],
        client
      );

      await logActivity(
        'Supply Chain',
        'SHIPMENT_UPDATED',
        `Shipment #${id} (${product ? product.name : 'Product'}) status changed from ${existing.status} to ${status}`,
        client
      );

      if (existing.status !== 'Delivered' && status === 'Delivered') {
        await applyStock(
          existing.product_id,
          'IN',
          existing.quantity,
          `Shipment #${id} delivered`,
          client
        );
      }

      return db.get(
        `SELECT sh.*, s.name AS supplier_name, p.name AS product_name, p.sku AS product_sku
         FROM shipments sh
         LEFT JOIN suppliers s ON sh.supplier_id = s.id
         LEFT JOIN products p ON sh.product_id = p.id
         WHERE sh.id = $1`,
        [id],
        client
      );
    });

    res.json(fmtRow(updated));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ==========================================
// DASHBOARD SUMMARY (ROLE-AWARE)
// ==========================================

app.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const currentMonth = today.slice(0, 7);

    if (req.user.role === 'employee') {
      const emp = req.user.employee_id
        ? await db.get(
            'SELECT id, employee_code, name, department, role, created_at FROM employees WHERE id = $1',
            [req.user.employee_id]
          )
        : null;

      const myAttendanceToday = emp
        ? fmtRow(
            await db.get(
              'SELECT * FROM attendance WHERE employee_id = $1 AND date = $2',
              [emp.id, today]
            )
          )
        : null;

      const myMonthly = emp
        ? await buildMonthlyAttendanceReport(currentMonth, emp.id)
        : null;

      const alertsRow = await db.get(
        "SELECT COUNT(*) AS count FROM alerts WHERE status = 'ACTIVE'"
      );

      return res.json({
        role: 'employee',
        employeeProfile: sanitizeEmployee(emp),
        myAttendanceToday,
        myMonthlySummary: myMonthly ? myMonthly.summary : null,
        myRecentAttendance: myMonthly ? myMonthly.history.slice(0, 7) : [],
        activeAlerts: Number(alertsRow?.count || 0),
      });
    }

    const productRows = await db.all(
      'SELECT category, quantity, unit_price, reorder_threshold FROM products'
    );
    const totalProducts = productRows.length;
    const totalStockUnits = productRows.reduce(
      (s, p) => s + Number(p.quantity || 0),
      0
    );
    const inventoryValue = productRows.reduce(
      (s, p) => s + Number(p.quantity || 0) * Number(p.unit_price || 0),
      0
    );
    const lowStockCount = productRows.filter(
      (p) => Number(p.quantity || 0) <= Number(p.reorder_threshold || 0)
    ).length;

    const activeAlertsRow = await db.get(
      "SELECT COUNT(*) AS count FROM alerts WHERE status = 'ACTIVE'"
    );
    const customersRow = await db.get(
      'SELECT COUNT(*) AS count FROM customers'
    );
    const employeesRow = await db.get(
      'SELECT COUNT(*) AS count FROM employees'
    );
    const todayAttRows = await db.all(
      'SELECT status FROM attendance WHERE date = $1',
      [today]
    );
    const presentCount = todayAttRows.filter((r) => r.status === 'Present').length;
    const lateCount = todayAttRows.filter((r) => r.status === 'Late').length;
    const absentCount = todayAttRows.filter((r) => r.status === 'Absent').length;
    const presentToday = presentCount + lateCount;

    const pendingShipmentsRow = await db.get(
      "SELECT COUNT(*) AS count FROM shipments WHERE status != 'Delivered'"
    );

    const recentTransactions = fmtRows(
      await db.all(
        `SELECT t.*, p.name AS product_name, p.sku AS product_sku
         FROM stock_transactions t
         JOIN products p ON t.product_id = p.id
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT 5`
      )
    );

    const recentAlerts = fmtRows(
      await db.all(
        `SELECT a.*, p.name AS product_name, p.sku AS product_sku
         FROM alerts a
         LEFT JOIN products p ON a.product_id = p.id
         WHERE a.status = 'ACTIVE'
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT 5`
      )
    );

    const categoryMap = new Map();
    for (const p of productRows) {
      const cat = p.category || 'Uncategorized';
      categoryMap.set(cat, (categoryMap.get(cat) || 0) + Number(p.quantity || 0));
    }
    const stockByCategory = Array.from(categoryMap.entries())
      .map(([category, quantity]) => ({ category, quantity }))
      .sort((a, b) => b.quantity - a.quantity);

    const cutoffDateStr = addDaysISO(today, -6);
    const cutoffTs = new Date(`${cutoffDateStr}T00:00:00.000Z`);
    const recentAllTx = fmtRows(
      await db.all(
        'SELECT type, quantity, created_at FROM stock_transactions WHERE created_at >= $1',
        [cutoffTs]
      )
    );
    const dailyMap = new Map();
    for (const tx of recentAllTx) {
      const d = tx.created_at.slice(0, 10);
      const cur = dailyMap.get(d) || { in: 0, out: 0 };
      if (tx.type === 'IN') cur.in += Number(tx.quantity || 0);
      else cur.out += Number(tx.quantity || 0);
      dailyMap.set(d, cur);
    }
    const transactionsByDay = [];
    for (let i = 6; i >= 0; i -= 1) {
      const d = addDaysISO(today, -i);
      const entry = dailyMap.get(d) || { in: 0, out: 0 };
      transactionsByDay.push({ date: d, in: entry.in, out: entry.out });
    }

    res.json({
      role: 'admin',
      totalProducts,
      totalStockUnits,
      inventoryValue: Math.round(inventoryValue * 100) / 100,
      lowStockCount,
      activeAlerts: Number(activeAlertsRow?.count || 0),
      totalCustomers: Number(customersRow?.count || 0),
      totalEmployees: Number(employeesRow?.count || 0),
      presentToday,
      attendanceToday: {
        present: presentCount,
        late: lateCount,
        absent: absentCount,
      },
      pendingShipments: Number(pendingShipmentsRow?.count || 0),
      recentTransactions,
      recentAlerts,
      stockByCategory,
      transactionsByDay,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.use((err, req, res, next) => {
  if (!err) return next();
  const status = err.statusCode || (err.message?.includes('CORS') ? 403 : 500);
  return res.status(status).json({ error: err.message || 'Internal server error' });
});

module.exports = app;
