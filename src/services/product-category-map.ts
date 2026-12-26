import pb from '@/lib/pocketbase/client'

export interface CategoryMapEntry {
  id: string
  categoria: string
  grupo_saipos: string
}

export interface RecategorizeResult {
  ok: boolean
  startDate?: string
  endDate?: string
  syncedDays?: number
  failedDays?: number
  totalItemsFetched?: number
  inserted?: number
  updated?: number
  saveErrors?: number
  recordsProcessed?: number
  updatedTotal?: number
  stillNoCategory?: number
  unmappedGroups?: string[]
  dayLog?: string[]
  error?: string
  partial?: {
    syncedDays: number
    failedDays: number
    inserted: number
    updated: number
  }
}

/** Lista o mapeamento atual categoria → grupo Saipos (lido em runtime do banco). */
export async function fetchCategoryMap(): Promise<CategoryMapEntry[]> {
  const list = await pb.collection('product_category_map').getFullList<CategoryMapEntry>({
    sort: 'categoria, grupo_saipos',
    requestKey: null,
  })
  return list
}

/** Upsert de um par categoria → grupo Saipos (chave única: grupo_saipos). */
export async function upsertCategoryMapEntry(
  categoria: string,
  grupoSaipos: string,
): Promise<'created' | 'updated'> {
  const existing = await pb
    .collection('product_category_map')
    .getFirstListItem<CategoryMapEntry>(`grupo_saipos = "${grupoSaipos.replace(/"/g, '\\"')}"`, {
      requestKey: null,
    })
    .catch(() => null)

  if (existing) {
    await pb.collection('product_category_map').update(existing.id, { categoria })
    return 'updated'
  }
  await pb.collection('product_category_map').create({ categoria, grupo_saipos: grupoSaipos })
  return 'created'
}

/** Aplica o mapeamento atual a um período (default: 01/11/2026–30/11/2026). */
export async function recategorizeProducts(
  startDate: string,
  endDate: string,
): Promise<RecategorizeResult> {
  return pb.send('/backend/v1/recategorize-products', {
    method: 'POST',
    body: JSON.stringify({ startDate, endDate }),
    headers: { 'Content-Type': 'application/json' },
  })
}
