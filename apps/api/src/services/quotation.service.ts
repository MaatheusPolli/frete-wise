import { createHash, randomUUID } from 'node:crypto';
import { ProviderError } from '../domain/errors.js';
import type { Offer, ProviderFailure, QuotationResult, QuoteRequest } from '../domain/quote.js';
import { normalizeCep } from '../domain/quote.js';
import type { Cache } from '../infra/cache.js';
import type { CepResolver } from '../infra/cep-resolver.js';
import type { Logger } from '../infra/logger.js';
import type { QuotationStore } from '../infra/quotation-store.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { applyRules, buildContext, type PricingRule } from './pricing-rules.js';

export interface QuotationDeps {
  registry: ProviderRegistry;
  rules: PricingRule[];
  cache: Cache;
  cacheTtlMs: number;
  quoteBudgetMs: number;
  cepResolver: CepResolver;
  logger: Logger;
  history?: QuotationStore;
}

export type QuoteInput = Omit<QuoteRequest, 'correlationId'> & { correlationId?: string };

export function cacheKey(req: QuoteRequest): string {
  const { origin, destination, items } = req;
  const payload = JSON.stringify([origin, destination, items]);
  return `quote:v2:${createHash('sha256').update(payload).digest('hex')}`;
}

export function sortOffers(offers: Offer[]): Offer[] {
  return [...offers].sort((a, b) => a.price - b.price || a.deadlineDays - b.deadlineDays || a.providerId.localeCompare(b.providerId));
}

function toFailure(providerId: string, reason: unknown): ProviderFailure {
  if (reason instanceof ProviderError) return { providerId, code: reason.code, reason: reason.message };
  const message = reason instanceof Error ? reason.message : String(reason);
  return { providerId, code: 'UPSTREAM_ERROR', reason: message };
}

export class QuotationService {
  private pendingHistoryWrites = 0;

  constructor(private readonly deps: QuotationDeps) {}

  async quote(input: QuoteInput): Promise<QuotationResult> {
    return (await this.quoteWithRequest(input)).result;
  }

  async quoteWithRequest(input: QuoteInput, { fresh = false } = {}) {
    const startedAt = performance.now();
    const deadlineAt = startedAt + this.deps.quoteBudgetMs;
    const correlationId = input.correlationId ?? randomUUID();
    const log = this.deps.logger.child({ correlationId });

    const [origin, destination] = await Promise.all([
      this.deps.cepResolver.resolve(input.origin.cep),
      this.deps.cepResolver.resolve(input.destination.cep),
    ]);
    const cepMs = Math.round(performance.now() - startedAt);
    const request: QuoteRequest = {
      origin: { ...origin, uf: input.origin.uf ?? origin.uf, cep: normalizeCep(input.origin.cep) },
      destination: { ...destination, uf: input.destination.uf ?? destination.uf, cep: normalizeCep(input.destination.cep) },
      items: input.items,
      correlationId,
    };

    const key = cacheKey(request);
    const cacheEnabled = this.deps.cacheTtlMs > 0;
    const cacheStartedAt = performance.now();
    const cached = cacheEnabled && !fresh
      ? await this.deps.cache.get<Omit<QuotationResult, 'correlationId' | 'cached'>>(key)
      : undefined;
    const cacheReadMs = Math.round(performance.now() - cacheStartedAt);
    if (cached) {
      const fromCache = { ...cached, correlationId, cached: true };
      await this.saveHistory(request, fromCache, startedAt, log);
      log.info({ cepMs, cacheReadMs, totalMs: Math.round(performance.now() - startedAt) }, 'cotação servida do cache');
      return { request, result: fromCache };
    }

    const providers = this.deps.registry.list();
    const providersStartedAt = performance.now();
    const settled = await Promise.allSettled(providers.map((p) => p.quote(request, { logger: log, deadlineAt })));
    const providersMs = Math.round(performance.now() - providersStartedAt);

    const offers: Offer[] = [];
    const failures: ProviderFailure[] = [];
    const ctx = buildContext(request);
    settled.forEach((res, idx) => {
      const providerId = providers[idx]!.id;
      if (res.status === 'fulfilled') {
        log.info({ providerId, offers: res.value.length }, 'provider respondeu');
        offers.push(...res.value.map((o) => applyRules(o, this.deps.rules, ctx)));
      } else {
        const failure = toFailure(providerId, res.reason);
        log.warn({ providerId, code: failure.code, reason: failure.reason }, 'provider falhou');
        failures.push(failure);
      }
    });

    const sorted = sortOffers(offers);
    const fastest = [...sorted].sort((a, b) => a.deadlineDays - b.deadlineDays || a.price - b.price)[0];
    const cheapest = sorted[0];
    const result: QuotationResult = {
      correlationId,
      offers: sorted,
      failures,
      ...(cheapest ? { cheapest: { providerId: cheapest.providerId, service: cheapest.service } } : {}),
      ...(fastest ? { fastest: { providerId: fastest.providerId, service: fastest.service } } : {}),
      cached: false,
    };

    // Só cacheia resultados completos: um resultado parcial não deve "congelar" a falha.
    if (cacheEnabled && failures.every((f) => f.code === 'UNSUPPORTED_ROUTE') && sorted.length > 0) {
      const { correlationId: _c, cached: _k, ...toCache } = result;
      await this.deps.cache.set(key, toCache, this.deps.cacheTtlMs);
    }
    await this.saveHistory(request, result, startedAt, log);
    log.info({
      offers: sorted.length, failures: failures.length, cepMs, cacheReadMs, providersMs,
      totalMs: Math.round(performance.now() - startedAt),
    }, 'cotação concluída');
    return { request, result };
  }

  /** Limita a espera da resposta e a quantidade de gravações pendentes. */
  private async saveHistory(req: QuoteRequest, result: QuotationResult, startedAt: number, log: Logger): Promise<void> {
    const { history } = this.deps;
    if (!history) return;
    if (this.pendingHistoryWrites >= 256) {
      log.warn('limite de gravações pendentes do histórico atingido');
      return;
    }
    this.pendingHistoryWrites += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const durationMs = performance.now() - startedAt;
      const write = Promise.resolve().then(() => history.record(req, result, durationMs))
        .catch((err: unknown) => log.warn({ err }, 'falha ao gravar histórico de cotação'))
        .finally(() => { this.pendingHistoryWrites -= 1; });
      const wait = new Promise<void>((resolve) => { timer = setTimeout(resolve, 100); });
      await Promise.race([write, wait]);
    } finally {
      clearTimeout(timer);
    }
  }
}
