import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { setLang } from './i18n.js';

const cfg = loadConfig();
setLang(cfg.language);
const db = openDb(cfg.dbPath);
const { app, core } = createApp(cfg, db);

const purge = () => {
  try {
    const r = core.purgeExpired();
    if (r.messages) console.log(`Cleanup: deleted ${r.messages} messages older than ${cfg.retentionDays} days.`);
  } catch (e) {
    console.error('Cleanup failed:', (e as Error).name);
  }
};
purge();
setInterval(purge, 3600_000).unref();

const server = app.listen(cfg.port, () => {
  console.log(`Mailbox running on port ${cfg.port}, public at ${cfg.publicUrl.href} (language: ${cfg.language})`);
});

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
