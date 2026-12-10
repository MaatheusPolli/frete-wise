import { useRef, useState } from 'react';
import {
  getQuotationDraft, postQuote, postShipment, PriceChangedError, type Offer, type Party, type QuoteBody, type QuotationResult, type Shipment,
} from './api';
import { QuoteForm } from './components/QuoteForm';
import { OfferTable } from './components/OfferTable';
import { ProviderStatus } from './components/ProviderStatus';
import { ContractForm } from './components/ContractForm';
import { TrackingPanel } from './components/TrackingPanel';
import { ShipmentHistory } from './components/ShipmentHistory';
import { QuotationHistory } from './components/QuotationHistory';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default function App() {
  const [result, setResult] = useState<QuotationResult | null>(null);
  const [lastBody, setLastBody] = useState<QuoteBody | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [selected, setSelected] = useState<Offer | null>(null);
  const [previousPrice, setPreviousPrice] = useState<number | null>(null);
  const [draft, setDraft] = useState<{ body: QuoteBody; revision: number }>();
  const [reusing, setReusing] = useState(false);
  const [contracting, setContracting] = useState(false);
  const contractAttempt = useRef<{ payload: string; key: string } | null>(null);
  const [shipment, setShipment] = useState<Shipment | null>(null);
  const [shipmentRefreshKey, setShipmentRefreshKey] = useState(0);
  const [lookup, setLookup] = useState<{ code: string; nonce: number } | undefined>();

  function chooseOffer(offer: Offer | null) {
    setPreviousPrice(null);
    setSelected(offer);
  }

  async function reuseQuotation(id: string) {
    setReusing(true);
    setError(null);
    try {
      const body = await getQuotationDraft(id);
      setDraft((current) => ({ body, revision: (current?.revision ?? 0) + 1 }));
      setResult(null);
      chooseOffer(null);
    } catch (e) {
      setError(message(e));
    } finally {
      setReusing(false);
    }
  }

  async function handleSubmit(body: QuoteBody) {
    setLoading(true);
    setError(null);
    chooseOffer(null);
    setResult(null);
    const t0 = performance.now();
    try {
      setResult(await postQuote(body));
      setLastBody(body);
      setElapsed(Math.round(performance.now() - t0));
    } catch (e) {
      setError(message(e));
    } finally {
      setLoading(false);
      setRefreshKey((k) => k + 1);
    }
  }

  async function handleContract(sender: Party, recipient: Party) {
    if (!selected || !lastBody) return;
    setContracting(true);
    setError(null);
    try {
      const body = { ...lastBody, providerId: selected.providerId, service: selected.service, sender, recipient };
      const payload = JSON.stringify(body);
      if (contractAttempt.current?.payload !== payload) {
        const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
        contractAttempt.current = { payload, key };
      }
      setShipment(await postShipment({ ...body, expectedPrice: selected.price }, contractAttempt.current.key));
      contractAttempt.current = null;
      setShipmentRefreshKey((key) => key + 1);
      setRefreshKey((key) => key + 1);
      chooseOffer(null);
    } catch (e) {
      if (e instanceof PriceChangedError) {
        setPreviousPrice(selected.price);
        setSelected(e.offer);
        setRefreshKey((key) => key + 1);
      } else {
        setError(message(e));
      }
    } finally {
      setContracting(false);
    }
  }

  return (
    <main className="mx-auto max-w-5xl px-4 py-8">
      <header className="mb-6">
        <h1 className="text-3xl font-bold">FreteWise</h1>
        <p className="text-slate-600">Cotação multi-transportadora em paralelo — provedor lento não derruba o checkout.</p>
      </header>
      <div className="grid gap-6 lg:grid-cols-[1fr_280px]">
        <div className="space-y-6">
          <fieldset disabled={contracting || reusing}>
            <QuoteForm key={draft?.revision ?? 0} draft={draft?.body} onSubmit={handleSubmit} loading={loading} />
          </fieldset>
          {error && <div role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-red-800">{error}</div>}
          {result && (
            <fieldset disabled={contracting || reusing} className="min-w-0">
              <OfferTable result={result} elapsedMs={elapsed} onContract={chooseOffer} />
            </fieldset>
          )}
          {selected && (
            <ContractForm offer={selected} previousPrice={previousPrice} loading={contracting || reusing}
              onSubmit={handleContract} onCancel={() => chooseOffer(null)} />
          )}
          <QuotationHistory refreshKey={refreshKey} onReuse={reuseQuotation} reuseDisabled={loading || contracting || reusing} />
          <TrackingPanel shipment={shipment} lookup={lookup} />
          <ShipmentHistory refreshKey={shipmentRefreshKey} onTrack={(code) => setLookup((l) => ({ code, nonce: (l?.nonce ?? 0) + 1 }))} />
        </div>
        <ProviderStatus refreshKey={refreshKey} />
      </div>
    </main>
  );
}
