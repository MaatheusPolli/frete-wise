import { useState, type FormEvent } from 'react';
import type { QuoteBody, QuoteItem } from '../api';

interface Props {
  onSubmit: (body: QuoteBody) => void;
  loading: boolean;
  draft?: QuoteBody;
}

const emptyItem = (): QuoteItem => ({ weightGrams: 1200, lengthCm: 30, widthCm: 20, heightCm: 10, quantity: 1, valueCents: 15000 });

const input = 'w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm focus:border-indigo-500 focus:outline-none';

const PACKAGE_STORAGE = 'fretewise:embalagens';
type Dimensions = Pick<QuoteItem, 'lengthCm' | 'widthCm' | 'heightCm' | 'weightGrams'>;
const packageLabel = ({ lengthCm, widthCm, heightCm, weightGrams }: Dimensions) =>
  `${lengthCm} × ${widthCm} × ${heightCm} cm · ${weightGrams} g`;

function isPackage(value: unknown): value is Dimensions {
  if (!value || typeof value !== 'object') return false;
  const { lengthCm, widthCm, heightCm, weightGrams } = value as Dimensions;
  return [lengthCm, widthCm, heightCm].every((size) => Number.isFinite(size) && size > 0 && size <= 500)
    && Number.isInteger(weightGrams) && weightGrams >= 0 && weightGrams <= 1_000_000;
}

function readPackages(): Dimensions[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PACKAGE_STORAGE) ?? '[]');
    return Array.isArray(stored) ? stored.filter(isPackage).slice(0, 20) : [];
  } catch {
    return [];
  }
}

export function QuoteForm({ onSubmit, loading, draft }: Props) {
  const [origin, setOrigin] = useState(draft?.origin.cep ?? '01310-100');
  const [destination, setDestination] = useState(draft?.destination.cep ?? '80010-000');
  const [items, setItems] = useState<QuoteItem[]>(draft?.items ?? [emptyItem()]);
  const [packages, setPackages] = useState(readPackages);
  const [storageError, setStorageError] = useState(false);

  const update = (idx: number, field: keyof QuoteItem, value: number) =>
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, [field]: value } : it)));

  function savePackages(next: Dimensions[]) {
    setPackages(next);
    try {
      localStorage.setItem(PACKAGE_STORAGE, JSON.stringify(next));
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    onSubmit({ origin: { cep: origin }, destination: { cep: destination }, items });
  }

  return (
    <form onSubmit={submit} className="space-y-4 rounded-lg bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <div className="grid grid-cols-2 gap-4">
        <label className="text-sm font-medium">
          CEP origem
          <input className={input} value={origin} onChange={(e) => setOrigin(e.target.value)} autoFocus={Boolean(draft)} required />
        </label>
        <label className="text-sm font-medium">
          CEP destino
          <input className={input} value={destination} onChange={(e) => setDestination(e.target.value)} required />
        </label>
      </div>

      <div className="space-y-2">
        <div className="hidden grid-cols-[repeat(6,1fr)_32px] gap-2 text-xs font-medium text-slate-500 sm:grid">
          <span>Peso (g)</span><span>Compr. (cm)</span><span>Larg. (cm)</span><span>Alt. (cm)</span><span>Qtd.</span><span>Valor (R$)</span><span />
        </div>
        {items.map((it, idx) => {
          const { lengthCm, widthCm, heightCm, weightGrams } = it;
          const dimensions = { lengthCm, widthCm, heightCm, weightGrams };
          const saved = packages.some((entry) => packageLabel(entry) === packageLabel(dimensions));
          return (
          <div key={idx} className="grid grid-cols-3 gap-2 sm:grid-cols-[repeat(6,1fr)_32px]">
            <input className={input} type="number" min={0} aria-label="Peso (g)" value={it.weightGrams} onChange={(e) => update(idx, 'weightGrams', Number(e.target.value))} />
            <input className={input} type="number" min={0} step="any" aria-label="Comprimento (cm)" value={it.lengthCm} onChange={(e) => update(idx, 'lengthCm', Number(e.target.value))} />
            <input className={input} type="number" min={0} step="any" aria-label="Largura (cm)" value={it.widthCm} onChange={(e) => update(idx, 'widthCm', Number(e.target.value))} />
            <input className={input} type="number" min={0} step="any" aria-label="Altura (cm)" value={it.heightCm} onChange={(e) => update(idx, 'heightCm', Number(e.target.value))} />
            <input className={input} type="number" min={1} aria-label="Quantidade" value={it.quantity} onChange={(e) => update(idx, 'quantity', Number(e.target.value))} />
            <input className={input} type="number" min={0} step="0.01" aria-label="Valor (R$)" value={it.valueCents / 100} onChange={(e) => update(idx, 'valueCents', Math.round(Number(e.target.value) * 100))} />
            <button type="button" aria-label="Remover item" disabled={items.length === 1} onClick={() => setItems((p) => p.filter((_, i) => i !== idx))} className="text-slate-400 hover:text-red-600 disabled:opacity-30">✕</button>
            <div className="col-span-full flex flex-wrap items-center gap-2 text-xs">
              {packages.length > 0 && (
                <select aria-label={`Embalagem do item ${idx + 1}`} value={saved ? packageLabel(dimensions) : ''}
                  className="rounded-md border border-slate-300 px-2 py-1"
                  onChange={(event) => {
                    const preset = packages.find((entry) => packageLabel(entry) === event.target.value);
                    if (preset) setItems((current) => current.map((item, index) => index === idx ? { ...item, ...preset } : item));
                  }}>
                  <option value="">Selecionar embalagem</option>
                  {packages.map((entry) => <option key={packageLabel(entry)}>{packageLabel(entry)}</option>)}
                </select>
              )}
              <button type="button" className="text-indigo-700 hover:underline disabled:opacity-50"
                disabled={!isPackage(dimensions)}
                onClick={() => savePackages(saved
                  ? packages.filter((entry) => packageLabel(entry) !== packageLabel(dimensions))
                  : [dimensions, ...packages].slice(0, 20))}>
                {saved ? 'Esquecer embalagem' : 'Salvar embalagem'}
              </button>
            </div>
          </div>
          );
        })}
        {storageError && <p role="status" className="text-xs text-amber-800">As embalagens ficarão disponíveis apenas nesta sessão.</p>}
        <button type="button" onClick={() => setItems((p) => [...p, emptyItem()])} className="text-sm text-indigo-600 hover:underline">
          + adicionar item
        </button>
      </div>

      <button type="submit" disabled={loading} className="w-full rounded-md bg-indigo-600 py-2 font-medium text-white hover:bg-indigo-700 disabled:opacity-60">
        {loading ? 'Cotando…' : 'Cotar frete'}
      </button>
    </form>
  );
}
