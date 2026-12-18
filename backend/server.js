const express = require('express');
const cors = require('cors');
const db = require('./db');

const app = express();
const PORT = Number(process.env.PORT) || 4001;

app.use(cors());
app.use(express.json());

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

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', port: PORT });
});

// Products CRUD
app.get('/api/products', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM products ORDER BY id ASC').all();
    res.json(rows.map(formatProduct));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/products/:id', (req, res) => {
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

app.post('/api/products', (req, res) => {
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

app.put('/api/products/:id', (req, res) => {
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

app.delete('/api/products/:id', (req, res) => {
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

// Stock-In & Stock-Out
app.post('/api/products/:id/stock-in', (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const body = req.body || {};
    res.json(applyStock(id, 'IN', body.quantity, body.note));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post('/api/products/:id/stock-out', (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid product ID' });

    const body = req.body || {};
    res.json(applyStock(id, 'OUT', body.quantity, body.note));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Transactions
app.get('/api/transactions', (req, res) => {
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

// Alerts
app.get('/api/alerts', (req, res) => {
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

app.patch('/api/alerts/:id/resolve', (req, res) => {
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

// Activity log
app.get('/api/activity', (req, res) => {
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

// Customers CRUD
app.get('/api/customers', (req, res) => {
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

app.post('/api/customers', (req, res) => {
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

app.put('/api/customers/:id', (req, res) => {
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

app.delete('/api/customers/:id', (req, res) => {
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

// Employees & Attendance
app.get('/api/employees', (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const rows = db
      .prepare(
        `SELECT e.*, a.status AS today_status, a.check_in AS today_check_in
         FROM employees e
         LEFT JOIN attendance a ON a.employee_id = e.id AND a.date = ?
         ORDER BY e.id ASC`
      )
      .all(today);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/employees', (req, res) => {
  try {
    const body = req.body || {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'name is required' });

    const department =
      typeof body.department === 'string' ? body.department.trim() : null;
    const role = typeof body.role === 'string' ? body.role.trim() : null;

    const info = db
      .prepare('INSERT INTO employees (name, department, role) VALUES (?, ?, ?)')
      .run(name, department, role);

    const created = db
      .prepare('SELECT * FROM employees WHERE id = ?')
      .get(info.lastInsertRowid);
    logActivity(
      'Attendance',
      'EMPLOYEE_ADDED',
      `Added employee ${name}${role ? ` (${role})` : ''}`
    );
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/employees/:id', (req, res) => {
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

app.get('/api/attendance', (req, res) => {
  try {
    const targetDate = req.query.date || new Date().toISOString().slice(0, 10);
    const rows = db
      .prepare(
        `SELECT a.*, e.name AS employee_name, e.department, e.role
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

app.post('/api/attendance', (req, res) => {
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
          : new Date().toTimeString().slice(0, 5);

    db.prepare(
      `INSERT INTO attendance (employee_id, date, status, check_in)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(employee_id, date) DO UPDATE SET
         status = excluded.status,
         check_in = excluded.check_in`
    ).run(employeeId, date, status, checkIn);

    const record = db
      .prepare(
        `SELECT a.*, e.name AS employee_name, e.department, e.role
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

// Suppliers & Shipments
app.get('/api/suppliers', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM suppliers ORDER BY id ASC').all();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/suppliers', (req, res) => {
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

app.get('/api/shipments', (req, res) => {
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

app.post('/api/shipments', (req, res) => {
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

app.patch('/api/shipments/:id/status', (req, res) => {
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

// Dashboard summary
app.get('/api/dashboard', (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);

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

    // Last 7 days stock IN vs OUT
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
