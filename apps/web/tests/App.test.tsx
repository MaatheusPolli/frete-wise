import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { jsonResponse, providers, result, shipment, tracking } from './fixtures';

function mockApi(quote: () => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (url: string) =>
    url.endsWith('/provedores') ? jsonResponse({ providers }) : url.includes('/envios?') ? jsonResponse({ total: 0, items: [] }) : quote());
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('<App />', () => {
  it.each(['Confirmar novo preço', 'Cancelar'])('pede confirmação após a recotação mudar e permite %s', async (action) => {
    const updatedOffer = { ...result().offers[2]!, price: 3650 };
    const contracts: { price: number; key: string | null }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/provedores')) return jsonResponse({ providers });
      if (url.includes('/envios?')) return jsonResponse({ total: 0, items: [] });
      if (url.endsWith('/cotacoes')) return jsonResponse(result());
      if (url.endsWith('/envios')) {
        const { expectedPrice } = JSON.parse(String(init?.body));
        contracts.push({ price: expectedPrice, key: new Headers(init?.headers).get('idempotency-key') });
        return expectedPrice === updatedOffer.price
          ? jsonResponse({ ...shipment, price: updatedOffer.price }, 201)
          : jsonResponse({ error: 'PRICE_CHANGED', offer: updatedOffer }, 409);
      }
      return jsonResponse(tracking);
    }));
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Cotar frete' }));
    await user.click(await screen.findByRole('button', { name: 'Contratar correios PAC' }));
    for (const who of ['Remetente', 'Destinatário']) {
      await user.type(screen.getByLabelText(`${who} - Nome`), 'Pessoa');
      for (const field of ['Rua', 'Número', 'Cidade']) {
        await user.type(screen.getByLabelText(`${who} - ${field}`), '1');
      }
    }
    await user.click(screen.getByRole('button', { name: 'Confirmar contratação' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/preço mudou.*36,50/i);
    expect(contracts).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: action }));
    if (action === 'Cancelar') {
      expect(contracts).toHaveLength(1);
      expect(screen.queryByText(/Frete contratado/)).not.toBeInTheDocument();
    } else {
      expect(await screen.findByText(/Frete contratado/)).toBeInTheDocument();
      expect(contracts).toEqual([{ price: 0, key: contracts[0]?.key }, { price: 3650, key: contracts[0]?.key }]);
    }
  });

  it('reaproveita a rota e os volumes do histórico em uma nova cotação editável', async () => {
    const draft = {
      origin: { cep: '22220000' }, destination: { cep: '80010000' },
      items: [{ weightGrams: 650, lengthCm: 14.5, widthCm: 15, heightCm: 4, quantity: 2, valueCents: 8500 }],
    };
    const cached = { ...result(), originCep: draft.origin.cep, destinationCep: draft.destination.cep,
      cheapestCents: 100, durationMs: 20, createdAt: '2026-01-05T12:00:00.000Z' };
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/provedores')) return jsonResponse({ providers });
      if (url.includes('/envios?')) return jsonResponse({ total: 0, items: [] });
      if (url.includes('/cotacoes?')) return jsonResponse({ total: 1, items: [cached] });
      if (url.endsWith(cached.correlationId)) return jsonResponse({ draft });
      return jsonResponse(result());
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Abrir histórico' }));
    await user.click(await screen.findByRole('button', { name: /Ver cotação/ }));
    await user.click(screen.getByRole('button', { name: 'Usar dados em nova cotação' }));
    await vi.waitFor(() => expect(screen.getByLabelText('CEP origem')).toHaveValue('22220000'));
    expect(screen.getByLabelText('Peso (g)')).toHaveValue(650);
    expect(screen.getByLabelText('Comprimento (cm)')).toHaveValue(14.5);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/cotacoes'))).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Cotar frete' }));
    const submitted = fetchMock.mock.calls.find(([url]) => url.endsWith('/cotacoes'))?.[1];
    expect(JSON.parse(String(submitted?.body))).toEqual(draft);
  });
  it('fluxo completo: cotar exibe a tabela e atualiza o status dos provedores', async () => {
    const fetchMock = mockApi(() => jsonResponse(result()));
    const user = userEvent.setup();
    render(<App />);
    expect(screen.getByRole('heading', { name: 'FreteWise' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cotar frete' }));
    expect(await screen.findByRole('heading', { name: 'Opções de frete' })).toBeInTheDocument();
    expect(screen.getByText('mais barato')).toBeInTheDocument();
    const provedoresCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/provedores'));
    expect(provedoresCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('mostra erro de validação vindo da API', async () => {
    mockApi(() => jsonResponse({ issues: [{ message: 'CEP inválido' }] }, 400));
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Cotar frete' }));
    expect(await screen.findByText('CEP inválido')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('trata falha de rede não-Error', async () => {
    mockApi(() => Promise.reject('sem rede'));
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Cotar frete' }));
    expect(await screen.findByText('sem rede')).toBeInTheDocument();
  });

  it('contrata uma oferta e passa a rastrear o envio', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/provedores')) return jsonResponse({ providers });
      if (url.includes('/envios?')) return jsonResponse({ total: 1, items: [{ ...shipment, createdAt: '2026-01-05T12:00:00.000Z', recipient: { name: 'Maria', street: 'R', number: '1', city: 'C' }, destination: { cep: '80010000', uf: 'PR' } }] });
      if (url.endsWith('/cotacoes')) return jsonResponse(result());
      if (url.endsWith('/envios')) return init && JSON.parse(String(init.body)).recipient.name === 'Erro'
        ? jsonResponse({ error: 'OFFER_UNAVAILABLE', message: 'Oferta indisponível' }, 422)
        : jsonResponse(shipment, 201);
      return jsonResponse(tracking);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Cotar frete' }));
    await user.click(await screen.findByRole('button', { name: 'Contratar correios PAC' }));

    const fill = async (name: string) => {
      for (const who of ['Remetente', 'Destinatário']) {
        const nome = screen.getByLabelText(`${who} - Nome`);
        await user.clear(nome);
        await user.type(nome, name);
        for (const f of ['Rua', 'Número', 'Cidade']) {
          const el = screen.getByLabelText(`${who} - ${f}`);
          await user.clear(el);
          await user.type(el, 'x');
        }
      }
      await user.click(screen.getByRole('button', { name: 'Confirmar contratação' }));
    };

    await fill('Erro');
    expect(await screen.findByText('Oferta indisponível')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Confirmar contratação' }));
    expect(await screen.findByText('Oferta indisponível')).toBeInTheDocument();
    const keys = () => fetchMock.mock.calls
      .filter(([url]) => url.endsWith('/envios'))
      .map(([, init]) => new Headers(init?.headers).get('idempotency-key'));
    expect(keys()[0]).toMatch(/^[a-f0-9]{32}$/);
    expect(keys()[1]).toBe(keys()[0]);

    await fill('Maria');
    expect(await screen.findByText(/Frete contratado/)).toHaveTextContent('OB000000015BR');
    expect(screen.queryByRole('button', { name: 'Confirmar contratação' })).not.toBeInTheDocument();
    const body = JSON.parse(String(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/envios')).at(-1)![1]!.body));
    expect(body).toMatchObject({ providerId: 'correios', service: 'PAC', origin: { cep: '01310-100' }, recipient: { name: 'Maria' } });
    expect(keys()[2]).not.toBe(keys()[0]);
    expect(await screen.findByText('Objeto em trânsito')).toBeInTheDocument();

    // rastrear pelo histórico (persistido) — duas vezes o mesmo código refaz a consulta
    const trackCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).includes('/rastreamento/')).length;
    const before = trackCalls();
    await user.click(await screen.findByRole('button', { name: 'Rastrear OB000000015BR' }));
    await user.click(screen.getByRole('button', { name: 'Rastrear OB000000015BR' }));
    await vi.waitFor(() => expect(trackCalls()).toBe(before + 2));

    await user.click(screen.getByRole('button', { name: 'Contratar correios SEDEX' }));
    await user.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByRole('button', { name: 'Confirmar contratação' })).not.toBeInTheDocument();

    const historyCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).includes('/envios?')).length;
    const beforeSecondShipment = historyCalls();
    await user.click(screen.getByRole('button', { name: 'Contratar correios SEDEX' }));
    await fill('Maria');
    await vi.waitFor(() => expect(historyCalls()).toBe(beforeSecondShipment + 1));
  });
});
