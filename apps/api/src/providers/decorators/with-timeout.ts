import { TimeoutError } from '../../domain/errors.js';
import type { ProviderContext, ShippingProvider } from '../types.js';

/** Aborta a chamada (AbortController) e rejeita com TimeoutError após `ms`. */
export function withTimeout(provider: ShippingProvider, ms: number): ShippingProvider {
  return {
    id: provider.id,
    cubicFactor: provider.cubicFactor,
    async quote(req, ctx: ProviderContext = {}) {
      const remainingMs = ctx.deadlineAt === undefined ? ms : Math.max(1, Math.ceil(ctx.deadlineAt - performance.now()));
      const timeoutMs = Math.min(ms, remainingMs);
      const controller = new AbortController();
      if (ctx.signal?.aborted) throw new TimeoutError(provider.id, timeoutMs, false, true);
      let onParentAbort: (() => void) | undefined;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        const abort = (reason: TimeoutError) => {
          reject(reason);
          controller.abort(reason);
        };
        onParentAbort = () => abort(new TimeoutError(provider.id, timeoutMs, false, true));
        ctx.signal?.addEventListener('abort', onParentAbort, { once: true });
        timer = setTimeout(() => abort(new TimeoutError(provider.id, timeoutMs, timeoutMs < ms)), timeoutMs);
      });
      try {
        return await Promise.race([provider.quote(req, { ...ctx, signal: controller.signal }), timeout]);
      } finally {
        clearTimeout(timer);
        if (onParentAbort) ctx.signal?.removeEventListener('abort', onParentAbort);
      }
    },
  };
}
