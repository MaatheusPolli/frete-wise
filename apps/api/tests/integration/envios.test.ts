import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { sharedTestDb } from '../fixtures/db.js';

const testDb = sharedTestDb();
import { loadConfig } from '../../src/config.js';
import { StaticCepResolver } from '../../src/infra/cep-resolver.js';
import { Money } from '../../src/domain/money.js';
import type { ShippingProvider } from '../../src/providers/types.js';

const DAY = 1000;
let now = Date.parse('2026-01-05T12:00:00Z');
let app: FastifyInstance;

const party = { name: 'Loja Exemplo', street: 'Av. Paulista', number: '1000', city: 'São Paulo' };
const body = (over: object = {}) => ({
  providerId: 'correios',
  service: 'PAC',
  origin: { cep: '01310-100' },
  destination: { cep: '80010-000' },
  items: [{ weightGrams: 1200, lengthCm: 30, widthCm: 20, heightCm: 10, quantity: 1, valueCents: 15_000 }],
  sender: party,
  recipient: { ...party, name: 'Maria Cliente', city: 'Curitiba' },
  ...over,
});

async function start(providers?: ShippingProvider[]) {
  ({ app } = await buildApp(loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', PGLITE_DATA_DIR: 'memory', TRACKING_DAY_MS: String(DAY) }), {
    cepResolver: new StaticCepResolver(),
    now: () => now,
    db: await testDb(),
    ...(providers ? { providers } : {}),
  }));
}

afterEach(async () => {
  await app?.close();
});

describe('contratação e rastreamento', () => {
  it('só grava quando o preço confirmado coincide com a recotação vigente', async () => {
    let price = Money.ofCents(2000);
    await start([{
      id: 'correios', cubicFactor: 6000,
      async quote() {
        return [{ providerId: 'correios', service: 'PAC', price, deadlineDays: 2, breakdown: { base: price, fees: [] } }];
      },
    }]);
    const payload = body({ items: [{ ...body().items[0], valueCents: 0 }] });
    const headers = { 'idempotency-key': 'confirmacao-de-preco-123' };
    const submit = (expectedPrice: number) =>
      app.inject({ method: 'POST', url: '/envios', headers, payload: { ...payload, expectedPrice } });
    const count = async () => (await app.inject({ method: 'GET', url: '/envios' })).json().total;
    const before = await count();
    const changed = await submit(1500);
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({ error: 'PRICE_CHANGED', offer: { price: 2000 } });
    price = Money.ofCents(2500);
    expect((await submit(2000)).json()).toMatchObject({ error: 'PRICE_CHANGED', offer: { price: 2500 } });
    expect(await count()).toBe(before);
    const accepted = await submit(2500);
    expect(accepted.statusCode).toBe(201);
    expect(accepted.json().price).toBe(2500);
    price = Money.ofCents(3000);
    expect((await submit(2500)).json()).toEqual(accepted.json());
    expect(await count()).toBe(before + 1);
  });
  it('rejeita chave inválida e permite repetir uma tentativa cuja oferta estava indisponível', async () => {
    let available = false;
    const price = Money.ofCents(1000);
    await start([{
      id: 'correios', cubicFactor: 6000,
      async quote() {
        return available
          ? [{ providerId: 'correios', service: 'PAC', price, deadlineDays: 2, breakdown: { base: price, fees: [] } }]
          : [];
      },
    }]);
    const submit = (key: string, payload = body()) =>
      app.inject({ method: 'POST', url: '/envios', headers: { 'idempotency-key': key }, payload });
    const invalid = await submit('curta');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toBe('VALIDATION_ERROR');
    const key = 'contratacao-recuperada-456';
    expect((await submit(key)).statusCode).toBe(422);
    available = true;
    const created = await submit(key);
    expect(created.statusCode).toBe(201);
    available = false;
    const replay = await submit(key, body({ origin: { cep: '01310100' } }));
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(created.json());
  });
  it('reenvios concorrentes com a mesma chave retornam o mesmo envio e etiqueta', async () => {
    await start();
    const headers = { 'idempotency-key': 'contratacao-demo-123456' };
    const submit = (payload = body()) => app.inject({ method: 'POST', url: '/envios', headers, payload });
    const before = (await app.inject({ method: 'GET', url: '/envios' })).json().total;
    const [first, second] = await Promise.all([submit(), submit()]);
    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(second.json()).toEqual(first.json());
    expect((await submit()).json()).toEqual(first.json());
    const changed = await submit(body({ service: 'SEDEX' }));
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error).toBe('IDEMPOTENCY_CONFLICT');
    const list = await app.inject({ method: 'GET', url: '/envios' });
    expect(list.json().total).toBe(before + 1);
    expect((await app.inject({ method: 'GET', url: first.json().labelUrl })).statusCode).toBe(200);
  });
  it('consulta o provedor na contratação mesmo com uma oferta em cache', async () => {
    let price = Money.ofCents(1000);
    await start([{
      id: 'correios', cubicFactor: 6000,
      async quote() {
        return [{ providerId: 'correios', service: 'PAC', price, deadlineDays: 2, breakdown: { base: price, fees: [] } }];
      },
    }]);
    const payload = body();
    const quote = await app.inject({ method: 'POST', url: '/cotacoes', payload });
    expect(quote.json().offers[0].breakdown.base).toBe(1000);
    price = Money.ofCents(2000);
    const shipment = await app.inject({ method: 'POST', url: '/envios', payload });
    expect(shipment.statusCode).toBe(201);
    expect(shipment.json().breakdown.base).toBe(2000);
  });
  it('contrata com o preço recotado no servidor e gera etiqueta', async () => {
    await start();
    const quote = (await app.inject({ method: 'POST', url: '/cotacoes', payload: body() })).json();
    const pac = quote.offers.find((o: { service: string }) => o.service === 'PAC');

    const res = await app.inject({ method: 'POST', url: '/envios', payload: { ...body(), price: 1 } });
    expect(res.statusCode).toBe(201);
    const shipment = res.json();
    expect(shipment.trackingCode).toMatch(/^OB\d{9}BR$/);
    expect(shipment.price).toBe(pac.price); // ignora preço enviado pelo cliente
    expect(shipment.destination).toMatchObject({ cep: '80010000', uf: 'PR' });
    expect(shipment.labelUrl).toBe(`/envios/${shipment.trackingCode}/etiqueta`);

    const got = await app.inject({ method: 'GET', url: `/envios/${shipment.trackingCode.toLowerCase()}` });
    expect(got.json().trackingCode).toBe(shipment.trackingCode);

    const label = await app.inject({ method: 'GET', url: shipment.labelUrl });
    expect(label.statusCode).toBe(200);
    expect(label.headers['content-type']).toContain('application/zpl');
    expect(label.headers['content-disposition']).toContain(`etiqueta-${shipment.trackingCode}.zpl`);
    expect(label.body).toContain('Maria Cliente');
  });

  it('rastreamento evolui com o tempo até ENTREGUE (mais recente primeiro)', async () => {
    await start();
    const { trackingCode, deadlineDays } = (await app.inject({ method: 'POST', url: '/envios', payload: body({ providerId: 'transportadora-sul', service: 'Rodoviário' }) })).json();
    expect(trackingCode).toMatch(/^FW/);
    const track = async () => (await app.inject({ method: 'GET', url: `/rastreamento/${trackingCode}` })).json();

    expect((await track()).status).toBe('POSTADO');
    now += deadlineDays * DAY * 0.5;
    expect((await track()).status).toBe('EM_TRANSITO');
    now += deadlineDays * DAY * 0.5;
    const final = await track();
    expect(final.status).toBe('ENTREGUE');
    expect(final.events.map((e: { status: string }) => e.status)).toEqual(['ENTREGUE', 'SAIU_PARA_ENTREGA', 'EM_TRANSITO', 'POSTADO']);
  });

  it('oferta inexistente → 422; código desconhecido → 404; corpo inválido → 400', async () => {
    await start();
    const r1 = await app.inject({ method: 'POST', url: '/envios', payload: body({ service: 'Teletransporte' }) });
    expect(r1.statusCode).toBe(422);
    expect(r1.json()).toMatchObject({ error: 'OFFER_UNAVAILABLE' });

    expect((await app.inject({ method: 'GET', url: '/rastreamento/OB000000005BR' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/rastreamento/qualquer' })).json()).toMatchObject({ error: 'NOT_FOUND' });
    expect((await app.inject({ method: 'GET', url: '/envios/XX/etiqueta' })).statusCode).toBe(404);

    const r3 = await app.inject({ method: 'POST', url: '/envios', payload: body({ recipient: { name: 'A' } }) });
    expect(r3.statusCode).toBe(400);
  });
});
