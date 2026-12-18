const app = require('./app');
const db = require('./db');

const PORT = Number(process.env.PORT) || 4001;

db.ensureInitialized()
  .then(() => {
    app.listen(PORT, (err) => {
      if (err) {
        console.error(`Failed to start server on port ${PORT}:`, err.message);
        process.exit(1);
      }
      console.log(`Operations backend running on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize PostgreSQL database:', err.message);
    process.exit(1);
  });
