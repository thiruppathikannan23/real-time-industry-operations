const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const SCHEMA_SQL = fs.readFileSync(
  path.join(__dirname, 'migrations', '001_init.sql'),
  'utf8'
);

let poolInstance = null;
let initPromise = null;
let usingInMemory = false;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== 'string' || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

function createPool() {
  if (poolInstance) return poolInstance;

  const dbUrl = process.env.DATABASE_URL;
  if (dbUrl) {
    const isLocal =
      dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');
    poolInstance = new Pool({
      connectionString: dbUrl,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      max: 10,
    });
    usingInMemory = false;
    return poolInstance;
  }

  if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
    throw new Error(
      'DATABASE_URL environment variable is required in production/Vercel. Never store persistent data on Vercel temporary filesystem.'
    );
  }

  // Local non-production fallback when no PostgreSQL server is running locally
  const { newDb } = require('pg-mem');
  const mem = newDb({ autoCreateForeignKeyIndices: true });
  const pgAdapter = mem.adapters.createPg();
  poolInstance = new pgAdapter.Pool();
  usingInMemory = true;
  console.warn(
    '[Industrix DB] DATABASE_URL not set — running with in-memory PostgreSQL (pg-mem) for local testing. Set DATABASE_URL for persistent PostgreSQL.'
  );
  return poolInstance;
}

async function query(text, params = [], client = null) {
  const executor = client || createPool();
  return executor.query(text, params);
}

async function get(text, params = [], client = null) {
  const res = await query(text, params, client);
  return res.rows[0] || null;
}

async function all(text, params = [], client = null) {
  const res = await query(text, params, client);
  return res.rows;
}

async function transaction(fn) {
  const pool = createPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function runSchemaAndSeed() {
  const pool = createPool();
  const statements = SCHEMA_SQL.split(/;\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const stmt of statements) {
    await pool.query(stmt);
  }

  await transaction(async (client) => {
    const prodCountRow = await get(
      'SELECT COUNT(*) AS count FROM products',
      [],
      client
    );
    const prodCount = Number(prodCountRow?.count || 0);

    if (prodCount === 0) {
      const products = [
        { sku: 'STL-101', name: 'Steel Rods', category: 'Raw Materials', unit_price: 450.0, quantity: 120, reorder_threshold: 30 },
        { sku: 'CPR-204', name: 'Copper Wire', category: 'Raw Materials', unit_price: 280.0, quantity: 15, reorder_threshold: 25 },
        { sku: 'HYD-309', name: 'Hydraulic Pumps', category: 'Machinery', unit_price: 4200.0, quantity: 18, reorder_threshold: 10 },
        { sku: 'SAF-412', name: 'Safety Helmets', category: 'Safety', unit_price: 195.0, quantity: 45, reorder_threshold: 20 },
        { sku: 'BRG-515', name: 'Bearings', category: 'Machinery', unit_price: 125.0, quantity: 240, reorder_threshold: 50 },
        { sku: 'CNV-620', name: 'Conveyor Belts', category: 'Machinery', unit_price: 3100.0, quantity: 14, reorder_threshold: 8 },
      ];

      const productIds = [];
      for (const p of products) {
        const inserted = await get(
          `INSERT INTO products (sku, name, category, unit_price, quantity, reorder_threshold)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [p.sku, p.name, p.category, p.unit_price, p.quantity, p.reorder_threshold],
          client
        );
        const productId = inserted.id;
        productIds.push(productId);

        if (p.quantity > 0) {
          await query(
            `INSERT INTO stock_transactions (product_id, type, quantity, balance_after, note)
             VALUES ($1, 'IN', $2, $3, $4)`,
            [productId, p.quantity, p.quantity, 'Initial seeded stock'],
            client
          );
        }

        if (p.quantity <= p.reorder_threshold) {
          const severity = p.quantity === 0 ? 'CRITICAL' : 'WARNING';
          const message = `Low stock: ${p.name} has ${p.quantity} units (threshold ${p.reorder_threshold})`;
          await query(
            `INSERT INTO alerts (product_id, type, severity, message, status)
             VALUES ($1, 'LOW_STOCK', $2, $3, 'ACTIVE')`,
            [productId, severity, message],
            client
          );
          await query(
            `INSERT INTO activity_log (module, action, details)
             VALUES ('Alerts', 'LOW_STOCK_ALERT', $1)`,
            [message],
            client
          );
        }
      }

      const customers = [
        { name: 'Elena Vance', company: 'Apex Manufacturing', email: 'elena@apexmfg.com', phone: '555-0101', status: 'Active' },
        { name: 'Marcus Chen', company: 'Pacific Logistics', email: 'mchen@pacificlog.com', phone: '555-0102', status: 'Active' },
        { name: 'Sarah Jenkins', company: 'Titan Heavy Ind.', email: 's.jenkins@titanheavy.com', phone: '555-0103', status: 'Lead' },
        { name: 'David Miller', company: 'Northstar Mining', email: 'dmiller@northstar.io', phone: '555-0104', status: 'Lead' },
      ];
      for (const c of customers) {
        await query(
          `INSERT INTO customers (name, company, email, phone, status)
           VALUES ($1, $2, $3, $4, $5)`,
          [c.name, c.company, c.email, c.phone, c.status],
          client
        );
      }

      const employees = [
        { employee_code: 'EMP-001', name: 'Robert Alvarez', department: 'Production', role: 'Floor Supervisor' },
        { employee_code: 'EMP-002', name: 'Priya Nair', department: 'Warehouse', role: 'Inventory Lead' },
        { employee_code: 'EMP-003', name: 'Liam O’Connor', department: 'Maintenance', role: 'Senior Technician' },
        { employee_code: 'EMP-004', name: 'Hannah Kim', department: 'Quality', role: 'QA Inspector' },
        { employee_code: 'EMP-005', name: 'Victor Rossi', department: 'Logistics', role: 'Dispatch Coordinator' },
      ];
      const employeeIds = [];
      for (const e of employees) {
        const ins = await get(
          `INSERT INTO employees (employee_code, name, department, role)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [e.employee_code, e.name, e.department, e.role],
          client
        );
        employeeIds.push(ins.id);
      }

      const today = new Date().toISOString().slice(0, 10);
      await query(
        `INSERT INTO attendance (employee_id, date, status, check_in, verification_method)
         VALUES ($1, $2, 'Present', '08:02', 'manual')`,
        [employeeIds[0], today],
        client
      );
      await query(
        `INSERT INTO attendance (employee_id, date, status, check_in, verification_method)
         VALUES ($1, $2, 'Present', '07:55', 'manual')`,
        [employeeIds[1], today],
        client
      );
      await query(
        `INSERT INTO attendance (employee_id, date, status, check_in, verification_method)
         VALUES ($1, $2, 'Late', '08:24', 'manual')`,
        [employeeIds[2], today],
        client
      );

      const suppliers = [
        { name: 'Global Metals Corp', contact: 'Arthur Pendelton', phone: '555-0201' },
        { name: 'VoltLine Supplies', contact: 'Diane Foster', phone: '555-0202' },
        { name: 'ProSafe Industrial', contact: 'Carlos Mendez', phone: '555-0203' },
      ];
      const supplierIds = [];
      for (const s of suppliers) {
        const ins = await get(
          `INSERT INTO suppliers (name, contact, phone)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [s.name, s.contact, s.phone],
          client
        );
        supplierIds.push(ins.id);
      }

      await query(
        `INSERT INTO shipments (supplier_id, product_id, quantity, status, expected_date)
         VALUES ($1, $2, 100, 'In Transit', '2026-12-22')`,
        [supplierIds[1], productIds[1]],
        client
      );
      await query(
        `INSERT INTO shipments (supplier_id, product_id, quantity, status, expected_date)
         VALUES ($1, $2, 50, 'Ordered', '2026-12-26')`,
        [supplierIds[2], productIds[3]],
        client
      );
      await query(
        `INSERT INTO shipments (supplier_id, product_id, quantity, status, expected_date)
         VALUES ($1, $2, 80, 'Delivered', '2026-12-15')`,
        [supplierIds[0], productIds[0]],
        client
      );

      await query(
        `INSERT INTO activity_log (module, action, details)
         VALUES ('System', 'SEED_COMPLETED', 'Initialized PostgreSQL database with sample industrial operations data')`,
        [],
        client
      );
    }

    const userCountRow = await get(
      'SELECT COUNT(*) AS count FROM users',
      [],
      client
    );
    if (Number(userCountRow?.count || 0) === 0) {
      const emp1 = await get(
        'SELECT id FROM employees WHERE employee_code = $1',
        ['EMP-001'],
        client
      );
      const emp2 = await get(
        'SELECT id FROM employees WHERE employee_code = $1',
        ['EMP-002'],
        client
      );
      await query(
        `INSERT INTO users (employee_id, email, employee_code, name, role, password_hash)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [null, 'admin@industrix.io', 'ADM-001', 'Operations Manager', 'admin', hashPassword('Admin@123')],
        client
      );
      await query(
        `INSERT INTO users (employee_id, email, employee_code, name, role, password_hash)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [emp2 ? emp2.id : null, 'priya@industrix.io', 'EMP-002', 'Priya Nair', 'employee', hashPassword('Employee@123')],
        client
      );
      await query(
        `INSERT INTO users (employee_id, email, employee_code, name, role, password_hash)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [emp1 ? emp1.id : null, 'robert@industrix.io', 'EMP-001', 'Robert Alvarez', 'employee', hashPassword('Employee@123')],
        client
      );
    }

    const defaults = [
      ['allowed_check_in_time', '09:15'],
      ['face_match_threshold', '0.52'],
      ['weekly_holidays', JSON.stringify([0])],
      ['dead_stock_days', '30'],
      ['abnormal_usage_multiplier', '2.0'],
      ['default_lead_time_days', '5'],
    ];
    for (const [k, v] of defaults) {
      await query(
        `INSERT INTO app_settings (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO NOTHING`,
        [k, v],
        client
      );
    }

    const holidayCountRow = await get(
      'SELECT COUNT(*) AS count FROM holidays',
      [],
      client
    );
    if (Number(holidayCountRow?.count || 0) === 0) {
      await query(
        `INSERT INTO holidays (date, name)
         VALUES ('2026-12-25', 'Christmas Day')
         ON CONFLICT (date) DO NOTHING`,
        [],
        client
      );
    }

    const devCountRow = await get(
      'SELECT COUNT(*) AS count FROM biometric_devices',
      [],
      client
    );
    if (Number(devCountRow?.count || 0) === 0) {
      await query(
        `INSERT INTO biometric_devices (
           device_id, device_name, location, connection_mode, pairing_rule, connection_status
         ) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (device_id) DO NOTHING`,
        [
          'TERM-GATE-01',
          'Main Plant Gate Face Terminal',
          'Plant A — North Entry',
          'Webhook',
          'first_in_last_out',
          'Demo Mode',
        ],
        client
      );
    }
  });
}

function ensureInitialized() {
  if (!initPromise) {
    initPromise = runSchemaAndSeed().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

module.exports = {
  query,
  get,
  all,
  transaction,
  ensureInitialized,
  hashPassword,
  verifyPassword,
  isUsingInMemoryFallback: () => usingInMemory,
  close: () => (poolInstance ? poolInstance.end() : Promise.resolve()),
};
