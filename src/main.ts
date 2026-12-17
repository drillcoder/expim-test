/** Запуск прототипа: npm start [-- --port 8000] [-- --reset] */
import { parseArgs } from 'node:util';
import { connect } from './db.ts';
import { reset } from './seed.ts';
import { serve } from './server.ts';

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8000' },
    reset: { type: 'boolean', default: false }, // пересоздать БД из тестовых данных
  },
});

if (values.reset) {
  const db = connect();
  reset(db);
  db.close();
}
serve(values.host, Number(values.port));
