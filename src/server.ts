import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const { app, core } = createApp(cfg, db);

const purge = () => {
  try {
    const r = core.purgeExpired();
    if (r.messages) console.log(`Aufräumen: ${r.messages} Nachrichten älter als ${cfg.retentionDays} Tage gelöscht.`);
  } catch (e) {
    console.error('Aufräumen fehlgeschlagen:', (e as Error).name);
  }
};
purge();
setInterval(purge, 3600_000).unref();

const server = app.listen(cfg.port, () => {
  console.log(`Briefkasten läuft auf Port ${cfg.port}, öffentlich unter ${cfg.publicUrl.href}`);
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
