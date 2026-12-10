import { afterEach, describe, expect, it, vi } from 'vitest';
import { ViaCepResolver } from '../../src/infra/cep-resolver.js';

afterEach(() => vi.unstubAllGlobals());

describe('ViaCepResolver', () => {
  it('compartilha requisições pelo CEP normalizado e reutiliza a resposta', async () => {
    let respond!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { respond = resolve; });
    const fetchMock = vi.fn(() => pending);
    vi.stubGlobal('fetch', fetchMock);
    const resolver = new ViaCepResolver('https://cep.example/ws', 500);

    const requests = [resolver.resolve('01310-100'), resolver.resolve('01310100')];
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    respond(Response.json({ uf: 'sp', localidade: 'São Paulo' }));
    const address = { cep: '01310100', uf: 'SP', city: 'São Paulo' };
    expect(await Promise.all(requests)).toEqual([address, address]);
    expect(await resolver.resolve('01310-100')).toEqual(address);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('usa a faixa de CEP quando a resposta é inválida e consulta novamente na recuperação', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ erro: true }))
      .mockResolvedValueOnce(Response.json({ uf: 'PR', localidade: 'Curitiba' }));
    vi.stubGlobal('fetch', fetchMock);
    const resolver = new ViaCepResolver('https://cep.example/ws', 500);
    expect(await resolver.resolve('80010-000')).toEqual({ cep: '80010000', uf: 'PR' });
    expect(await resolver.resolve('80010-000')).toEqual({ cep: '80010000', uf: 'PR', city: 'Curitiba' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
