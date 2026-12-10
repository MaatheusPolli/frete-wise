import { CircuitOpenError, ProviderError, TimeoutError } from '../../domain/errors.js';
import type { CircuitBreaker } from '../../infra/breaker.js';
import type { ShippingProvider } from '../types.js';

/**
 * Envolve o provider com circuit breaker. Erros de "rota não atendida" são respostas
 * legítimas de negócio e não contam como falha de saúde do provedor.
 */
export function withBreaker(provider: ShippingProvider, breaker: CircuitBreaker): ShippingProvider {
  return {
    id: provider.id,
    cubicFactor: provider.cubicFactor,
    async quote(req, ctx) {
      if (!breaker.canRequest()) throw new CircuitOpenError(provider.id);
      const generation = breaker.requestGeneration;
      try {
        const offers = await provider.quote(req, ctx);
        breaker.onSuccess(generation);
        return offers;
      } catch (err) {
        if (err instanceof TimeoutError && (err.budgetLimited || err.cancelled)) breaker.onAbandoned(generation);
        else if (err instanceof ProviderError && err.code === 'UNSUPPORTED_ROUTE') breaker.onSuccess(generation);
        else breaker.onFailure(generation);
        throw err;
      }
    },
  };
}
