const crypto = require('node:crypto');
const express = require('express');
const cors = require('cors');
const db = require('./db');

const app = express();
const PORT = Number(process.env.PORT) || 4001;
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
      // Allow server-to-server calls, curl, health checks, and hardware webhooks (no Origin header)
      if (!origin || allowedOrigins.has(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin ${origin} not allowed by CORS`));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);
app.use(express.json({ limit: '1mb' }));

// Helper functions
function logActivity(moduleName, action, details) {
  db.prepare(
    'INSERT INTO activity_log (module, action, details) VALUES (?, ?, ?)'
  ).run(moduleName, action, details);
}

function formatProduct(product) {
  if (!product) return null;
  return {
    ...product,
    low_stock: product.quantity <= product.reorder_threshold,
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

function getSetting(key, fallback) {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(key);
  return row ? row.value : fallback;
}

function getWeeklyHolidays() {
  try {
    const parsed = JSON.parse(getSetting('weekly_holidays', '[0]'));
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

function verifyToken(token) {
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
    const user = db
      .prepare(
        'SELECT id, employee_id, email, employee_code, name, role, created_at FROM users WHERE id = ?'
      )
      .get(payload.uid);
    return user || null;
  } catch {
    return null;
  }
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const user = verifyToken(token);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  req.user = user;
  return next();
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

function sanitizeEmployee(row) {
  if (!row) return null;
  return {
    id: row.id,
    employee_code: row.employee_code,
    name: row.name,
    department: row.department,
    role: row.role,
    created_at: row.created_at,
    today_status: row.today_status || null,
    today_check_in: row.today_check_in || null,
    today_check_out: row.today_check_out || null,
    today_working_minutes: row.today_working_minutes || 0,
  };
}

// ==========================================
// SMART STOCK GUARDIAN PREDICTIVE ENGINE
// ==========================================

function addDaysISO(dateStr, days) {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function daysBetweenISO(startStr, endStr) {
  const a = new Date(startStr.length === 10 ? `${startStr}T00:00:00Z` : startStr.replace(' ', 'T') + (startStr.includes('Z') ? '' : 'Z'));
  const b = new Date(endStr.length === 10 ? `${endStr}T00:00:00Z` : endStr.replace(' ', 'T') + (endStr.includes('Z') ? '' : 'Z'));
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return 0;
  return Math.max(0, Math.floor((b.getTime() - a.getTime()) / 86400000));
}

function computeInventoryIntelligence(overrideDeadDays = null) {
  const deadStockDays =
    overrideDeadDays !== null
      ? Number(overrideDeadDays)
      : Number(getSetting('dead_stock_days', '30')) || 30;
  const abnormalMultiplier =
    Number(getSetting('abnormal_usage_multiplier', '2.0')) || 2.0;
  const defaultLeadTime =
    Number(getSetting('default_lead_time_days', '5')) || 5;

  const today = new Date().toISOString().slice(0, 10);
  const nowIso = new Date().toISOString();
  const window30Start = addDaysISO(today, -29);
  const recent3Start = addDaysISO(today, -2);

  const products = db.prepare('SELECT * FROM products ORDER BY id ASC').all();
  const allOutTx = db
    .prepare(
      `SELECT id, product_id, quantity, note, created_at
       FROM stock_transactions
       WHERE type = 'OUT'
       ORDER BY created_at DESC, id DESC`
    )
    .all();

  const items = products.map((p) => {
    const productOuts = allOutTx.filter((t) => t.product_id === p.id);
    const outs30 = productOuts.filter((t) => t.created_at.slice(0, 10) >= window30Start);
    const outsRecent3 = productOuts.filter((t) => t.created_at.slice(0, 10) >= recent3Start);
    const outsBaselineOlder = outs30.filter((t) => t.created_at.slice(0, 10) < recent3Start);

    const totalOut30 = outs30.reduce((s, t) => s + Number(t.quantity || 0), 0);
    const recent3Total = outsRecent3.reduce((s, t) => s + Number(t.quantity || 0), 0);

    let windowDays = 1;
    if (outs30.length > 0) {
      const earliest30 = outs30[outs30.length - 1].created_at.slice(0, 10);
      windowDays = Math.max(1, daysBetweenISO(earliest30, today) + 1);
    }

    let usageSource = 'INSUFFICIENT_DATA';
    let avgDailyUsage = 0;
    let calculationNote = 'No historical OUT transactions or configured estimate available.';

    if (outs30.length > 0) {
      usageSource = 'ACTUAL_TRANSACTIONS';
      avgDailyUsage = Number((totalOut30 / windowDays).toFixed(2));
      calculationNote = `Actual: ${totalOut30} units dispatched across ${outs30.length} OUT tx over ${windowDays} day(s) = ${avgDailyUsage}/day.`;
    } else if (Number(p.estimated_daily_usage) > 0) {
      usageSource = 'CONFIGURED_ESTIMATE';
      avgDailyUsage = Number(Number(p.estimated_daily_usage).toFixed(2));
      calculationNote = `Configured estimate: ${avgDailyUsage} units/day (0 actual OUT transactions in last 30 days).`;
    }

    const leadTimeDays = Number(p.lead_time_days) > 0 ? Number(p.lead_time_days) : defaultLeadTime;
    const safetyStock =
      p.safety_stock !== null && p.safety_stock !== undefined
        ? Number(p.safety_stock)
        : avgDailyUsage > 0
          ? Math.ceil(avgDailyUsage * 2)
          : Math.max(1, Math.ceil(p.reorder_threshold * 0.5));

    const daysUntilStockOut =
      avgDailyUsage > 0 ? Number((p.quantity / avgDailyUsage).toFixed(1)) : null;
    const estimatedStockOutDate =
      daysUntilStockOut !== null
        ? addDaysISO(today, Math.floor(p.quantity / avgDailyUsage))
        : null;

    const reorderPoint = Math.max(
      p.reorder_threshold,
      Math.ceil(avgDailyUsage * leadTimeDays + safetyStock)
    );

    const suggestedReorderQty =
      avgDailyUsage > 0
        ? Math.max(0, Math.ceil(avgDailyUsage * (leadTimeDays + 14) + safetyStock - p.quantity))
        : Math.max(0, p.reorder_threshold * 2 - p.quantity);

    let whenToReorder = 'Monitor (insufficient usage data)';
    let reorderDate = null;
    if (p.quantity <= reorderPoint) {
      whenToReorder = 'Reorder immediately';
      reorderDate = today;
    } else if (avgDailyUsage > 0) {
      const daysToReorder = Math.max(
        0,
        Math.floor((p.quantity - reorderPoint) / avgDailyUsage)
      );
      reorderDate = addDaysISO(today, daysToReorder);
      whenToReorder = `In ${daysToReorder} day(s) (${reorderDate})`;
    }

    let urgency = 'LOW';
    if (
      p.quantity === 0 ||
      (daysUntilStockOut !== null && daysUntilStockOut <= leadTimeDays)
    ) {
      urgency = 'CRITICAL';
    } else if (
      p.quantity <= p.reorder_threshold ||
      (daysUntilStockOut !== null && daysUntilStockOut <= leadTimeDays * 2)
    ) {
      urgency = 'HIGH';
    } else if (p.quantity <= reorderPoint) {
      urgency = 'MEDIUM';
    }

    const lastOut = productOuts[0] || null;
    const daysSinceLastOut = lastOut
      ? daysBetweenISO(lastOut.created_at, nowIso)
      : daysBetweenISO(p.created_at, nowIso);
    const isDeadStock =
      p.quantity > 0 && (!lastOut || daysSinceLastOut >= deadStockDays);

    // Abnormal usage detection: compare recent 3 days vs historical baseline (or large single-batch spike)
    const recentDailyRate = Number((recent3Total / 3).toFixed(2));
    let baselineAvg = avgDailyUsage;
    if (outsBaselineOlder.length > 0) {
      const olderTotal = outsBaselineOlder.reduce((s, t) => s + Number(t.quantity || 0), 0);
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
      const priorBalance = p.quantity + Number(latestSpike.quantity);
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
      unit_price: p.unit_price,
      currentStock: p.quantity,
      reorderThreshold: p.reorder_threshold,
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

// ==========================================
// EXTERNAL BIOMETRIC MACHINE INGESTION ENGINE
// ==========================================

function parseBiometricTimestamp(rawTs) {
  if (typeof rawTs !== 'string' || !rawTs.trim()) return null;
  const s = rawTs.trim();
  const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  if (isoMatch) {
    return { date: isoMatch[1], time: isoMatch[2], normalized: `${isoMatch[1]} ${isoMatch[2]}` };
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

function ingestBiometricEvent(payload, options = {}) {
  const source = options.source || 'machine_api';
  const isDemo = options.isDemo ? 1 : 0;

  const deviceId = typeof payload.device_id === 'string' ? payload.device_id.trim() : '';
  const empCodeRaw =
    typeof payload.employee_code === 'string'
      ? payload.employee_code.trim()
      : typeof payload.employee_id === 'string'
        ? payload.employee_id.trim()
        : '';
  const empIdNum = Number.isInteger(Number(payload.employee_id)) && Number(payload.employee_id) > 0
    ? Number(payload.employee_id)
    : null;
  const externalEventId =
    typeof payload.event_id === 'string' && payload.event_id.trim()
      ? payload.event_id.trim()
      : typeof payload.external_event_id === 'string' && payload.external_event_id.trim()
        ? payload.external_event_id.trim()
        : null;
  const eventType = normalizeDeviceEventType(payload.event_type);
  const parsedTs = parseBiometricTimestamp(
    payload.event_timestamp || payload.timestamp
  );

  const device = deviceId
    ? db.prepare('SELECT * FROM biometric_devices WHERE device_id = ?').get(deviceId)
    : null;

  if (!device) {
    const msg = `Unknown or unregistered biometric device_id: "${deviceId || 'missing'}"`;
    db.prepare(
      `INSERT INTO biometric_events (
         external_event_id, device_id, employee_code, event_timestamp, event_type,
         resolved_action, source, is_demo, status, error_message, raw_payload
       ) VALUES (?, ?, ?, ?, ?, 'FAILED', ?, ?, 'FAILED', ?, ?)`
    ).run(
      externalEventId,
      deviceId || 'UNKNOWN',
      empCodeRaw || String(empIdNum || 'UNKNOWN'),
      payload.event_timestamp || new Date().toISOString(),
      eventType,
      source,
      isDemo,
      msg,
      JSON.stringify(payload)
    );
    throw httpError(400, msg);
  }

  if (!parsedTs) {
    const msg = 'Invalid or missing event_timestamp (expected ISO or YYYY-MM-DD HH:MM)';
    db.prepare('UPDATE biometric_devices SET last_error = ? WHERE id = ?').run(msg, device.id);
    db.prepare(
      `INSERT INTO biometric_events (
         external_event_id, device_id, employee_code, event_timestamp, event_type,
         resolved_action, source, is_demo, status, error_message, raw_payload
       ) VALUES (?, ?, ?, ?, ?, 'FAILED', ?, ?, 'FAILED', ?, ?)`
    ).run(
      externalEventId,
      device.device_id,
      empCodeRaw || String(empIdNum || 'UNKNOWN'),
      String(payload.event_timestamp || ''),
      eventType,
      source,
      isDemo,
      msg,
      JSON.stringify(payload)
    );
    throw httpError(400, msg);
  }

  const employee = empIdNum
    ? db.prepare('SELECT * FROM employees WHERE id = ?').get(empIdNum)
    : empCodeRaw
      ? db
          .prepare('SELECT * FROM employees WHERE LOWER(employee_code) = LOWER(?)')
          .get(empCodeRaw)
      : null;

  if (!employee) {
    const msg = `Employee not found for identifier "${empCodeRaw || empIdNum || 'missing'}"`;
    db.prepare('UPDATE biometric_devices SET last_error = ? WHERE id = ?').run(msg, device.id);
    db.prepare(
      `INSERT INTO biometric_events (
         external_event_id, device_id, employee_code, event_timestamp, event_type,
         resolved_action, source, is_demo, status, error_message, raw_payload
       ) VALUES (?, ?, ?, ?, ?, 'FAILED', ?, ?, 'FAILED', ?, ?)`
    ).run(
      externalEventId,
      device.device_id,
      empCodeRaw || String(empIdNum || 'UNKNOWN'),
      parsedTs.normalized,
      eventType,
      source,
      isDemo,
      msg,
      JSON.stringify(payload)
    );
    throw httpError(404, msg);
  }

  // Deduplication by unique external_event_id or composite dedup_key
  const dedupKey = `${device.device_id}|${employee.employee_code}|${parsedTs.normalized}|${eventType}`;
  if (externalEventId) {
    const dupById = db
      .prepare('SELECT id FROM biometric_events WHERE external_event_id = ?')
      .get(externalEventId);
    if (dupById) {
      throw httpError(409, `Duplicate event ignored (event_id: ${externalEventId})`);
    }
  }
  const dupByKey = db
    .prepare('SELECT id FROM biometric_events WHERE dedup_key = ?')
    .get(dedupKey);
  if (dupByKey) {
    throw httpError(
      409,
      `Duplicate biometric event ignored for ${employee.employee_code} at ${parsedTs.normalized}`
    );
  }

  const processTx = db.transaction(() => {
    const existing = db
      .prepare('SELECT * FROM attendance WHERE employee_id = ? AND date = ?')
      .get(employee.id, parsedTs.date);

    let resolvedAction = eventType;
    if (eventType === 'SCAN') {
      if (!existing || !existing.check_in) {
        resolvedAction = 'CHECK_IN';
      } else {
        const inMins = toMinutes(existing.check_in);
        const scanMins = toMinutes(parsedTs.time);
        if (inMins !== null && scanMins !== null && Math.abs(scanMins - inMins) <= 2) {
          throw httpError(
            409,
            `Duplicate rapid gate scan ignored within 2 minutes of check-in (${existing.check_in})`
          );
        }
        resolvedAction = 'CHECK_OUT';
      }
    }

    const methodTag = isDemo ? 'demo_terminal' : source;
    const allowedTime = getSetting('allowed_check_in_time', '09:15');

    if (resolvedAction === 'CHECK_IN') {
      if (existing && existing.check_in) {
        throw httpError(
          400,
          `${employee.name} is already checked in on ${parsedTs.date} at ${existing.check_in}`
        );
      }
      const attStatus = parsedTs.time > allowedTime ? 'Late' : 'Present';
      db.prepare(
        `INSERT INTO attendance (
           employee_id, date, status, check_in, verification_method, updated_at
         ) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(employee_id, date) DO UPDATE SET
           status = excluded.status,
           check_in = excluded.check_in,
           verification_method = excluded.verification_method,
           updated_at = CURRENT_TIMESTAMP`
      ).run(employee.id, parsedTs.date, attStatus, parsedTs.time, methodTag);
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
      const workingMinutes = computeWorkingMinutes(existing.check_in, parsedTs.time);
      db.prepare(
        `UPDATE attendance
         SET check_out = ?, working_minutes = ?, verification_method = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(parsedTs.time, workingMinutes, methodTag, existing.id);
    }

    const evtInfo = db
      .prepare(
        `INSERT INTO biometric_events (
           external_event_id, dedup_key, device_id, employee_id, employee_code,
           event_timestamp, event_type, resolved_action, source, is_demo, status, raw_payload
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PROCESSED', ?)`
      )
      .run(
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
        JSON.stringify(payload)
      );

    db.prepare(
      `UPDATE biometric_devices
       SET last_sync_at = CURRENT_TIMESTAMP,
           last_event_at = CURRENT_TIMESTAMP,
           last_error = NULL
       WHERE id = ?`
    ).run(device.id);

    const attendance = db
      .prepare(
        `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
         FROM attendance a
         JOIN employees e ON a.employee_id = e.id
         WHERE a.employee_id = ? AND a.date = ?`
      )
      .get(employee.id, parsedTs.date);

    const eventRow = db
      .prepare('SELECT * FROM biometric_events WHERE id = ?')
      .get(evtInfo.lastInsertRowid);

    logActivity(
      isDemo ? 'Biometric (Demo)' : 'Biometric Machine',
      resolvedAction,
      `${isDemo ? '[DEMO] ' : ''}${employee.name} (${employee.employee_code}) ${resolvedAction} via ${device.device_id} at ${parsedTs.normalized}`
    );

    return {
      event: eventRow,
      attendance,
      employee: sanitizeEmployee(employee),
      resolvedAction,
      isDemo: Boolean(isDemo),
    };
  });

  return processTx();
}

// Inventory helpers
function checkLowStock(productId) {
  const product = db
    .prepare('SELECT * FROM products WHERE id = ?')
    .get(productId);
  if (!product) return;

  const activeAlert = db
    .prepare(
      "SELECT * FROM alerts WHERE product_id = ? AND type = 'LOW_STOCK' AND status = 'ACTIVE'"
    )
    .get(productId);

  if (product.quantity <= product.reorder_threshold) {
    if (!activeAlert) {
      const severity = product.quantity === 0 ? 'CRITICAL' : 'WARNING';
      const message = `Low stock: ${product.name} has ${product.quantity} units (threshold ${product.reorder_threshold})`;
      db.prepare(
        "INSERT INTO alerts (product_id, type, severity, message, status) VALUES (?, 'LOW_STOCK', ?, ?, 'ACTIVE')"
      ).run(productId, severity, message);
      logActivity('Alerts', 'LOW_STOCK_ALERT', message);
    }
  } else if (activeAlert) {
    db.prepare(
      "UPDATE alerts SET status = 'RESOLVED', resolved_at = CURRENT_TIMESTAMP WHERE product_id = ? AND type = 'LOW_STOCK' AND status = 'ACTIVE'"
    ).run(productId);
    logActivity(
      'Alerts',
      'ALERT_RESOLVED',
      `Resolved low stock alert for ${product.name} (quantity ${product.quantity} > threshold ${product.reorder_threshold})`
    );
  }
}

const applyStock = db.transaction((productId, type, qty, note) => {
  if (!['IN', 'OUT'].includes(type)) {
    throw httpError(400, 'Invalid stock transaction type');
  }

  const quantity = Number(qty);
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw httpError(400, 'quantity must be a positive integer');
  }

  const current = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
  if (!current) {
    throw httpError(404, 'Product not found');
  }

  if (type === 'OUT' && quantity > current.quantity) {
    throw httpError(400, 'Insufficient stock');
  }

  const newBalance =
    type === 'IN' ? current.quantity + quantity : current.quantity - quantity;
  const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null;

  db.prepare(
    'UPDATE products SET quantity = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
  ).run(newBalance, productId);

  const txInfo = db
    .prepare(
      `INSERT INTO stock_transactions (product_id, type, quantity, balance_after, note)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(productId, type, quantity, newBalance, cleanNote);

  logActivity(
    'Inventory',
    type === 'IN' ? 'STOCK_IN' : 'STOCK_OUT',
    `Stock ${type} ${type === 'IN' ? '+' : '-'}${quantity} for ${current.name} (balance ${newBalance})${
      cleanNote ? `: ${cleanNote}` : ''
    }`
  );

  checkLowStock(productId);

  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
  const transaction = db
    .prepare('SELECT * FROM stock_transactions WHERE id = ?')
    .get(txInfo.lastInsertRowid);
  const alerts = db
    .prepare(
      "SELECT * FROM alerts WHERE product_id = ? AND status = 'ACTIVE' ORDER BY created_at DESC, id DESC"
    )
    .all(productId);

  return { product: formatProduct(product), transaction, alerts };
});

// Monthly analytics calculator
function buildMonthlyAttendanceReport(monthStr, employeeFilterId = null) {
  const targetMonth =
    typeof monthStr === 'string' && /^\d{4}-\d{2}$/.test(monthStr)
      ? monthStr
      : new Date().toISOString().slice(0, 7);

  const [yearNum, monthNum] = targetMonth.split('-').map(Number);
  const daysInMonth = new Date(yearNum, monthNum, 0).getDate();
  const todayStr = new Date().toISOString().slice(0, 10);
  const weeklyHolidays = getWeeklyHolidays();

  const holidayRows = db
    .prepare('SELECT * FROM holidays WHERE date LIKE ?')
    .all(`${targetMonth}-%`);
  const holidayMap = new Map(holidayRows.map((h) => [h.date, h.name]));

  const employeesQuery = employeeFilterId
    ? db
        .prepare(
          'SELECT id, employee_code, name, department, role, face_registered, face_registered_at, face_registered_by, created_at FROM employees WHERE id = ? ORDER BY id ASC'
        )
        .all(employeeFilterId)
    : db
        .prepare(
          'SELECT id, employee_code, name, department, role, face_registered, face_registered_at, face_registered_by, created_at FROM employees ORDER BY id ASC'
        )
        .all();

  const attendanceRows = employeeFilterId
    ? db
        .prepare(
          `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
           FROM attendance a
           JOIN employees e ON a.employee_id = e.id
           WHERE a.date LIKE ? AND a.employee_id = ?
           ORDER BY a.date DESC, e.id ASC`
        )
        .all(`${targetMonth}-%`, employeeFilterId)
    : db
        .prepare(
          `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
           FROM attendance a
           JOIN employees e ON a.employee_id = e.id
           WHERE a.date LIKE ?
           ORDER BY a.date DESC, e.id ASC`
        )
        .all(`${targetMonth}-%`);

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
        ? Math.min(100, Math.round((attendedDays / effectiveDenominator) * 1000) / 10)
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
      face_registered: Boolean(emp.face_registered),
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

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', port: PORT });
});

app.post('/api/auth/login', (req, res) => {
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

    const user = db
      .prepare(
        'SELECT * FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(employee_code) = LOWER(?)'
      )
      .get(identifier, identifier);

    if (!user || !db.verifyPassword(password, user.password_hash)) {
      return res
        .status(401)
        .json({ error: 'Invalid credentials. Please check your ID and password.' });
    }

    const token = signToken(user, rememberMe);
    logActivity(
      'Auth',
      'USER_LOGIN',
      `${user.name} (${user.role}) signed in`
    );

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

app.post('/api/auth/logout', requireAuth, (req, res) => {
  logActivity('Auth', 'USER_LOGOUT', `${req.user.name} signed out`);
  res.json({ ok: true });
});

app.post('/api/auth/forgot-password', (req, res) => {
  const body = req.body || {};
  const identifier =
    typeof body.identifier === 'string' ? body.identifier.trim() : '';
  if (!identifier) {
    return res
      .status(400)
      .json({ error: 'Please enter your Email or Employee ID first' });
  }
  logActivity(
    'Auth',
    'PASSWORD_RESET_REQUESTED',
    `Password reset requested for ${identifier} (prototype notice)`
  );
  res.json({
    ok: true,
    message:
      'Prototype notice: Contact your Operations Administrator to reset credentials or use the seeded demo accounts.',
  });
});

// ==========================================
// PRODUCTS & INVENTORY ROUTES
// ==========================================

app.get('/api/products', requireAuth, (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM products ORDER BY id ASC').all();
    res.json(rows.map(formatProduct));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/products/:id', requireAuth, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!product) return res.status(404).json({ error: 'Product not found' });

    res.json(formatProduct(product));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/products', requireAdmin, (req, res) => {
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

    const createProduct = db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO products (sku, name, category, unit_price, quantity, reorder_threshold)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(sku, name, category, unitPrice, quantity, reorderThreshold);

      const productId = Number(info.lastInsertRowid);

      if (quantity > 0) {
        db.prepare(
          `INSERT INTO stock_transactions (product_id, type, quantity, balance_after, note)
           VALUES (?, 'IN', ?, ?, ?)`
        ).run(productId, quantity, quantity, 'Initial stock');
      }

      logActivity(
        'Inventory',
        'PRODUCT_ADDED',
        `Added product ${name} (${sku}) with quantity ${quantity}`
      );
      checkLowStock(productId);

      return db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
    });

    res.status(201).json(formatProduct(createProduct()));
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(400).json({ error: 'SKU already exists' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/products/:id', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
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
        : existing.unit_price;
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      return res
        .status(400)
        .json({ error: 'unit_price must be a non-negative number' });
    }

    const reorderThreshold =
      body.reorder_threshold !== undefined
        ? Number(body.reorder_threshold)
        : existing.reorder_threshold;
    if (!Number.isInteger(reorderThreshold) || reorderThreshold < 0) {
      return res
        .status(400)
        .json({ error: 'reorder_threshold must be a non-negative integer' });
    }

    const leadTimeDays =
      body.lead_time_days !== undefined
        ? Number(body.lead_time_days)
        : existing.lead_time_days || 5;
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

    const updateProduct = db.transaction(() => {
      db.prepare(
        `UPDATE products
         SET name = ?, category = ?, unit_price = ?, reorder_threshold = ?,
             lead_time_days = ?, safety_stock = ?, estimated_daily_usage = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(
        name,
        category,
        unitPrice,
        reorderThreshold,
        leadTimeDays,
        safetyStock,
        estimatedDailyUsage,
        id
      );

      logActivity('Inventory', 'PRODUCT_UPDATED', `Updated product ${name} (#${id})`);
      checkLowStock(id);

      return db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    });

    res.json(formatProduct(updateProduct()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Smart Stock Guardian — Predictive Inventory Intelligence
app.get('/api/inventory/intelligence', requireAdmin, (req, res) => {
  try {
    const deadDays = req.query.dead_days ? Number(req.query.dead_days) : null;
    if (deadDays !== null && (!Number.isInteger(deadDays) || deadDays < 1)) {
      return res.status(400).json({ error: 'dead_days must be a positive integer' });
    }
    res.json(computeInventoryIntelligence(deadDays));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/products/:id', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const removeProduct = db.transaction(() => {
      db.prepare('DELETE FROM products WHERE id = ?').run(id);
      logActivity(
        'Inventory',
        'PRODUCT_DELETED',
        `Deleted product ${existing.name} (${existing.sku})`
      );
    });

    removeProduct();
    res.json({ deleted: true, id });
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
      return res
        .status(400)
        .json({ error: 'Cannot delete product referenced by shipments' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/products/:id/stock-in', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const body = req.body || {};
    res.json(applyStock(id, 'IN', body.quantity, body.note));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post('/api/products/:id/stock-out', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const body = req.body || {};
    res.json(applyStock(id, 'OUT', body.quantity, body.note));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.get('/api/transactions', requireAuth, (req, res) => {
  try {
    const productIdParam = req.query.product_id;
    let rows;

    if (productIdParam !== undefined && productIdParam !== '') {
      const productId = parseId(productIdParam);
      if (!productId) {
        return res.status(400).json({ error: 'Invalid product_id' });
      }
      rows = db
        .prepare(
          `SELECT t.*, p.name AS product_name, p.sku AS product_sku
           FROM stock_transactions t
           JOIN products p ON t.product_id = p.id
           WHERE t.product_id = ?
           ORDER BY t.created_at DESC, t.id DESC
           LIMIT 100`
        )
        .all(productId);
    } else {
      rows = db
        .prepare(
          `SELECT t.*, p.name AS product_name, p.sku AS product_sku
           FROM stock_transactions t
           JOIN products p ON t.product_id = p.id
           ORDER BY t.created_at DESC, t.id DESC
           LIMIT 100`
        )
        .all();
    }

    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/alerts', requireAuth, (req, res) => {
  try {
    const status = req.query.status;
    const rows = status
      ? db
          .prepare(
            `SELECT a.*, p.name AS product_name, p.sku AS product_sku
             FROM alerts a
             LEFT JOIN products p ON a.product_id = p.id
             WHERE a.status = ?
             ORDER BY a.created_at DESC, a.id DESC`
          )
          .all(status)
      : db
          .prepare(
            `SELECT a.*, p.name AS product_name, p.sku AS product_sku
             FROM alerts a
             LEFT JOIN products p ON a.product_id = p.id
             ORDER BY a.created_at DESC, a.id DESC`
          )
          .all();

    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/alerts/:id/resolve', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid alert ID' });

    const alert = db.prepare('SELECT * FROM alerts WHERE id = ?').get(id);
    if (!alert) return res.status(404).json({ error: 'Alert not found' });

    db.prepare(
      "UPDATE alerts SET status = 'RESOLVED', resolved_at = CURRENT_TIMESTAMP WHERE id = ?"
    ).run(id);

    logActivity(
      'Alerts',
      'ALERT_RESOLVED',
      `Manually resolved alert #${id}: ${alert.message}`
    );

    const updated = db
      .prepare(
        `SELECT a.*, p.name AS product_name, p.sku AS product_sku
         FROM alerts a
         LEFT JOIN products p ON a.product_id = p.id
         WHERE a.id = ?`
      )
      .get(id);

    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/activity', requireAuth, (req, res) => {
  try {
    const moduleFilter = req.query.module;
    const rows = moduleFilter
      ? db
          .prepare(
            'SELECT * FROM activity_log WHERE module = ? ORDER BY created_at DESC, id DESC LIMIT 100'
          )
          .all(moduleFilter)
      : db
          .prepare(
            'SELECT * FROM activity_log ORDER BY created_at DESC, id DESC LIMIT 100'
          )
          .all();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// CUSTOMERS (CRM)
// ==========================================

app.get('/api/customers', requireAdmin, (req, res) => {
  try {
    const status = req.query.status;
    const rows = status
      ? db
          .prepare('SELECT * FROM customers WHERE status = ? ORDER BY id DESC')
          .all(status)
      : db.prepare('SELECT * FROM customers ORDER BY id DESC').all();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/customers', requireAdmin, (req, res) => {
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

    const info = db
      .prepare(
        'INSERT INTO customers (name, company, email, phone, status) VALUES (?, ?, ?, ?, ?)'
      )
      .run(name, company, email, phone, status);

    const created = db
      .prepare('SELECT * FROM customers WHERE id = ?')
      .get(info.lastInsertRowid);
    logActivity(
      'CRM',
      'CUSTOMER_ADDED',
      `Added customer ${name}${company ? ` (${company})` : ''}`
    );
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/customers/:id', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid customer ID' });

    const existing = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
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

    db.prepare(
      'UPDATE customers SET name = ?, company = ?, email = ?, phone = ?, status = ? WHERE id = ?'
    ).run(name, company, email, phone, status, id);

    const updated = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    logActivity(
      'CRM',
      'CUSTOMER_UPDATED',
      `Updated customer ${name} (#${id}, status: ${status})`
    );
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/customers/:id', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid customer ID' });

    const existing = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Customer not found' });

    db.prepare('DELETE FROM customers WHERE id = ?').run(id);
    logActivity('CRM', 'CUSTOMER_DELETED', `Deleted customer ${existing.name}`);
    res.json({ deleted: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// EMPLOYEES, FACE RECOGNITION & ATTENDANCE
// ==========================================

app.get('/api/employees', requireAuth, (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const rows = db
      .prepare(
        `SELECT e.id, e.employee_code, e.name, e.department, e.role,
                e.face_registered, e.face_registered_at, e.face_registered_by, e.created_at,
                a.status AS today_status, a.check_in AS today_check_in,
                a.check_out AS today_check_out, a.working_minutes AS today_working_minutes
         FROM employees e
         LEFT JOIN attendance a ON a.employee_id = e.id AND a.date = ?
         ORDER BY e.id ASC`
      )
      .all(today);

    const list =
      req.user.role === 'employee' && req.user.employee_id
        ? rows.filter((r) => r.id === req.user.employee_id)
        : rows;

    res.json(list.map(sanitizeEmployee));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/employees', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'name is required' });

    const department =
      typeof body.department === 'string' ? body.department.trim() : null;
    const role = typeof body.role === 'string' ? body.role.trim() : null;

    const info = db
      .prepare(
        'INSERT INTO employees (name, department, role) VALUES (?, ?, ?)'
      )
      .run(name, department, role);

    const newId = Number(info.lastInsertRowid);
    const code =
      typeof body.employee_code === 'string' && body.employee_code.trim()
        ? body.employee_code.trim()
        : `EMP-${String(newId).padStart(3, '0')}`;

    db.prepare('UPDATE employees SET employee_code = ? WHERE id = ?').run(
      code,
      newId
    );

    const created = db
      .prepare(
        'SELECT id, employee_code, name, department, role, face_registered, face_registered_at, face_registered_by, created_at FROM employees WHERE id = ?'
      )
      .get(newId);

    logActivity(
      'Attendance',
      'EMPLOYEE_ADDED',
      `Added employee ${name} (${code})${role ? ` - ${role}` : ''}`
    );
    res.status(201).json(sanitizeEmployee(created));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/employees/:id', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid employee ID' });

    const existing = db.prepare('SELECT * FROM employees WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Employee not found' });

    db.prepare('DELETE FROM employees WHERE id = ?').run(id);
    logActivity(
      'Attendance',
      'EMPLOYEE_DELETED',
      `Deleted employee ${existing.name}`
    );
    res.json({ deleted: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// EXTERNAL FACE BIOMETRIC MACHINE INTEGRATION
// ==========================================

app.get('/api/biometric/devices', requireAuth, (req, res) => {
  try {
    const rows = db
      .prepare('SELECT * FROM biometric_devices ORDER BY id ASC')
      .all();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/biometric/devices', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const deviceId = typeof body.device_id === 'string' ? body.device_id.trim() : '';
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
    const pairingRule =
      ['first_in_last_out', 'explicit_only'].includes(body.pairing_rule)
        ? body.pairing_rule
        : 'first_in_last_out';
    const connectionStatus =
      typeof body.connection_status === 'string' && body.connection_status.trim()
        ? body.connection_status.trim()
        : apiEndpoint
          ? 'Configured'
          : 'Demo Mode';

    const info = db
      .prepare(
        `INSERT INTO biometric_devices (
           device_id, device_name, location, connection_mode, api_endpoint, pairing_rule, connection_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        deviceId,
        deviceName,
        location,
        connectionMode,
        apiEndpoint,
        pairingRule,
        connectionStatus
      );

    const created = db
      .prepare('SELECT * FROM biometric_devices WHERE id = ?')
      .get(info.lastInsertRowid);
    logActivity(
      'Biometric Machine',
      'DEVICE_ADDED',
      `Registered terminal ${deviceName} (${deviceId})`
    );
    res.status(201).json(created);
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(400).json({ error: 'device_id already exists' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/biometric/devices/:id', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid device ID' });

    const existing = db
      .prepare('SELECT * FROM biometric_devices WHERE id = ?')
      .get(id);
    if (!existing) return res.status(404).json({ error: 'Device not found' });

    const body = req.body || {};
    const deviceName =
      body.device_name !== undefined && typeof body.device_name === 'string' && body.device_name.trim()
        ? body.device_name.trim()
        : existing.device_name;
    const location =
      body.location !== undefined
        ? typeof body.location === 'string'
          ? body.location.trim()
          : null
        : existing.location;
    const connectionMode =
      body.connection_mode !== undefined && typeof body.connection_mode === 'string'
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
      body.connection_status !== undefined && typeof body.connection_status === 'string'
        ? body.connection_status.trim()
        : existing.connection_status;

    db.prepare(
      `UPDATE biometric_devices
       SET device_name = ?, location = ?, connection_mode = ?, api_endpoint = ?,
           pairing_rule = ?, connection_status = ?
       WHERE id = ?`
    ).run(
      deviceName,
      location,
      connectionMode,
      apiEndpoint,
      pairingRule,
      connectionStatus,
      id
    );

    const updated = db
      .prepare('SELECT * FROM biometric_devices WHERE id = ?')
      .get(id);
    logActivity(
      'Biometric Machine',
      'DEVICE_UPDATED',
      `Updated terminal ${updated.device_name} (${updated.device_id})`
    );
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Scheduled/Manual Polling Sync (never invents fake hardware success)
app.post('/api/biometric/devices/:id/sync', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid device ID' });

    const device = db
      .prepare('SELECT * FROM biometric_devices WHERE id = ?')
      .get(id);
    if (!device) return res.status(404).json({ error: 'Device not found' });

    if (!device.api_endpoint) {
      const msg =
        'No physical device API endpoint configured. In Demo Mode, use Event Simulator, Webhook/API ingestion, or CSV Import.';
      db.prepare(
        'UPDATE biometric_devices SET last_sync_at = CURRENT_TIMESTAMP, last_error = ? WHERE id = ?'
      ).run(msg, device.id);
      return res.status(400).json({ error: msg, deviceId: device.device_id });
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const response = await fetch(device.api_endpoint, { signal: controller.signal });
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
          ingestBiometricEvent(
            { ...evt, device_id: evt.device_id || device.device_id },
            { source: 'scheduled_sync', isDemo: false }
          );
          processed += 1;
        } catch (err) {
          if (err.statusCode === 409) duplicates += 1;
          else failed += 1;
        }
      }
      db.prepare(
        "UPDATE biometric_devices SET connection_status = 'Connected', last_sync_at = CURRENT_TIMESTAMP, last_error = NULL WHERE id = ?"
      ).run(device.id);
      res.json({ ok: true, processed, duplicates, failed });
    } catch (err) {
      const msg = `Hardware sync unreachable (${err.message})`;
      db.prepare(
        "UPDATE biometric_devices SET connection_status = 'Sync Error', last_sync_at = CURRENT_TIMESTAMP, last_error = ? WHERE id = ?"
      ).run(msg, device.id);
      logActivity('Biometric Machine', 'SYNC_FAILED', `${device.device_id}: ${msg}`);
      res.status(502).json({ error: msg });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Machine API Ingestion (single event or { events: [...] } batch)
app.post('/api/biometric/events', requireAuth, (req, res) => {
  try {
    const body = req.body || {};
    if (Array.isArray(body.events)) {
      const results = [];
      let processed = 0;
      let duplicates = 0;
      let failed = 0;
      for (const evt of body.events) {
        try {
          const out = ingestBiometricEvent(evt, {
            source: 'machine_api',
            isDemo: Boolean(evt.is_demo),
          });
          processed += 1;
          results.push({ ok: true, ...out });
        } catch (err) {
          if (err.statusCode === 409) duplicates += 1;
          else failed += 1;
          results.push({ ok: false, error: err.message, status: err.statusCode || 400 });
        }
      }
      return res.json({ processed, duplicates, failed, results });
    }

    const result = ingestBiometricEvent(body, {
      source: 'machine_api',
      isDemo: Boolean(body.is_demo),
    });
    res.status(201).json(result);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Webhook endpoint for external terminal push notifications
app.post('/api/biometric/webhook', (req, res) => {
  try {
    const body = req.body || {};
    const result = ingestBiometricEvent(body, {
      source: 'webhook',
      isDemo: false,
    });
    res.status(201).json(result);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// CSV Import Fallback
app.post('/api/biometric/import-csv', requireAdmin, (req, res) => {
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
        results.push({ line: i + 1, ok: false, error: 'Expected at least 3 columns: employee_code,device_id,event_timestamp' });
        continue;
      }
      const [employee_code, device_id, event_timestamp, event_type, event_id] = cols;
      try {
        const out = ingestBiometricEvent(
          { employee_code, device_id, event_timestamp, event_type, event_id },
          { source: 'csv_import', isDemo: false }
        );
        processed += 1;
        results.push({ line: i + 1, ok: true, resolvedAction: out.resolvedAction, employee: out.employee.employee_code });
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

// Clearly-labelled DEMO MODE simulator using the same ingestion service
app.post('/api/biometric/demo/simulate', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const result = ingestBiometricEvent(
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

// Live incoming events & sync failure log
app.get('/api/biometric/events', requireAuth, (req, res) => {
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
      sql += ' AND be.employee_id = ?';
      params.push(req.user.employee_id);
    }
    if (statusFilter) {
      sql += ' AND be.status = ?';
      params.push(statusFilter);
    }
    sql += ' ORDER BY be.id DESC LIMIT ?';
    params.push(limit);

    const rows = db.prepare(sql).all(...params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual Admin Fallback Check-In / Check-Out (no website webcam)
app.post('/api/attendance/check-in', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const empId = parseId(body.employee_id);
    if (!empId) return res.status(400).json({ error: 'Valid employee_id is required' });

    const empRow = db.prepare('SELECT * FROM employees WHERE id = ?').get(empId);
    if (!empRow) return res.status(404).json({ error: 'Employee not found' });

    const targetDate =
      typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
        ? body.date
        : new Date().toISOString().slice(0, 10);
    const checkInTime =
      typeof body.check_in === 'string' && /^\d{2}:\d{2}$/.test(body.check_in)
        ? body.check_in
        : nowTimeHHMM();

    const existing = db
      .prepare('SELECT * FROM attendance WHERE employee_id = ? AND date = ?')
      .get(empRow.id, targetDate);

    if (existing && existing.check_in) {
      return res.status(400).json({
        error: `${empRow.name} is already checked in on ${targetDate} at ${existing.check_in}`,
      });
    }

    const allowedTime = getSetting('allowed_check_in_time', '09:15');
    const status = checkInTime > allowedTime ? 'Late' : 'Present';

    db.prepare(
      `INSERT INTO attendance (employee_id, date, status, check_in, verification_method, updated_at)
       VALUES (?, ?, ?, ?, 'manual', CURRENT_TIMESTAMP)
       ON CONFLICT(employee_id, date) DO UPDATE SET
         status = excluded.status,
         check_in = excluded.check_in,
         verification_method = 'manual',
         updated_at = CURRENT_TIMESTAMP`
    ).run(empRow.id, targetDate, status, checkInTime);

    const record = db
      .prepare(
        `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
         FROM attendance a
         JOIN employees e ON a.employee_id = e.id
         WHERE a.employee_id = ? AND a.date = ?`
      )
      .get(empRow.id, targetDate);

    logActivity(
      'Attendance',
      'MANUAL_CHECK_IN',
      `${empRow.name} (${empRow.employee_code}) manual check-in at ${checkInTime} [${status}]`
    );

    res.json({
      message: `${empRow.name} checked in (${status}) at ${checkInTime}`,
      attendance: record,
      employee: sanitizeEmployee(empRow),
      status,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/attendance/check-out', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const empId = parseId(body.employee_id);
    if (!empId) return res.status(400).json({ error: 'Valid employee_id is required' });

    const empRow = db.prepare('SELECT * FROM employees WHERE id = ?').get(empId);
    if (!empRow) return res.status(404).json({ error: 'Employee not found' });

    const targetDate =
      typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
        ? body.date
        : new Date().toISOString().slice(0, 10);
    const checkOutTime =
      typeof body.check_out === 'string' && /^\d{2}:\d{2}$/.test(body.check_out)
        ? body.check_out
        : nowTimeHHMM();

    const existing = db
      .prepare('SELECT * FROM attendance WHERE employee_id = ? AND date = ?')
      .get(empRow.id, targetDate);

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
    db.prepare(
      `UPDATE attendance
       SET check_out = ?, working_minutes = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(checkOutTime, workingMinutes, existing.id);

    const record = db
      .prepare(
        `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
         FROM attendance a
         JOIN employees e ON a.employee_id = e.id
         WHERE a.id = ?`
      )
      .get(existing.id);

    logActivity(
      'Attendance',
      'MANUAL_CHECK_OUT',
      `${empRow.name} (${empRow.employee_code}) manual check-out at ${checkOutTime} (${workingMinutes} mins)`
    );

    res.json({
      message: `${empRow.name} checked out at ${checkOutTime} (${workingMinutes} mins)`,
      attendance: record,
      employee: sanitizeEmployee(empRow),
      working_minutes: workingMinutes,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Existing daily attendance endpoints (protected)
app.get('/api/attendance', requireAuth, (req, res) => {
  try {
    const targetDate = req.query.date || new Date().toISOString().slice(0, 10);
    const rows =
      req.user.role === 'employee' && req.user.employee_id
        ? db
            .prepare(
              `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
               FROM attendance a
               JOIN employees e ON a.employee_id = e.id
               WHERE a.date = ? AND a.employee_id = ?
               ORDER BY e.id ASC`
            )
            .all(targetDate, req.user.employee_id)
        : db
            .prepare(
              `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
               FROM attendance a
               JOIN employees e ON a.employee_id = e.id
               WHERE a.date = ?
               ORDER BY e.id ASC`
            )
            .all(targetDate);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/attendance', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const employeeId = parseId(body.employee_id);
    if (!employeeId) {
      return res.status(400).json({ error: 'Valid employee_id is required' });
    }

    const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(employeeId);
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

    db.prepare(
      `INSERT INTO attendance (employee_id, date, status, check_in, verification_method, updated_at)
       VALUES (?, ?, ?, ?, 'manual', CURRENT_TIMESTAMP)
       ON CONFLICT(employee_id, date) DO UPDATE SET
         status = excluded.status,
         check_in = excluded.check_in,
         verification_method = 'manual',
         updated_at = CURRENT_TIMESTAMP`
    ).run(employeeId, date, status, checkIn);

    const record = db
      .prepare(
        `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
         FROM attendance a
         JOIN employees e ON a.employee_id = e.id
         WHERE a.employee_id = ? AND a.date = ?`
      )
      .get(employeeId, date);

    logActivity(
      'Attendance',
      'ATTENDANCE_MARKED',
      `Marked ${emp.name} as ${status} on ${date}`
    );
    res.json(record);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Monthly attendance summary & employee history
app.get('/api/attendance/monthly', requireAuth, (req, res) => {
  try {
    const requestedEmpId = req.query.employee_id
      ? parseId(req.query.employee_id)
      : null;
    const scopedEmpId =
      req.user.role === 'employee' && req.user.employee_id
        ? req.user.employee_id
        : requestedEmpId;

    const report = buildMonthlyAttendanceReport(req.query.month, scopedEmpId);
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/attendance/history', requireAuth, (req, res) => {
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
      sql += ' AND a.employee_id = ?';
      params.push(empId);
    }
    if (month) {
      sql += ' AND a.date LIKE ?';
      params.push(`${month}-%`);
    }
    sql += ' ORDER BY a.date DESC, a.id DESC LIMIT 200';

    const rows = db.prepare(sql).all(...params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin attendance overview, filtering & corrections
app.get('/api/attendance/admin', requireAdmin, (req, res) => {
  try {
    const month =
      typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month)
        ? req.query.month
        : new Date().toISOString().slice(0, 7);
    const department =
      typeof req.query.department === 'string' ? req.query.department.trim() : '';
    const search =
      typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
    const targetDate =
      typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
        ? req.query.date
        : new Date().toISOString().slice(0, 10);

    let sql = `
      SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
      FROM attendance a
      JOIN employees e ON a.employee_id = e.id
      WHERE a.date LIKE ?
    `;
    const params = [`${month}-%`];

    if (department && department !== 'ALL') {
      sql += ' AND e.department = ?';
      params.push(department);
    }
    if (search) {
      sql +=
        ' AND (LOWER(e.name) LIKE ? OR LOWER(e.employee_code) LIKE ? OR CAST(e.id AS TEXT) = ?)';
      params.push(`%${search}%`, `%${search}%`, search);
    }
    sql += ' ORDER BY a.date DESC, e.id ASC';

    const records = db.prepare(sql).all(...params);

    const notCheckedInRows = db
      .prepare(
        `SELECT e.id, e.employee_code, e.name, e.department, e.role,
                e.face_registered, e.face_registered_at, e.face_registered_by, e.created_at
         FROM employees e
         LEFT JOIN attendance a ON a.employee_id = e.id AND a.date = ?
         WHERE a.id IS NULL OR a.check_in IS NULL
         ORDER BY e.id ASC`
      )
      .all(targetDate);

    const corrections = db
      .prepare(
        `SELECT c.*, e.name AS employee_name, e.employee_code, e.department
         FROM attendance_corrections c
         JOIN employees e ON c.employee_id = e.id
         ORDER BY c.created_at DESC, c.id DESC
         LIMIT 50`
      )
      .all();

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

app.post('/api/attendance/correct', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const employeeId = parseId(body.employee_id);
    if (!employeeId) {
      return res.status(400).json({ error: 'Valid employee_id is required' });
    }

    const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(employeeId);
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

    const applyCorrectionTx = db.transaction(() => {
      const existing = db
        .prepare('SELECT * FROM attendance WHERE employee_id = ? AND date = ?')
        .get(employeeId, date);

      let attendanceId;
      if (existing) {
        db.prepare(
          `UPDATE attendance
           SET status = ?, check_in = ?, check_out = ?, working_minutes = ?,
               verification_method = 'admin_correction', updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(status, newCheckIn, newCheckOut, workingMinutes, existing.id);
        attendanceId = existing.id;
      } else {
        const info = db
          .prepare(
            `INSERT INTO attendance (employee_id, date, status, check_in, check_out, working_minutes, verification_method, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'admin_correction', CURRENT_TIMESTAMP)`
          )
          .run(employeeId, date, status, newCheckIn, newCheckOut, workingMinutes);
        attendanceId = Number(info.lastInsertRowid);
      }

      const corrInfo = db
        .prepare(
          `INSERT INTO attendance_corrections (
             attendance_id, employee_id, date,
             previous_status, new_status,
             previous_check_in, new_check_in,
             previous_check_out, new_check_out,
             reason, corrected_by
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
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
          req.user.name
        );

      logActivity(
        'Attendance',
        'ATTENDANCE_CORRECTED',
        `Corrected ${emp.name} (${date}) to ${status} — Reason: ${reason}`
      );

      const updatedRecord = db
        .prepare(
          `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
           FROM attendance a
           JOIN employees e ON a.employee_id = e.id
           WHERE a.id = ?`
        )
        .get(attendanceId);

      const correction = db
        .prepare(
          `SELECT c.*, e.name AS employee_name, e.employee_code, e.department
           FROM attendance_corrections c
           JOIN employees e ON c.employee_id = e.id
           WHERE c.id = ?`
        )
        .get(corrInfo.lastInsertRowid);

      return { attendance: updatedRecord, correction };
    });

    res.json(applyCorrectionTx());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/attendance/corrections', requireAdmin, (req, res) => {
  try {
    const rows = db
      .prepare(
        `SELECT c.*, e.name AS employee_name, e.employee_code, e.department
         FROM attendance_corrections c
         JOIN employees e ON c.employee_id = e.id
         ORDER BY c.created_at DESC, c.id DESC
         LIMIT 100`
      )
      .all();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// SETTINGS & HOLIDAY CONFIGURATION
// ==========================================

app.get('/api/settings', requireAuth, (req, res) => {
  try {
    const holidays = db
      .prepare('SELECT * FROM holidays ORDER BY date ASC')
      .all();
    res.json({
      allowed_check_in_time: getSetting('allowed_check_in_time', '09:15'),
      weekly_holidays: getWeeklyHolidays(),
      dead_stock_days: Number(getSetting('dead_stock_days', '30')),
      abnormal_usage_multiplier: Number(getSetting('abnormal_usage_multiplier', '2.0')),
      default_lead_time_days: Number(getSetting('default_lead_time_days', '5')),
      holidays,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/settings', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const upsert = db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
    );

    if (body.allowed_check_in_time !== undefined) {
      if (!/^\d{2}:\d{2}$/.test(body.allowed_check_in_time)) {
        return res
          .status(400)
          .json({ error: 'allowed_check_in_time must be HH:MM' });
      }
      upsert.run('allowed_check_in_time', body.allowed_check_in_time);
    }

    if (body.dead_stock_days !== undefined) {
      const ds = Number(body.dead_stock_days);
      if (!Number.isInteger(ds) || ds < 1 || ds > 365) {
        return res
          .status(400)
          .json({ error: 'dead_stock_days must be an integer between 1 and 365' });
      }
      upsert.run('dead_stock_days', String(ds));
    }

    if (body.abnormal_usage_multiplier !== undefined) {
      const mult = Number(body.abnormal_usage_multiplier);
      if (!Number.isFinite(mult) || mult < 1.2 || mult > 10) {
        return res.status(400).json({
          error: 'abnormal_usage_multiplier must be between 1.2 and 10',
        });
      }
      upsert.run('abnormal_usage_multiplier', String(mult));
    }

    if (body.default_lead_time_days !== undefined) {
      const lt = Number(body.default_lead_time_days);
      if (!Number.isInteger(lt) || lt < 1 || lt > 90) {
        return res.status(400).json({
          error: 'default_lead_time_days must be between 1 and 90',
        });
      }
      upsert.run('default_lead_time_days', String(lt));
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
      upsert.run('weekly_holidays', JSON.stringify(body.weekly_holidays));
    }

    logActivity(
      'Settings',
      'SETTINGS_UPDATED',
      `Updated operations settings by ${req.user.name}`
    );

    res.json({
      allowed_check_in_time: getSetting('allowed_check_in_time', '09:15'),
      weekly_holidays: getWeeklyHolidays(),
      dead_stock_days: Number(getSetting('dead_stock_days', '30')),
      abnormal_usage_multiplier: Number(getSetting('abnormal_usage_multiplier', '2.0')),
      default_lead_time_days: Number(getSetting('default_lead_time_days', '5')),
      holidays: db.prepare('SELECT * FROM holidays ORDER BY date ASC').all(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/holidays', requireAuth, (req, res) => {
  try {
    res.json(db.prepare('SELECT * FROM holidays ORDER BY date ASC').all());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/holidays', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const date = typeof body.date === 'string' ? body.date.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !name) {
      return res
        .status(400)
        .json({ error: 'Valid YYYY-MM-DD date and holiday name are required' });
    }

    const info = db
      .prepare('INSERT INTO holidays (date, name) VALUES (?, ?)')
      .run(date, name);
    const created = db
      .prepare('SELECT * FROM holidays WHERE id = ?')
      .get(info.lastInsertRowid);
    logActivity('Settings', 'HOLIDAY_ADDED', `Added holiday ${name} (${date})`);
    res.status(201).json(created);
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(400).json({ error: 'Holiday already exists for this date' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/holidays/:id', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid holiday ID' });

    const existing = db.prepare('SELECT * FROM holidays WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Holiday not found' });

    db.prepare('DELETE FROM holidays WHERE id = ?').run(id);
    logActivity(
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

app.get('/api/suppliers', requireAdmin, (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM suppliers ORDER BY id ASC').all();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/suppliers', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'name is required' });

    const contact = typeof body.contact === 'string' ? body.contact.trim() : null;
    const phone = typeof body.phone === 'string' ? body.phone.trim() : null;

    const info = db
      .prepare('INSERT INTO suppliers (name, contact, phone) VALUES (?, ?, ?)')
      .run(name, contact, phone);

    const created = db
      .prepare('SELECT * FROM suppliers WHERE id = ?')
      .get(info.lastInsertRowid);
    logActivity('Supply Chain', 'SUPPLIER_ADDED', `Added supplier ${name}`);
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/shipments', requireAdmin, (req, res) => {
  try {
    const rows = db
      .prepare(
        `SELECT sh.*, s.name AS supplier_name, p.name AS product_name, p.sku AS product_sku
         FROM shipments sh
         LEFT JOIN suppliers s ON sh.supplier_id = s.id
         LEFT JOIN products p ON sh.product_id = p.id
         ORDER BY sh.created_at DESC, sh.id DESC`
      )
      .all();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/shipments', requireAdmin, (req, res) => {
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

    const supplier = db
      .prepare('SELECT * FROM suppliers WHERE id = ?')
      .get(supplierId);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    const product = db
      .prepare('SELECT * FROM products WHERE id = ?')
      .get(productId);
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const status =
      typeof body.status === 'string' && body.status.trim()
        ? body.status.trim()
        : 'Ordered';
    const expectedDate =
      typeof body.expected_date === 'string' && body.expected_date.trim()
        ? body.expected_date.trim()
        : null;

    const createShipmentTx = db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO shipments (supplier_id, product_id, quantity, status, expected_date)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(supplierId, productId, quantity, status, expectedDate);

      const shipmentId = Number(info.lastInsertRowid);
      logActivity(
        'Supply Chain',
        'SHIPMENT_CREATED',
        `Ordered ${quantity}x ${product.name} from ${supplier.name} (${status})`
      );

      if (status === 'Delivered') {
        applyStock(
          productId,
          'IN',
          quantity,
          `Shipment #${shipmentId} delivered`
        );
      }

      return db
        .prepare(
          `SELECT sh.*, s.name AS supplier_name, p.name AS product_name, p.sku AS product_sku
           FROM shipments sh
           LEFT JOIN suppliers s ON sh.supplier_id = s.id
           LEFT JOIN products p ON sh.product_id = p.id
           WHERE sh.id = ?`
        )
        .get(shipmentId);
    });

    res.status(201).json(createShipmentTx());
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.patch('/api/shipments/:id/status', requireAdmin, (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid shipment ID' });

    const existing = db.prepare('SELECT * FROM shipments WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Shipment not found' });

    const body = req.body || {};
    const status = typeof body.status === 'string' ? body.status.trim() : '';
    if (!['Ordered', 'In Transit', 'Delivered'].includes(status)) {
      return res
        .status(400)
        .json({ error: 'status must be Ordered, In Transit, or Delivered' });
    }

    const updateShipmentTx = db.transaction(() => {
      db.prepare('UPDATE shipments SET status = ? WHERE id = ?').run(status, id);

      const product = db
        .prepare('SELECT * FROM products WHERE id = ?')
        .get(existing.product_id);

      logActivity(
        'Supply Chain',
        'SHIPMENT_UPDATED',
        `Shipment #${id} (${product ? product.name : 'Product'}) status changed from ${existing.status} to ${status}`
      );

      if (existing.status !== 'Delivered' && status === 'Delivered') {
        applyStock(
          existing.product_id,
          'IN',
          existing.quantity,
          `Shipment #${id} delivered`
        );
      }

      return db
        .prepare(
          `SELECT sh.*, s.name AS supplier_name, p.name AS product_name, p.sku AS product_sku
           FROM shipments sh
           LEFT JOIN suppliers s ON sh.supplier_id = s.id
           LEFT JOIN products p ON sh.product_id = p.id
           WHERE sh.id = ?`
        )
        .get(id);
    });

    res.json(updateShipmentTx());
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ==========================================
// DASHBOARD SUMMARY (ROLE-AWARE)
// ==========================================

app.get('/api/dashboard', requireAuth, (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const currentMonth = today.slice(0, 7);

    if (req.user.role === 'employee') {
      const emp = req.user.employee_id
        ? db
            .prepare(
              'SELECT id, employee_code, name, department, role, face_registered, face_registered_at, face_registered_by, created_at FROM employees WHERE id = ?'
            )
            .get(req.user.employee_id)
        : null;

      const myAttendanceToday = emp
        ? db
            .prepare('SELECT * FROM attendance WHERE employee_id = ? AND date = ?')
            .get(emp.id, today)
        : null;

      const myMonthly = emp
        ? buildMonthlyAttendanceReport(currentMonth, emp.id)
        : null;

      const activeAlertsCount = db
        .prepare("SELECT COUNT(*) AS activeAlerts FROM alerts WHERE status = 'ACTIVE'")
        .get().activeAlerts;

      return res.json({
        role: 'employee',
        employeeProfile: sanitizeEmployee(emp),
        myAttendanceToday,
        myMonthlySummary: myMonthly ? myMonthly.summary : null,
        myRecentAttendance: myMonthly ? myMonthly.history.slice(0, 7) : [],
        activeAlerts: activeAlertsCount,
      });
    }

    const productStats = db
      .prepare(
        `SELECT
           COUNT(*) AS totalProducts,
           COALESCE(SUM(quantity), 0) AS totalStockUnits,
           COALESCE(SUM(quantity * unit_price), 0) AS inventoryValue,
           COALESCE(SUM(CASE WHEN quantity <= reorder_threshold THEN 1 ELSE 0 END), 0) AS lowStockCount
         FROM products`
      )
      .get();

    const { activeAlerts } = db
      .prepare("SELECT COUNT(*) AS activeAlerts FROM alerts WHERE status = 'ACTIVE'")
      .get();

    const { totalCustomers } = db
      .prepare('SELECT COUNT(*) AS totalCustomers FROM customers')
      .get();

    const { totalEmployees } = db
      .prepare('SELECT COUNT(*) AS totalEmployees FROM employees')
      .get();

    const attendanceCounts = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'Present' THEN 1 ELSE 0 END), 0) AS present,
           COALESCE(SUM(CASE WHEN status = 'Late' THEN 1 ELSE 0 END), 0) AS late,
           COALESCE(SUM(CASE WHEN status = 'Absent' THEN 1 ELSE 0 END), 0) AS absent
         FROM attendance
         WHERE date = ?`
      )
      .get(today);

    const presentToday = attendanceCounts.present + attendanceCounts.late;

    const { pendingShipments } = db
      .prepare(
        "SELECT COUNT(*) AS pendingShipments FROM shipments WHERE status != 'Delivered'"
      )
      .get();

    const recentTransactions = db
      .prepare(
        `SELECT t.*, p.name AS product_name, p.sku AS product_sku
         FROM stock_transactions t
         JOIN products p ON t.product_id = p.id
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT 5`
      )
      .all();

    const recentAlerts = db
      .prepare(
        `SELECT a.*, p.name AS product_name, p.sku AS product_sku
         FROM alerts a
         LEFT JOIN products p ON a.product_id = p.id
         WHERE a.status = 'ACTIVE'
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT 5`
      )
      .all();

    const stockByCategory = db
      .prepare(
        `SELECT COALESCE(category, 'Uncategorized') AS category, COALESCE(SUM(quantity), 0) AS quantity
         FROM products
         GROUP BY category
         ORDER BY quantity DESC`
      )
      .all();

    const rawDaily = db
      .prepare(
        `SELECT
           DATE(created_at) AS date,
           COALESCE(SUM(CASE WHEN type = 'IN' THEN quantity ELSE 0 END), 0) AS inQty,
           COALESCE(SUM(CASE WHEN type = 'OUT' THEN quantity ELSE 0 END), 0) AS outQty
         FROM stock_transactions
         WHERE DATE(created_at) >= DATE('now', '-6 days')
         GROUP BY DATE(created_at)
         ORDER BY date ASC`
      )
      .all();

    const dailyMap = new Map(
      rawDaily.map((r) => [r.date, { in: r.inQty, out: r.outQty }])
    );
    const transactionsByDay = [];
    for (let i = 6; i >= 0; i -= 1) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      const entry = dailyMap.get(d) || { in: 0, out: 0 };
      transactionsByDay.push({ date: d, in: entry.in, out: entry.out });
    }

    res.json({
      role: 'admin',
      totalProducts: productStats.totalProducts,
      totalStockUnits: productStats.totalStockUnits,
      inventoryValue: Math.round(productStats.inventoryValue * 100) / 100,
      lowStockCount: productStats.lowStockCount,
      activeAlerts,
      totalCustomers,
      totalEmployees,
      presentToday,
      attendanceToday: {
        present: attendanceCounts.present,
        late: attendanceCounts.late,
        absent: attendanceCounts.absent,
      },
      pendingShipments,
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

app.listen(PORT, (err) => {
  if (err) {
    console.error(`Failed to start server on port ${PORT}:`, err.message);
    process.exit(1);
  }
  console.log(`Operations backend running on http://localhost:${PORT}`);
});
