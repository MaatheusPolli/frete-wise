import { createHash } from 'node:crypto';
import { DomainError } from '../domain/errors.js';
import { normalizeCep } from '../domain/quote.js';
import type { Offer, QuoteRequest } from '../domain/quote.js';
import type { Shipment, TrackingEvent, Party } from '../domain/shipment.js';
import { isValidTrackingCode, trackingCode, trackingEvents } from '../domain/shipment.js';
import type { ShipmentStore } from '../infra/shipment-store.js';
import type { QuotationService } from './quotation.service.js';

export class OfferUnavailableError extends DomainError {
  constructor(providerId: string, service: string) {
    super(`Oferta ${providerId}/${service} indisponível para esta rota agora`, 'OFFER_UNAVAILABLE');
  }
}

export class ShipmentNotFoundError extends DomainError {
  constructor(code: string) {
    super(`Envio ${code} não encontrado`, 'NOT_FOUND');
  }
}

export class PriceChangedError extends DomainError {
  constructor(readonly offer: Offer) {
    super('O preço da oferta mudou. Confirme o novo valor para contratar.', 'PRICE_CHANGED');
  }
}

export interface ContractInput extends QuoteRequest {
  providerId: string;
  service: string;
  sender: Party;
  recipient: Party;
  expectedPrice?: number;
}

export interface TrackingResult {
  trackingCode: string;
  providerId: string;
  service: string;
  status: TrackingEvent['status'];
  estimatedDeliveryAt: string;
  events: TrackingEvent[];
}

export interface ShipmentServiceOptions {
  /** duração simulada de 1 dia de prazo (ms) */
  trackingDayMs: number;
  now?: () => number;
}

export class ShipmentService {
  private readonly now: () => number;

  constructor(
    private readonly quotation: QuotationService,
    private readonly store: ShipmentStore,
    private readonly opts: ShipmentServiceOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * Contrata o frete. O preço NUNCA vem do cliente: recotamos e usamos a oferta vigente,
   * garantindo que regras (frete grátis, taxas) e disponibilidade estejam atualizadas.
   */
  async contract(input: ContractInput, key?: string): Promise<Shipment> {
    const { providerId, service, origin, destination, items, sender, recipient } = input;
    const idempotency = key ? {
      key,
      hash: createHash('sha256').update(JSON.stringify([
        providerId, service, normalizeCep(origin.cep), origin.uf, normalizeCep(destination.cep), destination.uf,
        items, sender, recipient,
      ])).digest('hex'),
    } : undefined;
    const replay = async () => {
      if (!idempotency) return undefined;
      const found = await this.store.findByKey(idempotency.key);
      if (found && found.hash !== idempotency.hash) {
        throw new DomainError('Chave de idempotência já usada com outro pedido', 'IDEMPOTENCY_CONFLICT');
      }
      return found?.shipment;
    };
    const previous = await replay();
    if (previous) return previous;
    const { request, result } = await this.quotation.quoteWithRequest({
      origin: input.origin, destination: input.destination, items: input.items, correlationId: input.correlationId,
    }, { fresh: true });
    const offer = result.offers.find((o) => o.providerId === input.providerId && o.service === input.service);
    if (!offer) {
      const saved = await replay();
      if (saved) return saved;
      throw new OfferUnavailableError(input.providerId, input.service);
    }
    if (input.expectedPrice !== undefined && input.expectedPrice !== offer.price) {
      const saved = await replay();
      if (saved) return saved;
      throw new PriceChangedError(offer);
    }

    const createdAt = this.now();
    const shipment: Shipment = {
      trackingCode: trackingCode(input.providerId === 'correios' ? 'OB' : 'FW', await this.store.nextSequence()),
      providerId: offer.providerId,
      service: offer.service,
      price: offer.price,
      deadlineDays: offer.deadlineDays,
      breakdown: offer.breakdown,
      origin: request.origin,
      destination: request.destination,
      sender: input.sender,
      recipient: input.recipient,
      items: input.items,
      createdAt: new Date(createdAt).toISOString(),
      estimatedDeliveryAt: new Date(createdAt + Math.max(1, offer.deadlineDays) * this.opts.trackingDayMs).toISOString(),
      correlationId: input.correlationId,
    };
    if (await this.store.save(shipment, idempotency)) return shipment;
    const saved = await replay();
    if (!saved) throw new Error('Envio idempotente não encontrado após conflito');
    return saved;
  }

  async get(code: string): Promise<Shipment> {
    const normalized = code.trim().toUpperCase();
    const shipment = isValidTrackingCode(normalized) ? await this.store.get(normalized) : undefined;
    if (!shipment) throw new ShipmentNotFoundError(code);
    return shipment;
  }

  async list(limit: number, offset: number) {
    return this.store.list({ limit, offset });
  }

  async track(code: string): Promise<TrackingResult> {
    const s = await this.get(code);
    const events = trackingEvents(s, this.now(), this.opts.trackingDayMs);
    return {
      trackingCode: s.trackingCode,
      providerId: s.providerId,
      service: s.service,
      status: events.at(-1)!.status,
      estimatedDeliveryAt: s.estimatedDeliveryAt,
      events: [...events].reverse(),
    };
  }
}
