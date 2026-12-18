const fs = require('node:fs');
const path = require('path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const dbPath = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : process.env.DATA_DIR
    ? path.join(path.resolve(process.env.DATA_DIR), 'operations.db')
    : path.join(__dirname, 'operations.db');

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

// Enable foreign key constraints
db.pragma('foreign_keys = ON');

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

function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

// Create base and extended tables safely
db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    category TEXT,
    unit_price REAL DEFAULT 0,
    quantity INTEGER NOT NULL DEFAULT 0,
    reorder_threshold INTEGER NOT NULL DEFAULT 10,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS stock_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
    type TEXT CHECK(type IN ('IN','OUT')),
    quantity INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    note TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
    type TEXT,
    severity TEXT,
    message TEXT,
    status TEXT DEFAULT 'ACTIVE',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    resolved_at TEXT
  );

  CREATE TABLE IF NOT EXISTS activity_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    module TEXT,
    action TEXT,
    details TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    company TEXT,
    email TEXT,
    phone TEXT,
    status TEXT DEFAULT 'Lead',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS employees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    department TEXT,
    role TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    status TEXT CHECK(status IN ('Present','Absent','Late')),
    check_in TEXT,
    UNIQUE(employee_id, date)
  );

  CREATE TABLE IF NOT EXISTS suppliers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    contact TEXT,
    phone TEXT
  );

  CREATE TABLE IF NOT EXISTS shipments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supplier_id INTEGER REFERENCES suppliers(id),
    product_id INTEGER REFERENCES products(id),
    quantity INTEGER,
    status TEXT DEFAULT 'Ordered',
    expected_date TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
    email TEXT UNIQUE,
    employee_code TEXT UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin', 'employee')),
    password_hash TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS attendance_corrections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    attendance_id INTEGER REFERENCES attendance(id) ON DELETE CASCADE,
    employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    previous_status TEXT,
    new_status TEXT NOT NULL,
    previous_check_in TEXT,
    new_check_in TEXT,
    previous_check_out TEXT,
    new_check_out TEXT,
    reason TEXT NOT NULL,
    corrected_by TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS holidays (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS biometric_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT UNIQUE NOT NULL,
    device_name TEXT NOT NULL,
    location TEXT,
    connection_mode TEXT DEFAULT 'Webhook',
    api_endpoint TEXT,
    pairing_rule TEXT DEFAULT 'first_in_last_out',
    connection_status TEXT DEFAULT 'Demo Mode',
    last_sync_at TEXT,
    last_event_at TEXT,
    last_error TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS biometric_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    external_event_id TEXT UNIQUE,
    dedup_key TEXT UNIQUE,
    device_id TEXT NOT NULL,
    employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
    employee_code TEXT NOT NULL,
    event_timestamp TEXT NOT NULL,
    event_type TEXT,
    resolved_action TEXT,
    source TEXT DEFAULT 'machine_api',
    is_demo INTEGER DEFAULT 0,
    status TEXT DEFAULT 'PROCESSED',
    error_message TEXT,
    raw_payload TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`);

// Safe column extensions on existing tables
ensureColumn('products', 'estimated_daily_usage', 'REAL');
ensureColumn('products', 'lead_time_days', 'INTEGER DEFAULT 5');
ensureColumn('products', 'safety_stock', 'INTEGER');
ensureColumn('employees', 'employee_code', 'TEXT');
ensureColumn('employees', 'face_registered', 'INTEGER DEFAULT 0');
ensureColumn('employees', 'face_descriptor', 'TEXT');
ensureColumn('employees', 'face_registered_at', 'TEXT');
ensureColumn('employees', 'face_registered_by', 'TEXT');

ensureColumn('attendance', 'check_out', 'TEXT');
ensureColumn('attendance', 'working_minutes', 'INTEGER DEFAULT 0');
ensureColumn('attendance', 'verification_method', "TEXT DEFAULT 'manual'");
ensureColumn('attendance', 'confidence', 'REAL');
ensureColumn('attendance', 'updated_at', 'TEXT');

function seedDatabase() {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM products').get();
  if (count === 0) {
    const seedCore = db.transaction(() => {
      const insertProduct = db.prepare(`
        INSERT INTO products (sku, name, category, unit_price, quantity, reorder_threshold)
        VALUES (@sku, @name, @category, @unit_price, @quantity, @reorder_threshold)
      `);
      const insertTransaction = db.prepare(`
        INSERT INTO stock_transactions (product_id, type, quantity, balance_after, note)
        VALUES (?, 'IN', ?, ?, ?)
      `);
      const insertAlert = db.prepare(`
        INSERT INTO alerts (product_id, type, severity, message, status)
        VALUES (?, 'LOW_STOCK', ?, ?, 'ACTIVE')
      `);
      const insertActivity = db.prepare(`
        INSERT INTO activity_log (module, action, details)
        VALUES (?, ?, ?)
      `);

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
        const info = insertProduct.run(p);
        const productId = Number(info.lastInsertRowid);
        productIds.push(productId);

        if (p.quantity > 0) {
          insertTransaction.run(productId, p.quantity, p.quantity, 'Initial seeded stock');
        }

        if (p.quantity <= p.reorder_threshold) {
          const severity = p.quantity === 0 ? 'CRITICAL' : 'WARNING';
          const message = `Low stock: ${p.name} has ${p.quantity} units (threshold ${p.reorder_threshold})`;
          insertAlert.run(productId, severity, message);
          insertActivity.run('Alerts', 'LOW_STOCK_ALERT', message);
        }
      }

      const insertCustomer = db.prepare(`
        INSERT INTO customers (name, company, email, phone, status)
        VALUES (@name, @company, @email, @phone, @status)
      `);
      const customers = [
        { name: 'Elena Vance', company: 'Apex Manufacturing', email: 'elena@apexmfg.com', phone: '555-0101', status: 'Active' },
        { name: 'Marcus Chen', company: 'Pacific Logistics', email: 'mchen@pacificlog.com', phone: '555-0102', status: 'Active' },
        { name: 'Sarah Jenkins', company: 'Titan Heavy Ind.', email: 's.jenkins@titanheavy.com', phone: '555-0103', status: 'Lead' },
        { name: 'David Miller', company: 'Northstar Mining', email: 'dmiller@northstar.io', phone: '555-0104', status: 'Lead' },
      ];
      for (const c of customers) {
        insertCustomer.run(c);
      }

      const insertEmployee = db.prepare(`
        INSERT INTO employees (employee_code, name, department, role)
        VALUES (@employee_code, @name, @department, @role)
      `);
      const employees = [
        { employee_code: 'EMP-001', name: 'Robert Alvarez', department: 'Production', role: 'Floor Supervisor' },
        { employee_code: 'EMP-002', name: 'Priya Nair', department: 'Warehouse', role: 'Inventory Lead' },
        { employee_code: 'EMP-003', name: 'Liam O’Connor', department: 'Maintenance', role: 'Senior Technician' },
        { employee_code: 'EMP-004', name: 'Hannah Kim', department: 'Quality', role: 'QA Inspector' },
        { employee_code: 'EMP-005', name: 'Victor Rossi', department: 'Logistics', role: 'Dispatch Coordinator' },
      ];
      const employeeIds = [];
      for (const e of employees) {
        const info = insertEmployee.run(e);
        employeeIds.push(Number(info.lastInsertRowid));
      }

      const today = new Date().toISOString().slice(0, 10);
      const insertAttendance = db.prepare(`
        INSERT INTO attendance (employee_id, date, status, check_in, verification_method)
        VALUES (?, ?, ?, ?, 'manual')
      `);
      insertAttendance.run(employeeIds[0], today, 'Present', '08:02');
      insertAttendance.run(employeeIds[1], today, 'Present', '07:55');
      insertAttendance.run(employeeIds[2], today, 'Late', '08:24');

      const insertSupplier = db.prepare(`
        INSERT INTO suppliers (name, contact, phone)
        VALUES (@name, @contact, @phone)
      `);
      const suppliers = [
        { name: 'Global Metals Corp', contact: 'Arthur Pendelton', phone: '555-0201' },
        { name: 'VoltLine Supplies', contact: 'Diane Foster', phone: '555-0202' },
        { name: 'ProSafe Industrial', contact: 'Carlos Mendez', phone: '555-0203' },
      ];
      const supplierIds = [];
      for (const s of suppliers) {
        const info = insertSupplier.run(s);
        supplierIds.push(Number(info.lastInsertRowid));
      }

      const insertShipment = db.prepare(`
        INSERT INTO shipments (supplier_id, product_id, quantity, status, expected_date)
        VALUES (?, ?, ?, ?, ?)
      `);
      insertShipment.run(supplierIds[1], productIds[1], 100, 'In Transit', '2026-12-22');
      insertShipment.run(supplierIds[2], productIds[3], 50, 'Ordered', '2026-12-26');
      insertShipment.run(supplierIds[0], productIds[0], 80, 'Delivered', '2026-12-15');

      insertActivity.run('System', 'SEED_COMPLETED', 'Initialized database with sample industrial operations data');
    });

    seedCore();
  }

  // Backfill employee_code for any existing rows without one
  const empRows = db.prepare('SELECT id, employee_code FROM employees ORDER BY id ASC').all();
  const updateEmpCode = db.prepare('UPDATE employees SET employee_code = ? WHERE id = ?');
  for (const row of empRows) {
    if (!row.employee_code) {
      updateEmpCode.run(`EMP-${String(row.id).padStart(3, '0')}`, row.id);
    }
  }

  // Seed demo auth accounts if users table is empty
  const { userCount } = db.prepare('SELECT COUNT(*) AS userCount FROM users').get();
  if (userCount === 0) {
    const emp1 = db.prepare('SELECT id FROM employees WHERE employee_code = ?').get('EMP-001');
    const emp2 = db.prepare('SELECT id FROM employees WHERE employee_code = ?').get('EMP-002');
    const insertUser = db.prepare(`
      INSERT INTO users (employee_id, email, employee_code, name, role, password_hash)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertUser.run(
      null,
      'admin@industrix.io',
      'ADM-001',
      'Operations Manager',
      'admin',
      hashPassword('Admin@123')
    );
    insertUser.run(
      emp2 ? emp2.id : null,
      'priya@industrix.io',
      'EMP-002',
      'Priya Nair',
      'employee',
      hashPassword('Employee@123')
    );
    insertUser.run(
      emp1 ? emp1.id : null,
      'robert@industrix.io',
      'EMP-001',
      'Robert Alvarez',
      'employee',
      hashPassword('Employee@123')
    );
  }

  // Migrate any legacy @opscore.io demo emails to @industrix.io
  db.prepare(
    "UPDATE users SET email = REPLACE(email, '@opscore.io', '@industrix.io') WHERE email LIKE '%@opscore.io'"
  ).run();

  // Seed default app settings
  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)'
  );
  insertSetting.run('allowed_check_in_time', '09:15');
  insertSetting.run('face_match_threshold', '0.52');
  insertSetting.run('weekly_holidays', JSON.stringify([0]));
  insertSetting.run('dead_stock_days', '30');
  insertSetting.run('abnormal_usage_multiplier', '2.0');
  insertSetting.run('default_lead_time_days', '5');

  // Seed default external biometric device if none exists
  const { deviceCount } = db
    .prepare('SELECT COUNT(*) AS deviceCount FROM biometric_devices')
    .get();
  if (deviceCount === 0) {
    db.prepare(
      `INSERT INTO biometric_devices (
         device_id, device_name, location, connection_mode, pairing_rule, connection_status
       ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      'TERM-GATE-01',
      'Main Plant Gate Face Terminal',
      'Plant A — North Entry',
      'Webhook',
      'first_in_last_out',
      'Demo Mode'
    );
  }

  // Seed a sample holiday if holidays table is empty
  const { holidayCount } = db.prepare('SELECT COUNT(*) AS holidayCount FROM holidays').get();
  if (holidayCount === 0) {
    db.prepare('INSERT OR IGNORE INTO holidays (date, name) VALUES (?, ?)').run(
      '2026-12-25',
      'Christmas Day'
    );
  }
}

seedDatabase();

db.hashPassword = hashPassword;
db.verifyPassword = verifyPassword;

module.exports = db;
