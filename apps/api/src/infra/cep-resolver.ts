import { z } from 'zod';
import { normalizeCep, type Address } from '../domain/quote.js';
import { fetchJson } from './http.js';
import { ufFromCep } from '../domain/regions.js';
import { MemoryCache } from './cache.js';

const ViaCepSchema = z.object({ uf: z.string().length(2), localidade: z.string() });

export interface CepResolver {
  resolve(cep: string): Promise<Address>;
}

/**
 * Integração real com ViaCEP. Se a API cair ou demorar, cai para a faixa de CEP
 * (tabela estática) — resolver região nunca derruba a cotação.
 */
export class ViaCepResolver implements CepResolver {
  private readonly memo = new MemoryCache();
  private readonly pending = new Map<string, Promise<Address>>();

  constructor(private readonly baseUrl: string, private readonly timeoutMs: number) {}

  async resolve(rawCep: string): Promise<Address> {
    const cep = normalizeCep(rawCep);
    const hit = await this.memo.get<Address>(cep);
    if (hit) return hit;
    const pending = this.pending.get(cep);
    if (pending) return pending;
    const request = this.fetchAddress(cep).finally(() => this.pending.delete(cep));
    this.pending.set(cep, request);
    return request;
  }

  private async fetchAddress(cep: string): Promise<Address> {
    try {
      const data = await fetchJson(`${this.baseUrl}/${cep}/json/`, { signal: AbortSignal.timeout(this.timeoutMs) });
      const parsed = ViaCepSchema.parse(data);
      const address = { cep, uf: parsed.uf.toUpperCase(), city: parsed.localidade };
      await this.memo.set(cep, address, 3_600_000);
      return address;
    } catch {
      return { cep, uf: ufFromCep(cep) };
    }
  }
}

/** Usado em testes/offline. */
export class StaticCepResolver implements CepResolver {
  async resolve(rawCep: string): Promise<Address> {
    const cep = normalizeCep(rawCep);
    return { cep, uf: ufFromCep(cep) };
  }
}
