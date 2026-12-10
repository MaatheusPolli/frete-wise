/**
 * Carga leve: 100 req/s durante 15 s contra a API real (in-process), com o provedor
 * "expresso" TRAVADO (nunca responde). Mede p95 para validar o requisito < 3,5 s.
 * Uso: pnpm --filter @frete-wise/api load
 */
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildApp } from '../../dist/app.js';
import { loadConfig } from '../../dist/config.js';
import { connectPglite } from '../../dist/infra/db/database.js';

const RATE = Number(process.env.RATE ?? 100);
const DURATION = Number(process.env.DURATION ?? 15);
const CEP_DELAY_MS = Number(process.env.CEP_DELAY_MS ?? 0);
const scenario = process.env.LOAD_SCENARIO ?? 'baseline';
if (!['baseline', 'degraded'].includes(scenario)) throw new Error('LOAD_SCENARIO deve ser baseline ou degraded');
const degraded = scenario === 'degraded';
let cepCalls = 0;
if (!Number.isSafeInteger(RATE) || RATE <= 0 || !Number.isSafeInteger(DURATION) || DURATION <= 0) {
  throw new Error('RATE e DURATION devem ser inteiros positivos');
}
if (!Number.isSafeInteger(CEP_DELAY_MS) || CEP_DELAY_MS < 0 || CEP_DELAY_MS > 60_000) {
  throw new Error('CEP_DELAY_MS deve ser um inteiro entre 0 e 60000');
}

// Upstream falso: CEP com atraso configurável; expresso fica pendurado.
const upstream = createServer((req, res) => {
  if (req.url?.startsWith('/ws/')) {
    cepCalls++;
    const timer = setTimeout(() => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ uf: req.url.includes('/8') ? 'PR' : 'SP', localidade: 'X' }));
    }, CEP_DELAY_MS);
    res.once('close', () => clearTimeout(timer));
  }
  // /v1/cotacao: nunca responde
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const up = `http://127.0.0.1:${upstream.address().port}`;

const database = await connectPglite();
const pendingHistory = new Set();
let attemptedWrites = 0;
let completedWrites = 0;
const slowDatabase = {
  ...database,
  query(sql, params) {
    if (!sql.includes('INSERT INTO quotations')) return database.query(sql, params);
    attemptedWrites++;
    const write = sleep(1500).then(() => database.query(sql, params)).then((rows) => {
      completedWrites++;
      return rows;
    }).finally(() => pendingHistory.delete(write));
    pendingHistory.add(write);
    return write;
  },
};
const { app } = await buildApp(
  loadConfig({
    NODE_ENV: 'production', LOG_LEVEL: 'silent', CACHE_TTL_MS: degraded ? '60000' : '0',
    REDIS_URL: degraded ? 'redis://127.0.0.1:1' : undefined,
    CEP_API_URL: `${up}/ws`, EXPRESSO_API_URL: up,
  }),
  { db: degraded ? slowDatabase : database },
);
await app.listen({ port: 0, host: '127.0.0.1' });
const url = `http://127.0.0.1:${app.server.address().port}/cotacoes`;

const quoteBody = {
  origin: { cep: '01310-100' },
  destination: { cep: '80010-000' },
  items: [{ weightGrams: 1200, lengthCm: 30, widthCm: 20, heightCm: 10, quantity: 1, valueCents: 15000 }],
};
const baselineBody = JSON.stringify(quoteBody);

function requestBody(index) {
  if (!degraded) return baselineBody;
  return JSON.stringify({
    ...quoteBody,
    origin: { cep: String(10_000_000 + index % 10_000_000) },
    destination: { cep: String(80_000_000 + index % 8_000_000) },
  });
}

// Open-loop: dispara a cada 1000/RATE ms sem esperar respostas (não mascara lentidão).
const latencies = [];
let non2xx = 0;
let errors = 0;
const inflight = [];
const total = RATE * DURATION;
const t0 = performance.now();
for (let i = 0; i < total; i++) {
  const wait = t0 + (i * 1000) / RATE - performance.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const start = performance.now();
  inflight.push(
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: requestBody(i) })
      .then(async (res) => {
        if (!res.ok) {
          non2xx++;
          await res.body?.cancel();
        } else {
          const result = await res.json();
          if (!result.offers?.length || !result.failures?.some((failure) => failure.providerId === 'expresso')) errors++;
        }
        latencies.push(performance.now() - start);
      })
      .catch(() => { errors++; }),
  );
}
await Promise.all(inflight);
await Promise.allSettled(pendingHistory);

latencies.sort((a, b) => a - b);
const pct = (p) => Math.round(latencies[Math.min(latencies.length - 1, Math.ceil((p / 100) * latencies.length) - 1)] ?? 0);
console.log(JSON.stringify({
  scenario, rate: RATE, durationS: DURATION, cepDelayMs: CEP_DELAY_MS, cepCalls, requests: latencies.length, non2xx, errors,
  latencyMs: { p50: pct(50), p95: pct(95), p99: pct(99), max: pct(100) },
  ...(degraded ? { history: {
    attempted: attemptedWrites, completed: completedWrites, discarded: latencies.length - non2xx - attemptedWrites,
  } } : {}),
}, null, 2));

await app.close();
await database.close();
upstream.closeAllConnections();
upstream.close();
process.exitCode = non2xx || errors || pct(95) >= 3500 ? 1 : 0;
