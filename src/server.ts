/** HTTP-сервер на node:http: JSON API + статика дашборда. */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { all, connect, DEFAULT_DB, get, initSchema, ROOT, tx, type DB } from './db.ts';
import { reset } from './seed.ts';
import { recalculate } from './fifo.ts';
import { runAll } from './integrations/index.ts';
import * as ops from './ops.ts';
import * as reports from './reports.ts';

const STATIC = path.join(ROOT, 'static');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

type Json = unknown;
type Query = URLSearchParams;

export class App {
  readonly db: DB;

  constructor(dbPath: string = DEFAULT_DB) {
    this.db = connect(dbPath);
    const hasData = get(this.db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sales'");
    if (hasData) initSchema(this.db);
    else reset(this.db);
  }

  get(pathname: string, q: Query): Json | undefined {
    const p = (k: string) => q.get(k) || null;
    const period = { dateFrom: p('from'), dateTo: p('to') };
    switch (pathname) {
      case '/api/meta':
        return {
          products: all(this.db, 'SELECT id, sku, name FROM products ORDER BY name'),
          marketplaces: all(this.db, 'SELECT code, name FROM marketplaces'),
          runs: all(this.db, 'SELECT * FROM integration_runs ORDER BY id DESC LIMIT 6'),
        };
      case '/api/dashboard':
        return reports.dashboard(this.db, period.dateFrom, period.dateTo);
      case '/api/sales':
        return reports.runReport(this.db, 'sales_detail', period);
      case '/api/purchases':
        return reports.runReport(this.db, 'stock_on_date', { dateTo: reports.MAX_DATE }).filter((r) =>
          (!period.dateFrom || r.doc_date >= period.dateFrom) && (!period.dateTo || r.doc_date <= period.dateTo));
      case '/api/returns':
        return all(this.db, `SELECT r.*, s.marketplace, p.name AS product, s.unit_price_kop FROM returns r
                             JOIN sales s ON s.id = r.sale_id JOIN products p ON p.id = s.product_id ORDER BY r.return_date`);
      case '/api/drilldown': {
        const pid = p('product_id');
        return reports.drilldown(this.db, p('metric') ?? 'profit',
          { ...period, productId: pid ? Number(pid) : null, marketplace: p('marketplace') });
      }
    }
    return undefined;
  }

  post(pathname: string, body: Record<string, unknown>): Json | undefined {
    switch (pathname) {
      case '/api/purchases': return { id: ops.addPurchase(this.db, body) };
      case '/api/sales': return { id: ops.addSale(this.db, body) };
      case '/api/returns': return { id: ops.addReturn(this.db, body) };
      case '/api/products': return { id: ops.addProduct(this.db, body) };
      case '/api/import':
        return tx(this.db, () => {
          const stats = runAll(this.db);
          recalculate(this.db);
          return stats;
        });
      case '/api/reset': return reset(this.db);
    }
    return undefined;
  }

  delete(pathname: string): Json | undefined {
    const m = pathname.match(/^\/api\/(\w+)\/(\d+)$/);
    if (!m) return undefined;
    ops.remove(this.db, m[1], Number(m[2]));
    return { ok: true };
  }
}

function send(res: ServerResponse, code: number, payload: Json | Buffer, type = 'application/json; charset=utf-8') {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-store' });
  res.end(data);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function serveStatic(pathname: string, res: ServerResponse) {
  const file = path.resolve(STATIC, pathname === '/' ? 'index.html' : '.' + decodeURIComponent(pathname));
  try {
    if (!file.startsWith(STATIC + path.sep) || !statSync(file).isFile()) throw new Error();
    send(res, 200, readFileSync(file), MIME[path.extname(file)] ?? 'application/octet-stream');
  } catch {
    send(res, 404, Buffer.from('Not found'), 'text/plain; charset=utf-8');
  }
}

export function createApp(app: App) {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith('/api/')) return serveStatic(url.pathname, res);
    try {
      let result: Json | undefined;
      if (req.method === 'GET') result = app.get(url.pathname, url.searchParams);
      else if (req.method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = await readBody(req);
        } catch {
          return send(res, 400, { error: 'Некорректный JSON' });
        }
        result = app.post(url.pathname, body);
      } else if (req.method === 'DELETE') result = app.delete(url.pathname);
      if (result === undefined) return send(res, 404, { error: 'Не найдено' });
      send(res, 200, result);
    } catch (e) {
      if (e instanceof ops.ValidationError) return send(res, 400, { error: e.message });
      send(res, 500, { error: `Внутренняя ошибка: ${(e as Error).message}` });
    }
  });
}

export function serve(host = '127.0.0.1', port = 8000, dbPath: string = DEFAULT_DB) {
  const server = createApp(new App(dbPath));
  server.listen(port, host, () => console.log(`EXPIM аналитика: http://${host}:${port}  (Ctrl+C — остановить)`));
  return server;
}
