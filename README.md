# FreteWise

API de cotação de frete multi-transportadora: consulta provedores **em paralelo**, aplica regras de negócio (peso cubado, taxas, prazo) e devolve as opções ordenadas por preço e prazo — **sem deixar um provedor lento derrubar o checkout**.

![Tela do simulador](docs/screenshot.png)

## Destaques

- **Resultado parcial**: `Promise.allSettled` + timeout individual. Provedor fora do ar vira item em `failures`, nunca um 500.
- **Circuit breaker próprio** por provedor (fechado → aberto → meio-aberto), visível em `GET /provedores`.
- **Decorators** `withTimeout`, `withBreaker`, `withMetrics` aplicados pelo `ProviderRegistry` — impossível registrar provedor desprotegido.
- **Dinheiro em centavos (inteiro)**, com arredondamento explícito e testado.
- **Regras de precificação** como pipeline de funções puras (`rules.reduce`).
- Config por env validada com Zod no boot, logs pino com `correlationId`, métricas Prometheus em `/metrics`.
- **Persistência em PostgreSQL**: envios e histórico de cotações, com migrations versionadas. Sem Docker, usa Postgres embutido (PGlite) gravando em disco.

## Arquitetura

```
POST /cotacoes
   │
   ▼  Fastify (validação Zod)
QuotationService
   ├── resolve UF dos CEPs (ViaCEP → fallback por faixa de CEP)
   ├── cache (memória ou Redis) pela origem e destino resolvidos e pelos itens completos
   ├── Promise.allSettled sobre providers decorados:
   │       metrics( breaker( timeout( provider ) ) )
   │       ├── CorreiosProvider        (tabela simulada, fator 6000)
   │       ├── CsvTableProvider        (tabela CSV, fator 300 kg/m³)
   │       └── ExpressoHttpProvider    (API HTTP, opcional)
   ├── PricingRules: ad valorem → taxa por região → prazo por UF → frete grátis
   └── ordena por preço/prazo, marca "mais barato" e "mais rápido"
```

### Diagrama de sequência (provedor lento)

```mermaid
sequenceDiagram
    participant C as Checkout
    participant API as FreteWise
    participant Co as Correios
    participant T as Transportadora CSV
    participant E as Expresso (lento)
    C->>API: POST /cotacoes
    par em paralelo
        API->>Co: quote()
        Co-->>API: PAC, SEDEX
    and
        API->>T: quote()
        T-->>API: Rodoviário
    and
        API->>E: quote() (timeout 3s)
        Note over API,E: abort após 3s → breaker conta falha
    end
    API-->>C: 200 { offers: [...], failures: [expresso: TIMEOUT] }
    Note over API,E: após N falhas o breaker abre:<br/>próximas cotações nem chamam o Expresso (~1 ms)
```

## Provedores

| Id | Tipo | Fator de cubagem | Observações |
|----|------|------------------|-------------|
| `correios` | Tabela simulada em código | 6000 cm³/kg | PAC e SEDEX, até 30 kg, acréscimo por distância entre regiões |
| `transportadora-sul` | Tabela CSV (`apps/api/data/transportadora-sul.csv`) | 300 kg/m³ | Faixas de peso por UF origem → região destino |
| `expresso` | API HTTP (`EXPRESSO_API_URL`) | 6000 cm³/kg | Habilitado só se a env existir; mapeia reais → centavos |
| ViaCEP | API pública real | — | Resolve UF; se falhar, usa faixa de CEP estática |

## API

### `POST /cotacoes`

```json
{
  "origin": { "cep": "01310-100" },
  "destination": { "cep": "80010-000" },
  "items": [{ "weightGrams": 1200, "lengthCm": 30, "widthCm": 20, "heightCm": 10, "quantity": 1, "valueCents": 15000 }]
}
```

Resposta (valores em centavos):

```json
{
  "correlationId": "…",
  "offers": [
    { "providerId": "transportadora-sul", "service": "Rodoviário", "price": 2365, "deadlineDays": 3,
      "breakdown": { "base": 2290, "fees": [{ "name": "Ad valorem", "value": 75 }] } }
  ],
  "failures": [{ "providerId": "expresso", "code": "TIMEOUT", "reason": "Timeout após 3000ms" }],
  "cheapest": { "providerId": "transportadora-sul", "service": "Rodoviário" },
  "fastest": { "providerId": "transportadora-sul", "service": "Rodoviário" },
  "cached": false
}
```

Códigos de falha: `TIMEOUT`, `CIRCUIT_OPEN`, `UPSTREAM_ERROR`, `INVALID_RESPONSE`, `UNSUPPORTED_ROUTE`.

### Contratação e etiqueta — `POST /envios`

Mesmo corpo da cotação + `providerId`, `service`, `sender` e `recipient` (`name`, `street`, `number`, `complement?`, `city`).
O servidor consulta novamente os provedores durante a contratação, ignorando a leitura do cache de cotação. Usa o preço vigente e responde com 422 `OFFER_UNAVAILABLE` se a oferta estiver indisponível.
Para repetir uma tentativa após uma falha de rede, reenvie o mesmo corpo com o mesmo cabeçalho opcional `Idempotency-Key` (16 a 128 caracteres ASCII entre letras, dígitos, ponto, hífen e sublinhado). Se o envio já foi gravado, a API devolve o mesmo envio e a mesma etiqueta com HTTP 201. Reutilizar a chave com outro pedido retorna 409 `IDEMPOTENCY_CONFLICT`. O simulador gera uma chave por tentativa e a reaproveita para repetir o mesmo pedido enquanto a página estiver aberta.
Responde `201` com o envio, o código de rastreio (formato `AA00000000DBR`, com dígito verificador) e os links:

- `GET /envios/:codigo` — dados do envio
- `GET /envios/:codigo/etiqueta` — etiqueta **ZPL** (impressora térmica 10x15 cm) com código de barras, destinatário e remetente

### Rastreamento — `GET /rastreamento/:codigo`

Linha do tempo simulada e determinística, derivada da data de contratação e do prazo:
`POSTADO` → `EM_TRANSITO` (25% do prazo) → `SAIU_PARA_ENTREGA` (90%) → `ENTREGUE` (100%). Eventos do mais recente para o mais antigo.
Use `TRACKING_DAY_MS` para acelerar a simulação em demos (ex.: `60000` = 1 dia vira 1 minuto).

- `GET /envios?limit=20&offset=0` — envios contratados (mais recentes primeiro), paginado

### Histórico de cotações

O serviço registra cotações, acertos de cache e recotações para análise de preços e falhas. A resposta aguarda a gravação por até 100 ms. Depois disso, ela pode terminar em segundo plano. Falhas e o limite de 256 gravações pendentes podem deixar lacunas no histórico.

- `GET /cotacoes?limit=20&offset=0` — histórico paginado
- `GET /cotacoes/:correlationId` — uma cotação específica (ofertas, falhas, duração, se veio do cache)

O simulador permite abrir o histórico paginado e consultar as ofertas registradas, as falhas por provedor, a duração e o uso do cache. As ofertas da simulação atual e as do histórico podem ser ordenadas por preço ou prazo.

### Outras rotas
- `GET /provedores` — estado do breaker, latência média, chamadas e falhas.
- `GET /metrics` — formato Prometheus.
- `GET /health` — inclui o estado do banco; responde `503` se o banco estiver fora

Use `x-correlation-id` com até 100 caracteres entre letras ASCII, dígitos, ponto, hífen e sublinhado. A API gera um UUID quando o cabeçalho é omitido ou inválido. O identificador aparece no cabeçalho de resposta, nos logs da requisição e no corpo das respostas de cotação.

## Banco de dados

| Ambiente | Banco | Como |
|----------|-------|------|
| Produção / Docker | PostgreSQL 16 | `DATABASE_URL=postgres://…` (o `docker compose` já configura, com volume `pgdata`) |
| Dev local sem Docker | PGlite (Postgres em WASM) | Padrão quando não há `DATABASE_URL`; grava em `apps/api/data/pgdata` (ignorado pelo git) |
| Testes | PGlite em memória + PostgreSQL real no CI | `PGLITE_DATA_DIR=memory`; `TEST_DATABASE_URL` ativa os testes contra Postgres |

O mesmo SQL roda nos dois. As migrations (`apps/api/src/infra/db/migrations.ts`) são aplicadas automaticamente no boot, em transação, e registradas em `schema_migrations`. Nunca edite uma migration já publicada — crie uma nova versão.

Tabelas:
- `shipments` — envios contratados (preço em centavos `BIGINT`, endereços/itens/breakdown em `JSONB`), código de rastreio como chave e sequência `shipment_seq` para gerar códigos sem colisão entre reinícios.
- `quotations` — histórico de cotações por `correlation_id`.

## Regras de negócio (padrão)

| Regra | Valor |
|-------|-------|
| Ad valorem | 0,5% do valor declarado |
| Taxa por região | +15% Norte, +8% Nordeste |
| Prazo adicional | AM/RR/AP +3, AC/RO +2, PA +1 dias |
| Frete grátis | pedidos ≥ `FREE_SHIPPING_THRESHOLD_CENTS` (R$ 500) nos serviços econômicos |

## Desempenho

Execute `pnpm --filter @frete-wise/api load` para enviar **100 requisições por segundo durante 15 segundos**, com o Expresso travado. Para reproduzir o cenário de CEP lento, defina `CEP_DELAY_MS=1400` no ambiente antes de rodar o mesmo comando. O atraso afeta as consultas ao serviço de CEP com cache frio. O script verifica se cada resposta contém ofertas e registra a falha do Expresso.

| CEP com 1400 ms de atraso e Expresso travado | p95 | p99 | Erros |
|---------------------------------------------|----:|----:|------:|
| Antes do orçamento compartilhado | 3905 ms | 4374 ms | 0/1500 |
| Com orçamento compartilhado, carga isolada | **3109 ms** | 3118 ms | 0/1500 |
| Com orçamento compartilhado, junto com a cobertura | **3125 ms** | 3209 ms | 0/1500 |

Medições locais com Node.js 24, PGlite em memória e serviço de CEP simulado. A meta do cenário é p95 abaixo de 3500 ms.

O orçamento padrão de 3100 ms começa antes da resolução de CEP. Cada provedor recebe o menor valor entre seu timeout individual e o tempo restante. Quando o orçamento encurta a tentativa, a falha aparece na resposta sem penalizar o circuit breaker. Os logs de cotação registram os tempos de CEP, leitura do cache, provedores e serviço. O p95 também depende da carga do processo e das operações de persistência.

## Executando

```bash
pnpm install
cp .env.example .env         # opcional
pnpm dev:api                  # http://localhost:3000
pnpm dev:web                  # http://localhost:5173 (proxy /api → :3000)
pnpm test                     # testes da API e do front
pnpm coverage                 # cobertura da API e do front (mínimo 85% cada)
pnpm typecheck                # checagem estática da API e do front
pnpm build                    # compila a API e gera o bundle do front
cp .env.example .env && docker compose up   # API + PostgreSQL + Redis (defina POSTGRES_PASSWORD no .env)
```

## Testes

- **Unitários**: Money (sem erro de float), peso cubado (volume enorme, peso zero), regras, breaker com timers falsos, cache, decorators.
- **Contrato**: cada adapter valida resposta bruta → `Offer` com fixture gravada.
- **Banco**: dados sobrevivem a reinício (PGlite em disco), migrations idempotentes, rollback de transação, banco fora do ar não derruba a cotação, e o fluxo completo contra **PostgreSQL real** no CI.
- **Integração**: contratação com recotação no servidor, etiqueta ZPL, rastreamento avançando no tempo, 404/422/400, logs com `correlationId`.
- **Integração** (MSW): sucesso, lentidão acima do timeout, 500, resposta malformada, erro de rede, breaker abrindo, ViaCEP fora do ar, cache.
- **Concorrência e recuperação**: reenvio idempotente, recuperação após oferta indisponível, cancelamento do provedor, consultas simultâneas ao ViaCEP, respostas fora de ordem na interface e saturação das gravações do histórico.
- **Serviços reais no CI**: `TEST_DATABASE_URL` ativa os testes de PostgreSQL e `TEST_REDIS_URL` ativa o teste de gravação e expiração no Redis. Os testes de PostgreSQL criam e removem um schema próprio.
- Use `pnpm coverage` para medir os resultados da revisão local. A suíte exige 85% de linhas, funções e instruções e 80% de ramificações.

### Front (`apps/web`)

Vitest + jsdom + Testing Library, com `fetch` mockado:

- **QuoteForm**: envio de CEPs e itens (conversão de reais para centavos), adicionar/remover itens, estado de carregamento.
- **OfferTable**: ordem das ofertas, badges "mais barato"/"mais rápido", breakdown de taxas, "Grátis", aviso de resultado parcial, cache e rota sem ofertas.
- **ProviderStatus**: estados do breaker (fechado/aberto/meio-aberto), API indisponível, polling a cada 5 s e recarga ao cotar.
- **ContractForm / TrackingPanel**: dados de remetente e destinatário, link da etiqueta, linha do tempo, busca por código e erros.
- **App**: fluxo completo de cotação → contratação → rastreamento, erro de validação vindo da API e falha de rede.
- **api.ts**: cliente HTTP e formatação em BRL.

## Estrutura

```
apps/api/src
├── domain/     money, package (peso cubado), quote, regions, errors
├── providers/  correios, csv-table, expresso-http, decorators/, registry
├── services/   quotation.service, pricing-rules, shipment.service, label (ZPL)
├── infra/      breaker, cache, http, cep-resolver, logger, db/ (conexão + migrations), shipment-store, quotation-store
└── routes/     cotacoes, envios, provedores, health
apps/web/src    App, components/QuoteForm, OfferTable, ContractForm, TrackingPanel, ShipmentHistory, ProviderStatus
```

## Pré-requisitos

- Node.js 22+
- pnpm 10+ (`corepack enable`)
- Docker (opcional, para executar API, PostgreSQL e Redis pelo Compose)

## Variáveis de ambiente

Veja `.env.example`. Todas têm valor padrão e são validadas no boot — um valor inválido derruba a aplicação na inicialização com mensagem clara.

| Variável | Padrão | Descrição |
|----------|--------|-----------|
| `PORT` | 3000 | Porta HTTP |
| `HOST` | 127.0.0.1 | Endereço de escuta da API; o Compose usa 0.0.0.0 dentro do contêiner e publica a porta no loopback |
| `LOG_LEVEL` | info | Nível de log pino |
| `PROVIDER_TIMEOUT_MS` | 3000 | Timeout individual por provedor |
| `QUOTE_BUDGET_MS` | 3100 | Orçamento compartilhado para CEP, leitura do cache e consulta aos provedores |
| `BREAKER_FAILURE_THRESHOLD` | 5 | Falhas consecutivas para abrir o breaker |
| `BREAKER_RESET_MS` | 30000 | Tempo aberto antes de ir para meio-aberto |
| `CACHE_TTL_MS` | 300000 | TTL do cache de cotação (0 desliga) |
| `REDIS_URL` | — | Usa Redis como cache; sem ela, cache em memória |
| `CEP_API_URL` | ViaCEP | API de CEP |
| `CEP_TIMEOUT_MS` | 1500 | Timeout da consulta de cada CEP; as duas consultas rodam em paralelo |
| `EXPRESSO_API_URL` | — | Habilita o provedor HTTP `expresso` |
| `FREE_SHIPPING_THRESHOLD_CENTS` | 50000 | Valor mínimo do pedido para frete grátis |
| `TRACKING_DAY_MS` | 86400000 | Duração simulada de 1 dia no rastreamento |
| `DATABASE_URL` | — | PostgreSQL; sem ela usa PGlite |
| `PGLITE_DATA_DIR` | `./data/pgdata` | Pasta do PGlite (`memory` = sem persistência) |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | — | Usadas pelo `docker compose`; defina a senha no seu `.env` |

Nunca versione `.env` — o `.gitignore` já bloqueia `.env*` (exceto `.env.example`), chaves e certificados.

## Como adicionar um provedor

1. Crie uma classe que implemente `ShippingProvider` (`id`, `cubicFactor`, `quote()`), em `apps/api/src/providers/`.
2. Registre-a em `defaultProviders()` (`apps/api/src/container.ts`).
3. Timeout, circuit breaker e métricas são aplicados automaticamente pelo `ProviderRegistry` — o service não muda.
4. Adicione um teste de contrato com uma fixture da resposta bruta.

## Limitações conhecidas
- Contratação e rastreamento são **simulados** (não chamam APIs reais de transportadoras); os dados ficam salvos no banco.
- A demonstração local não tem autenticação. Use dados fictícios, pois os endpoints de histórico e etiqueta disponibilizam os dados cadastrados.

## Status

A API e o simulador cobrem os nove requisitos funcionais do planejamento. Contratação, etiqueta ZPL, histórico persistido e rastreamento simulado complementam o fluxo de cotação.

## Licença

Este projeto usa **licença dupla**. O texto completo está em [LICENSE](LICENSE).

- **Uso pessoal, educacional e não comercial:** livre, nos termos da licença MIT (mantenha o aviso de copyright).
- **Uso comercial:** exige licença comercial. Isso inclui usar em produto ou serviço comercial, vender acesso ou derivados, usar em atividades com fins lucrativos e implantar em empresas.

Contato para licença comercial: ma.polli@hotmail.com
