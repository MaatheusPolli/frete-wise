import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // PGlite (Postgres em WASM) leva ~1-2 s para iniciar
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // PGlite inicializa um runtime WASM por arquivo de integração. Executar
    // vários deles ao mesmo tempo torna a suíte dependente da carga da máquina
    // e pode estourar o timeout, embora cada fluxo seja válido isoladamente.
    fileParallelism: false,
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/server.ts'],
      thresholds: { lines: 85, functions: 85, statements: 85, branches: 80 },
    },
  },
});
