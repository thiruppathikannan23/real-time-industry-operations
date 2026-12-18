const crypto = require('node:crypto');
const express = require('express');
const cors = require('cors');
const db = require('./db');

const app = express();
const PORT = Number(process.env.PORT) || 4001;
const AUTH_SECRET =
  process.env.AUTH_SECRET || 'industrix-hackathon-signing-key-2026';

app.use(cors());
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

// Face biometric helpers (descriptors never exposed in public responses)
function validateDescriptor(desc) {
  return (
    Array.isArray(desc) &&
    desc.length === 128 &&
    desc.every((v) => typeof v === 'number' && Number.isFinite(v))
  );
}

function euclideanDistance(a, b) {
  let sum = 0;
  for (let i = 0; i < 128; i += 1) {
    const diff = a[i] - b[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

function sanitizeEmployee(row) {
  if (!row) return null;
  return {
    id: row.id,
    employee_code: row.employee_code,
    name: row.name,
    department: row.department,
    role: row.role,
    face_registered: Boolean(row.face_registered),
    face_registered_at: row.face_registered_at || null,
    face_registered_by: row.face_registered_by || null,
    created_at: row.created_at,
    today_status: row.today_status || null,
    today_check_in: row.today_check_in || null,
    today_check_out: row.today_check_out || null,
    today_working_minutes: row.today_working_minutes || 0,
  };
}

function findBestFaceMatch(descriptor, targetEmployeeId = null) {
  const threshold = Number(getSetting('face_match_threshold', '0.52')) || 0.52;
  const rows = targetEmployeeId
    ? db
        .prepare(
          'SELECT id, employee_code, name, department, role, face_registered, face_descriptor, face_registered_at, face_registered_by, created_at FROM employees WHERE id = ? AND face_registered = 1 AND face_descriptor IS NOT NULL'
        )
        .all(targetEmployeeId)
    : db
        .prepare(
          'SELECT id, employee_code, name, department, role, face_registered, face_descriptor, face_registered_at, face_registered_by, created_at FROM employees WHERE face_registered = 1 AND face_descriptor IS NOT NULL'
        )
        .all();

  if (rows.length === 0) {
    return {
      matched: false,
      employee: null,
      distance: null,
      confidence: 0,
      threshold,
      reason: 'No registered face templates found',
    };
  }

  let bestRow = null;
  let bestDist = Infinity;

  for (const row of rows) {
    try {
      const stored = JSON.parse(row.face_descriptor);
      if (!validateDescriptor(stored)) continue;
      const dist = euclideanDistance(descriptor, stored);
      if (dist < bestDist) {
        bestDist = dist;
        bestRow = row;
      }
    } catch {
      // ignore corrupted descriptor
    }
  }

  if (!bestRow || !Number.isFinite(bestDist)) {
    return {
      matched: false,
      employee: null,
      distance: null,
      confidence: 0,
      threshold,
      reason: 'No valid face template matched',
    };
  }

  const matched = bestDist <= threshold;
  const confidence = Math.max(
    0,
    Math.min(1, Number((1 - bestDist).toFixed(4)))
  );

  return {
    matched,
    employee: matched ? sanitizeEmployee(bestRow) : null,
    distance: Number(bestDist.toFixed(4)),
    confidence,
    threshold,
    reason: matched
      ? 'Face matched'
      : `Match confidence below threshold (distance ${bestDist.toFixed(3)} > ${threshold})`,
  };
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

    const updateProduct = db.transaction(() => {
      db.prepare(
        `UPDATE products
         SET name = ?, category = ?, unit_price = ?, reorder_threshold = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(name, category, unitPrice, reorderThreshold, id);

      logActivity('Inventory', 'PRODUCT_UPDATED', `Updated product ${name} (#${id})`);
      checkLowStock(id);

      return db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    });

    res.json(formatProduct(updateProduct()));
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

// Face registration (Admin only; never returns raw descriptor)
app.post('/api/face/register', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const employeeId = parseId(body.employee_id);
    if (!employeeId) {
      return res.status(400).json({ error: 'Valid employee_id is required' });
    }

    if (!validateDescriptor(body.descriptor)) {
      return res.status(400).json({
        error: 'Valid 128-dimension face descriptor is required',
      });
    }

    const emp = db
      .prepare('SELECT * FROM employees WHERE id = ?')
      .get(employeeId);
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    db.prepare(
      `UPDATE employees
       SET face_registered = 1,
           face_descriptor = ?,
           face_registered_at = CURRENT_TIMESTAMP,
           face_registered_by = ?
       WHERE id = ?`
    ).run(JSON.stringify(body.descriptor), req.user.name, employeeId);

    const updated = db
      .prepare(
        'SELECT id, employee_code, name, department, role, face_registered, face_registered_at, face_registered_by, created_at FROM employees WHERE id = ?'
      )
      .get(employeeId);

    logActivity(
      'Face Attendance',
      'FACE_REGISTERED',
      `Registered face template for ${emp.name} (${emp.employee_code}) by ${req.user.name}`
    );

    res.json({
      message: `Face registered for ${emp.name}`,
      employee: sanitizeEmployee(updated),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Face recognition verification
app.post('/api/face/verify', requireAuth, (req, res) => {
  try {
    const body = req.body || {};
    if (!validateDescriptor(body.descriptor)) {
      return res.status(400).json({
        error: 'Valid 128-dimension face descriptor is required',
      });
    }

    const scopedEmployeeId = body.employee_id
      ? parseId(body.employee_id)
      : req.user.role === 'employee' && req.user.employee_id
        ? req.user.employee_id
        : null;

    const result = findBestFaceMatch(body.descriptor, scopedEmployeeId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Check-In (face-verified or admin manual fallback)
app.post('/api/attendance/check-in', requireAuth, (req, res) => {
  try {
    const body = req.body || {};
    const method = body.method === 'manual' ? 'manual' : 'face';
    const targetDate =
      typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
        ? body.date
        : new Date().toISOString().slice(0, 10);
    const checkInTime =
      typeof body.check_in === 'string' && /^\d{2}:\d{2}$/.test(body.check_in)
        ? body.check_in
        : nowTimeHHMM();

    let employee = null;
    let confidence = null;

    if (method === 'face') {
      if (!validateDescriptor(body.descriptor)) {
        return res.status(400).json({
          error: 'Valid 128-dimension face descriptor is required for face check-in',
        });
      }
      const match = findBestFaceMatch(
        body.descriptor,
        body.employee_id ? parseId(body.employee_id) : null
      );
      if (!match.matched || !match.employee) {
        logActivity(
          'Face Attendance',
          'FACE_CHECKIN_FAILED',
          `Face recognition failed during check-in (${match.reason})`
        );
        return res.status(401).json({
          error: `Face recognition failed: ${match.reason}`,
          matched: false,
          distance: match.distance,
          confidence: match.confidence,
          threshold: match.threshold,
        });
      }
      if (
        req.user.role === 'employee' &&
        req.user.employee_id &&
        match.employee.id !== req.user.employee_id
      ) {
        return res.status(403).json({
          error: 'Recognized face does not match your signed-in employee account',
        });
      }
      employee = match.employee;
      confidence = match.confidence;
    } else {
      if (req.user.role !== 'admin') {
        return res
          .status(403)
          .json({ error: 'Only admins can use manual check-in fallback' });
      }
      const empId = parseId(body.employee_id);
      if (!empId) {
        return res.status(400).json({ error: 'Valid employee_id is required' });
      }
      const empRow = db
        .prepare(
          'SELECT id, employee_code, name, department, role, face_registered, face_registered_at, face_registered_by, created_at FROM employees WHERE id = ?'
        )
        .get(empId);
      if (!empRow) return res.status(404).json({ error: 'Employee not found' });
      employee = sanitizeEmployee(empRow);
    }

    const existing = db
      .prepare('SELECT * FROM attendance WHERE employee_id = ? AND date = ?')
      .get(employee.id, targetDate);

    if (existing && existing.check_in) {
      return res.status(400).json({
        error: `${employee.name} is already checked in on ${targetDate} at ${existing.check_in}`,
      });
    }

    const allowedTime = getSetting('allowed_check_in_time', '09:15');
    const status = checkInTime > allowedTime ? 'Late' : 'Present';

    db.prepare(
      `INSERT INTO attendance (employee_id, date, status, check_in, verification_method, confidence, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(employee_id, date) DO UPDATE SET
         status = excluded.status,
         check_in = excluded.check_in,
         verification_method = excluded.verification_method,
         confidence = excluded.confidence,
         updated_at = CURRENT_TIMESTAMP`
    ).run(employee.id, targetDate, status, checkInTime, method, confidence);

    const record = db
      .prepare(
        `SELECT a.*, e.name AS employee_name, e.employee_code, e.department, e.role
         FROM attendance a
         JOIN employees e ON a.employee_id = e.id
         WHERE a.employee_id = ? AND a.date = ?`
      )
      .get(employee.id, targetDate);

    logActivity(
      'Face Attendance',
      'CHECK_IN',
      `${employee.name} (${employee.employee_code}) checked in at ${checkInTime} [${status}, ${method}]`
    );

    res.json({
      message: `${employee.name} checked in (${status}) at ${checkInTime}`,
      attendance: record,
      employee,
      status,
      confidence,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Check-Out (face-verified or admin manual fallback)
app.post('/api/attendance/check-out', requireAuth, (req, res) => {
  try {
    const body = req.body || {};
    const method = body.method === 'manual' ? 'manual' : 'face';
    const targetDate =
      typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
        ? body.date
        : new Date().toISOString().slice(0, 10);
    const checkOutTime =
      typeof body.check_out === 'string' && /^\d{2}:\d{2}$/.test(body.check_out)
        ? body.check_out
        : nowTimeHHMM();

    let employee = null;
    let confidence = null;

    if (method === 'face') {
      if (!validateDescriptor(body.descriptor)) {
        return res.status(400).json({
          error: 'Valid 128-dimension face descriptor is required for face check-out',
        });
      }
      const match = findBestFaceMatch(
        body.descriptor,
        body.employee_id ? parseId(body.employee_id) : null
      );
      if (!match.matched || !match.employee) {
        logActivity(
          'Face Attendance',
          'FACE_CHECKOUT_FAILED',
          `Face recognition failed during check-out (${match.reason})`
        );
        return res.status(401).json({
          error: `Face recognition failed: ${match.reason}`,
          matched: false,
          distance: match.distance,
          confidence: match.confidence,
          threshold: match.threshold,
        });
      }
      if (
        req.user.role === 'employee' &&
        req.user.employee_id &&
        match.employee.id !== req.user.employee_id
      ) {
        return res.status(403).json({
          error: 'Recognized face does not match your signed-in employee account',
        });
      }
      employee = match.employee;
      confidence = match.confidence;
    } else {
      if (req.user.role !== 'admin') {
        return res
          .status(403)
          .json({ error: 'Only admins can use manual check-out fallback' });
      }
      const empId = parseId(body.employee_id);
      if (!empId) {
        return res.status(400).json({ error: 'Valid employee_id is required' });
      }
      const empRow = db
        .prepare(
          'SELECT id, employee_code, name, department, role, face_registered, face_registered_at, face_registered_by, created_at FROM employees WHERE id = ?'
        )
        .get(empId);
      if (!empRow) return res.status(404).json({ error: 'Employee not found' });
      employee = sanitizeEmployee(empRow);
    }

    const existing = db
      .prepare('SELECT * FROM attendance WHERE employee_id = ? AND date = ?')
      .get(employee.id, targetDate);

    if (!existing || !existing.check_in) {
      return res.status(400).json({
        error: `${employee.name} has not checked in on ${targetDate}`,
      });
    }

    if (existing.check_out) {
      return res.status(400).json({
        error: `${employee.name} already checked out on ${targetDate} at ${existing.check_out}`,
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
      'Face Attendance',
      'CHECK_OUT',
      `${employee.name} (${employee.employee_code}) checked out at ${checkOutTime} (${workingMinutes} mins worked)`
    );

    res.json({
      message: `${employee.name} checked out at ${checkOutTime} (${workingMinutes} mins)`,
      attendance: record,
      employee,
      working_minutes: workingMinutes,
      confidence,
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
      face_match_threshold: Number(getSetting('face_match_threshold', '0.52')),
      weekly_holidays: getWeeklyHolidays(),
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

    if (body.face_match_threshold !== undefined) {
      const th = Number(body.face_match_threshold);
      if (!Number.isFinite(th) || th < 0.25 || th > 0.85) {
        return res.status(400).json({
          error: 'face_match_threshold must be between 0.25 and 0.85',
        });
      }
      upsert.run('face_match_threshold', String(th));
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
      `Updated attendance & recognition settings by ${req.user.name}`
    );

    res.json({
      allowed_check_in_time: getSetting('allowed_check_in_time', '09:15'),
      face_match_threshold: Number(getSetting('face_match_threshold', '0.52')),
      weekly_holidays: getWeeklyHolidays(),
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

app.listen(PORT, (err) => {
  if (err) {
    console.error(`Failed to start server on port ${PORT}:`, err.message);
    process.exit(1);
  }
  console.log(`Operations backend running on http://localhost:${PORT}`);
});
