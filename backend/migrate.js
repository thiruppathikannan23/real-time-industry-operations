const db = require('./db');

async function main() {
  if (!process.env.DATABASE_URL) {
    console.warn('Warning: DATABASE_URL is not set; running against local fallback.');
  }
  await db.ensureInitialized();
  const prodCount = await db.get('SELECT COUNT(*) AS count FROM products');
  const userCount = await db.get('SELECT COUNT(*) AS count FROM users');
  console.log(
    `Migration complete. Products: ${Number(prodCount.count)}, Users: ${Number(userCount.count)}`
  );
  await db.close();
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
