import pb from '@/lib/pocketbase/client'

export interface SyncProductsResult {
  ok: boolean
  totalItems: number
  daysSynced: number
  upserts: number
  unmappedCategories?: string[]
  error?: string
}

export interface SyncProductsAll2026Result {
  ok: boolean
  from: string
  to: string
  totalItems: number
  totalUpserts: number
  totalErrors: number
  unmappedCategories?: string[]
  error?: string
}

export interface SaiposProductsTokenTest {
  ok: boolean
  message: string
}

/** Sincroniza os itens vendidos da Saipos para um período (máx. 15 dias por chamada). */
export async function syncSaiposProducts(from: string, to: string): Promise<SyncProductsResult> {
  return pb.send('/backend/v1/sync-saipos-products', {
    method: 'POST',
    body: JSON.stringify({ startDate: from, endDate: to }),
    headers: { 'Content-Type': 'application/json' },
  })
}

/** Sincroniza 01/01/2026 até hoje — fatias de 15 dias, sequenciais (como o sync de vendas). */
export async function syncSaiposProductsAll2026(
  startDate = '2026-01-01',
  endDate = '2026-12-31',
): Promise<SyncProductsAll2026Result> {
  // Usa a MESMA rota de período único: o hook já aceita o ano inteiro
  // internamente (segmenta em chunks de 15 dias). A rota
  // /backend/v1/sync-saipos-products-all-2026 não existe para produtos.
  return pb.send('/backend/v1/sync-saipos-products', {
    method: 'POST',
    body: JSON.stringify({ startDate, endDate }),
    headers: { 'Content-Type': 'application/json' },
  })
}

/** Testa o token Saipos contra o endpoint de itens vendidos. */
export async function testSaiposProductsToken(): Promise<SaiposProductsTokenTest> {
  return pb.send('/backend/v1/sync-saipos-products/test-token', { method: 'GET' })
}
