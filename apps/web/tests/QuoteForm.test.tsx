import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { QuoteForm } from '../src/components/QuoteForm';

describe('<QuoteForm />', () => {
  it('persiste uma embalagem, reaplica apenas medidas e peso e permite removê-la', async () => {
    const user = userEvent.setup();
    const first = render(<QuoteForm onSubmit={vi.fn()} loading={false} />);
    try {
      await user.click(screen.getByRole('button', { name: 'Salvar embalagem' }));
      first.unmount();
      render(<QuoteForm onSubmit={vi.fn()} loading={false} draft={{
        origin: { cep: '01310100' }, destination: { cep: '80010000' },
        items: [{ weightGrams: 10, lengthCm: 12, widthCm: 8, heightCm: 7, quantity: 3, valueCents: 4500 }],
      }} />);
      await user.selectOptions(screen.getByLabelText('Embalagem do item 1'), '30 × 20 × 10 cm · 1200 g');
      expect(screen.getByLabelText('Peso (g)')).toHaveValue(1200);
      expect(screen.getByLabelText('Quantidade')).toHaveValue(3);
      expect(screen.getByLabelText('Valor (R$)')).toHaveValue(45);
      await user.click(screen.getByRole('button', { name: 'Esquecer embalagem' }));
      expect(screen.queryByLabelText('Embalagem do item 1')).not.toBeInTheDocument();
    } finally {
      localStorage.removeItem('fretewise:embalagens');
    }
  });
  it('envia CEPs e itens convertendo reais para centavos', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<QuoteForm onSubmit={onSubmit} loading={false} />);

    const origem = screen.getByLabelText('CEP origem');
    await user.clear(origem);
    await user.type(origem, '20000-000');
    const peso = screen.getByLabelText('Peso (g)');
    await user.clear(peso);
    await user.type(peso, '2500');
    const valor = screen.getByLabelText('Valor (R$)');
    await user.clear(valor);
    await user.type(valor, '99.9');
    for (const [label, v] of [['Comprimento (cm)', '40'], ['Largura (cm)', '30'], ['Altura (cm)', '20'], ['Quantidade', '2']] as const) {
      await user.clear(screen.getByLabelText(label));
      await user.type(screen.getByLabelText(label), v);
    }
    await user.click(screen.getByRole('button', { name: 'Cotar frete' }));

    expect(onSubmit).toHaveBeenCalledWith({
      origin: { cep: '20000-000' },
      destination: { cep: '80010-000' },
      items: [{ weightGrams: 2500, lengthCm: 40, widthCm: 30, heightCm: 20, quantity: 2, valueCents: 9990 }],
    });
  });

  it('adiciona e remove itens, sem permitir remover o último', async () => {
    const user = userEvent.setup();
    render(<QuoteForm onSubmit={vi.fn()} loading={false} />);
    const removers = () => screen.getAllByRole('button', { name: 'Remover item' });
    expect(removers()[0]).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '+ adicionar item' }));
    expect(removers()).toHaveLength(2);
    expect(removers()[0]).toBeEnabled();
    await user.click(removers()[1]!);
    expect(removers()).toHaveLength(1);
  });

  it('desabilita o botão durante o carregamento', () => {
    render(<QuoteForm onSubmit={vi.fn()} loading />);
    expect(screen.getByRole('button', { name: 'Cotando…' })).toBeDisabled();
  });
});
