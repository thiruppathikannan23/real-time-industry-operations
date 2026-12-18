const path = require('path');
const Database = require('better-sqlite3');

const dbPath = path.join(__dirname, 'operations.db');
const db = new Database(dbPath);

// Enable foreign key constraints
db.pragma('foreign_keys = ON');

// Create tables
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
`);

function seedDatabase() {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM products').get();
  if (count > 0) {
    return;
  }

  const seed = db.transaction(() => {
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
      INSERT INTO employees (name, department, role)
      VALUES (@name, @department, @role)
    `);
    const employees = [
      { name: 'Robert Alvarez', department: 'Production', role: 'Floor Supervisor' },
      { name: 'Priya Nair', department: 'Warehouse', role: 'Inventory Lead' },
      { name: 'Liam O’Connor', department: 'Maintenance', role: 'Senior Technician' },
      { name: 'Hannah Kim', department: 'Quality', role: 'QA Inspector' },
      { name: 'Victor Rossi', department: 'Logistics', role: 'Dispatch Coordinator' },
    ];
    const employeeIds = [];
    for (const e of employees) {
      const info = insertEmployee.run(e);
      employeeIds.push(Number(info.lastInsertRowid));
    }

    const today = new Date().toISOString().slice(0, 10);
    const insertAttendance = db.prepare(`
      INSERT INTO attendance (employee_id, date, status, check_in)
      VALUES (?, ?, ?, ?)
    `);
    // Today's attendance for 3 of the 5 employees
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

  seed();
}

seedDatabase();

module.exports = db;
