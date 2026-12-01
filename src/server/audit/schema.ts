import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export function cachedSchema(connect: () => DatabaseSync, initialize: (database: DatabaseSync) => void) {
  const initialized = new WeakSet<DatabaseSync>();
  const provisional = new WeakSet<DatabaseSync>();
  const marker = 'schema_' + randomUUID().replaceAll('-', '');
  return () => {
    const database = connect();
    if (!initialized.has(database)) {
      const present = provisional.has(database) && database.prepare('SELECT 1 FROM sqlite_temp_master WHERE name=?').get(marker);
      if (!present) {
        initialize(database);
        if (database.isTransaction) {
          database.exec('CREATE TEMP TABLE ' + marker + ' (marker INTEGER)');
          provisional.add(database);
        }
      }
      if (!database.isTransaction) initialized.add(database);
    }
    return database;
  };
}
