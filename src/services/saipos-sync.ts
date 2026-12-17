import pb from '@/lib/pocketbase/client'

export interface SaiposDiagnostic {
  statusCode?: number
  responseType?: string
  topLevelKeys?: string[]
  itemsLength?: number
  firstItemKeys?: string[]
  historyKeys?: string[]
  totalHistories?: number
  rawBodySnippet?: string
  /** Início do primeiro segmento de 15 dias consultado (ISO 8601). */
  segmentStart?: string
  /** Fim do primeiro segmento de 15 dias consultado (ISO 8601). */
  segmentEnd?: string
}

export interface SyncSaiposResult {
  success: boolean
  insertedCount: number
  updatedCount: number
  skippedCount: number
  /** Vendas ignoradas por pertencerem a outra loja (id_store != 29090). */
  skippedOtherStoreCount?: number
  /** Vendas puladas porque o parceiro (desc_store_partner) não foi reconhecido
   * pelo mapChannel (ex: "Ficha", "Salão", "Alecrim - Lanches - Saudáveis"). */
  skippedUnrecognizedPartnerCount?: number
  /** Quantos segmentos de até 15 dias o período foi dividido. */
  segments?: number
  /** Total de vendas brutas retornadas pelo /v1/search_sales. */
  totalSales?: number
  /** Nomes de parceiros (desc_store_partner) não reconhecidos pelo mapChannel.
   * Apenas diagnóstico informativo — os registros correspondentes são pulados. */
  unmappedPartners?: string[]
  diagnostic?: SaiposDiagnostic | null
  // Present quando a sincronização extrai itens mas falha ao salvar por erro
  // de validação (ex.: revenue/average_ticket em branco).
  validationError?: boolean
  validationMessage?: string
  error?: string
}

export interface SaiposTokenTest {
  valid: boolean
  message: string
  statusCode?: number
  responseBody?: string
  requestUrl?: string
  data?: unknown
  diagnostic?: SaiposDiagnostic | null
  errorType?: 'timeout' | 'connection' | 'auth' | 'notfound' | 'rate' | 'other'
}

export async function syncSaipos(startDate: string, endDate: string): Promise<SyncSaiposResult> {
  return pb.send('/backend/v1/sync-saipos', {
    method: 'POST',
    body: JSON.stringify({ startDate, endDate }),
    headers: { 'Content-Type': 'application/json' },
  })
}

export async function testSaiposToken(): Promise<SaiposTokenTest> {
  return pb.send('/backend/v1/sync-saipos/test', { method: 'GET' })
}

export interface SyncSaiposAll2026Result {
  success: boolean
  period: { startDate: string; endDate: string }
  insertedCount: number
  updatedCount: number
  skippedCount: number
  skippedOtherStoreCount?: number
  skippedUnrecognizedPartnerCount?: number
  segments?: number
  totalSales?: number
  saveErrors?: number
  months?: Array<{
    month: string
    inserted: number
    updated: number
    revenue: number
    orders: number
  }>
  unmappedPartners?: string[]
  diagnostic?: SaiposDiagnostic | null
  error?: string
}

// Dispara a sincronização em massa de 2026 no backend (até a data final informada).
// Reutiliza a mesma lógica do endpoint manual (segmentos de 15 dias, mesmos
// canais, filtros, tratamento de cancelados, id_store = 29090).
export async function syncSaiposAll2026(
  startDate = '2026-01-01',
  endDate = '2026-12-31',
): Promise<SyncSaiposAll2026Result> {
  return pb.send('/backend/v1/sync-saipos-all-2026', {
    method: 'POST',
    body: JSON.stringify({ startDate, endDate }),
    headers: { 'Content-Type': 'application/json' },
  })
}
