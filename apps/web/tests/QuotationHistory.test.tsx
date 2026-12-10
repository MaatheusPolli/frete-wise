import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { QuotationHistory } from '../src/components/QuotationHistory';
import { jsonResponse, result } from './fixtures';

const record = {
  ...result({ cached: true, failures: [{ providerId: 'expresso', code: 'TIMEOUT', reason: 'Tempo esgotado' }] }),
  originCep: '01310100', destinationCep: '80010000',
  cheapestCents: 0, durationMs: 15, createdAt: '2026-01-05T12:00:00.000Z',
};

describe('<QuotationHistory />', () => {
  it('carrega sob demanda, exibe ofertas e falhas registradas e navega entre páginas', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ total: 6, items: [record] }))
      .mockResolvedValueOnce(jsonResponse({ total: 6, items: [{ ...record, correlationId: 'segunda', destinationCep: '90010000' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    render(<QuotationHistory refreshKey={0} />);
    expect(fetchMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Abrir histórico' }));
    const details = await screen.findByRole('button', { name: /Ver cotação 01310-100 → 80010-000/ });
    await user.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/15 ms · do cache/)).toBeInTheDocument();
    expect(screen.getByText(/TIMEOUT: Tempo esgotado/)).toBeInTheDocument();
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row')[1]).toHaveTextContent('Rodoviário');
    await user.selectOptions(screen.getByLabelText('Ordenar ofertas por'), 'deadline');
    expect(within(table).getAllByRole('row')[1]).toHaveTextContent('SEDEX');
    await user.selectOptions(screen.getByLabelText('Ordenar ofertas por'), 'price');
    expect(within(table).getAllByRole('row')[1]).toHaveTextContent('PAC');
    expect(screen.queryByRole('button', { name: /Contratar/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Próxima' }));
    expect(await screen.findByText('01310-100 → 90010-000')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Próxima' })).toBeDisabled();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/cotacoes?limit=5&offset=0', '/api/cotacoes?limit=5&offset=5',
    ]);
  });

  it('mostra falha, permite tentar novamente e exibe o estado vazio', async () => {
    let respond!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => { respond = resolve; });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({}, 503)).mockReturnValueOnce(response));
    const user = userEvent.setup();
    render(<QuotationHistory refreshKey={0} />);
    await user.click(screen.getByRole('button', { name: 'Abrir histórico' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Não foi possível carregar');
    await user.click(screen.getByRole('button', { name: 'Tentar novamente' }));
    expect(screen.getByRole('status')).toHaveTextContent('Carregando cotações');
    respond(jsonResponse({ total: 0, items: [] }));
    expect(await screen.findByText('Nenhuma cotação nesta página.')).toBeInTheDocument();
  });
});
