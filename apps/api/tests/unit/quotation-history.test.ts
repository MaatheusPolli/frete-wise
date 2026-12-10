import { describe, expect, it, vi } from 'vitest';
import { MemoryCache } from '../../src/infra/cache.js';
import { StaticCepResolver } from '../../src/infra/cep-resolver.js';
import type { FastifyBaseLogger } from 'fastify';
import { CorreiosProvider } from '../../src/providers/correios.provider.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { QuotationService } from '../../src/services/quotation.service.js';
import { request } from '../fixtures/factories.js';

describe('histórico de cotações sob sobrecarga', () => {
  it('continua cotando no limite de gravações pendentes e volta a gravar quando há espaço', async () => {
    vi.useFakeTimers();
    let finishWrites!: () => void;
    const waiting = new Promise<void>((resolve) => { finishWrites = resolve; });
    const record = vi.fn(() => waiting);
    const logger: FastifyBaseLogger = {
      level: 'silent', info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
      trace: vi.fn(), fatal: vi.fn(), silent: vi.fn(), child: () => logger,
    };
    const registry = new ProviderRegistry({ timeoutMs: 100, breaker: { failureThreshold: 2, resetTimeoutMs: 1000 } });
    registry.register(new CorreiosProvider());
    const service = new QuotationService({
      registry, rules: [], cache: new MemoryCache(), cacheTtlMs: 0, quoteBudgetMs: 200,
      cepResolver: new StaticCepResolver(), logger,
      history: { record, get: async () => undefined, list: async () => ({ total: 0, items: [] }) },
    });
    try {
      const quotes = Promise.all(Array.from({ length: 257 }, () => service.quote(request())));
      await vi.advanceTimersByTimeAsync(100);
      expect((await quotes).every((quote) => quote.offers.length > 0)).toBe(true);
      expect(record).toHaveBeenCalledTimes(256);
      expect(logger.warn).toHaveBeenCalledWith('limite de gravações pendentes do histórico atingido');
      finishWrites();
      await vi.advanceTimersByTimeAsync(0);
      await service.quote(request());
      expect(record).toHaveBeenCalledTimes(257);
    } finally {
      finishWrites();
      vi.useRealTimers();
    }
  });
});
