import { useEffect, useState } from 'react';
import { formatMoney, getQuotationHistory, type QuotationRecord } from '../api';
import { OfferTable } from './OfferTable';

const PAGE_SIZE = 5;
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const cep = (value: string) => value.replace(/^(\d{5})(\d{3})$/, '$1-$2');
const buttonStyle = 'rounded-md border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50 disabled:opacity-50';

export function QuotationHistory({ refreshKey, onReuse, reuseDisabled }: {
  refreshKey: number; onReuse?: (id: string) => void; reuseDisabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [page, setPage] = useState<{ items: QuotationRecord[]; total: number } | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setPage(null);
    setError(false);
    getQuotationHistory(PAGE_SIZE, offset, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setPage(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [open, offset, refreshKey, retry]);

  function movePage(nextOffset: number) {
    setSelected(null);
    setOffset(nextOffset);
  }

  return (
    <section className="rounded-lg bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Histórico de cotações</h2>
        <button type="button" className={buttonStyle} aria-expanded={open} aria-controls="quotation-history"
          onClick={() => setOpen((visible) => !visible)}>
          {open ? 'Fechar histórico' : 'Abrir histórico'}
        </button>
      </div>
      <div id="quotation-history" hidden={!open} className="mt-3 space-y-3">
        {!page && !error && <p role="status" className="text-sm text-slate-600">Carregando cotações…</p>}
        {error && (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-red-700">Não foi possível carregar as cotações.</p>
            <button type="button" className={buttonStyle} onClick={() => setRetry((count) => count + 1)}>Tentar novamente</button>
          </div>
        )}
        {page && page.items.length === 0 && <p className="text-sm text-slate-600">Nenhuma cotação nesta página.</p>}
        {page && (
          <>
            <ul className="divide-y divide-slate-100">
              {page.items.map((record) => {
                const expanded = selected === record.correlationId;
                const route = `${cep(record.originCep)} → ${cep(record.destinationCep)}`;
                return (
                  <li key={record.correlationId} className="space-y-2 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-medium">{route}</p>
                        <p className="text-xs text-slate-600">
                          {date.format(new Date(record.createdAt))} · {record.cheapestCents === null
                            ? 'Sem ofertas'
                            : `A partir de ${formatMoney(record.cheapestCents)}`}
                          {record.cached && ' · do cache'}
                        </p>
                      </div>
                      <button type="button" className={buttonStyle} aria-expanded={expanded}
                        aria-label={`${expanded ? 'Ocultar' : 'Ver'} cotação ${route} de ${date.format(new Date(record.createdAt))}`}
                        onClick={() => setSelected(expanded ? null : record.correlationId)}>
                        {expanded ? 'Ocultar detalhes' : 'Ver detalhes'}
                      </button>
                    </div>
                    {expanded && (
                      <>
                        {onReuse && <button type="button" disabled={reuseDisabled} className={buttonStyle}
                          onClick={() => onReuse(record.correlationId)}>Usar dados em nova cotação</button>}
                        <OfferTable title="Ofertas registradas" result={record} elapsedMs={record.durationMs} />
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
            {(offset > 0 || page.total > PAGE_SIZE) && (
              <nav aria-label="Páginas de cotações" className="flex items-center justify-between gap-2">
                <button type="button" className={buttonStyle} disabled={offset === 0} onClick={() => movePage(offset - PAGE_SIZE)}>Anterior</button>
                <span className="text-sm text-slate-600">Página {offset / PAGE_SIZE + 1}</span>
                <button type="button" className={buttonStyle} disabled={offset + PAGE_SIZE >= page.total}
                  onClick={() => movePage(offset + PAGE_SIZE)}>Próxima</button>
              </nav>
            )}
          </>
        )}
      </div>
    </section>
  );
}
