import pb from '../lib/pocketbase/client'

export interface ProductSaleRecord {
  id: string
  date: string
  product: string
  /** Categoria efetiva (mapeamento da planilha). Preferir category_name. */
  category: string
  /** Categoria real em texto (campo novo; inclui categorias fora do select legado). */
  category_name?: string
  /** Grupo/categoria original informado pela Saipos (quando disponível). */
  source_category?: string
  channel: string
  quantity: number
  value: number
  updated?: string
}

/** Categoria efetiva do registro: category_name (texto, mapeamento atual) → category (select legado). */
export function effectiveCategory(r: ProductSaleRecord): string {
  return (r.category_name || r.category || 'Sem categoria').trim()
}

const MONTHS_PT = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
]

export const PRODUCT_CATEGORIES = [
  'Refeições',
  'Lanches',
  'Congelados',
  'Bebidas',
  'Sobremesas',
  'Combos',
  'Sem categoria',
] as const

export function formatBRL(v: number): string {
  return v.toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
    minimumFractionDigits: 2,
  })
}

export function formatQty(v: number): string {
  return v.toLocaleString('pt-BR', { maximumFractionDigits: 0 })
}

export function formatMonthLabel(ym: string): string {
  const [ys, ms] = ym.split('-')
  return `${MONTHS_PT[Number(ms) - 1]}/${ys.slice(2)}`
}

export function formatDayLabel(iso: string): string {
  const [, ms, ds] = iso.split('-')
  return `${ds}/${ms}`
}

export function lastDayOfMonth(ym: string): string {
  const [ys, ms] = ym.split('-').map(Number)
  const d = new Date(Date.UTC(ys, ms, 0))
  return d.toISOString().slice(0, 10)
}

/** Último dia com venda no mês em curso: hoje se o mês é o atual, senão o último dia do mês. */
export function lastDayWithSale(ym: string): string {
  const today = new Date().toISOString().slice(0, 10)
  const last = lastDayOfMonth(ym)
  return today < last ? today : last
}

export function monthOf(date: string): string {
  return date.slice(0, 7)
}

// ---------------------------------------------------------------------------
// Datas: primeiro/último dia com venda de 2026 (como o Histórico)
// ---------------------------------------------------------------------------

const CURRENT_YEAR = '2026'

export function currentYear(): string {
  return CURRENT_YEAR
}

export function yearStart(): string {
  return `${CURRENT_YEAR}-01-01`
}

export function yearEnd(): string {
  return `${CURRENT_YEAR}-12-31`
}

export function currentMonthYm(): string {
  return new Date().toISOString().slice(0, 7)
}

// ---------------------------------------------------------------------------
// Busca dos registros por período
// ---------------------------------------------------------------------------

export async function fetchProductSales(from: string, to: string): Promise<ProductSaleRecord[]> {
  const out: ProductSaleRecord[] = []
  let page = 1
  // Paginação com limite alto; loop até acabar.
  for (;;) {
    const res = await pb.collection('product_sales').getList(page, 500, {
      filter: `date >= "${from}" && date <= "${to}"`,
      sort: 'date, product, channel',
      // $autoCancel deixa de valer quando a resposta chega; cada página é
      // uma request nova, sem cancelamento entre páginas.
      requestKey: null,
    })
    out.push(...(res.items as unknown as ProductSaleRecord[]))
    if (page >= res.totalPages) break
    page++
  }
  return out
}

// ---------------------------------------------------------------------------
// Agregação: Categoria → Produto → Canal (Quantidade / Valor)
// ---------------------------------------------------------------------------

export interface ChannelCell {
  qty: number
  value: number
}

export interface ProductRow {
  product: string
  cells: Record<string, ChannelCell>
  totalQty: number
  totalValue: number
}

export interface CategoryGroup {
  category: string
  products: ProductRow[]
  cells: Record<string, ChannelCell>
  totalQty: number
  totalValue: number
}

export function buildProductTable(records: ProductSaleRecord[]): {
  groups: CategoryGroup[]
  channels: string[]
  totalQty: number
  totalValue: number
} {
  const channelOrder: string[] = []
  const channelSeen = new Set<string>()
  const groupsMap = new Map<string, CategoryGroup>()

  for (const r of records) {
    const cat = effectiveCategory(r)
    const prod = r.product || 'Sem produto'
    const chan = r.channel || 'Desconhecido'
    let g = groupsMap.get(cat)
    if (!g) {
      g = {
        category: cat,
        products: [],
        cells: {},
        totalQty: 0,
        totalValue: 0,
      }
      groupsMap.set(cat, g)
    }
    let p = g.products.find((x) => x.product === prod)
    if (!p) {
      p = { product: prod, cells: {}, totalQty: 0, totalValue: 0 }
      g.products.push(p)
    }
    if (!channelSeen.has(chan)) {
      channelSeen.add(chan)
      channelOrder.push(chan)
    }
    const cell = p.cells[chan] || { qty: 0, value: 0 }
    cell.qty += r.quantity
    cell.value += r.value
    p.cells[chan] = cell
    p.totalQty += r.quantity
    p.totalValue += r.value
    const gcell = g.cells[chan] || { qty: 0, value: 0 }
    gcell.qty += r.quantity
    gcell.value += r.value
    g.cells[chan] = gcell
    g.totalQty += r.quantity
    g.totalValue += r.value
  }

  // Ordena canais na ordem canônica (os 7 + fallbacks no fim)
  const canonical = [
    'iFood',
    'Cardápio Web',
    '99Food',
    'WhatsApp',
    'Telefone',
    'Central de Pedidos',
    'Loja / Restaurante',
  ]
  const channels = canonical.filter((c) => channelSeen.has(c))
  for (const c of channelOrder) if (!channels.includes(c)) channels.push(c)

  // Agrupa "Sem categoria" por último
  const cats = [...groupsMap.values()].sort((a, b) => {
    if (a.category === 'Sem categoria') return 1
    if (b.category === 'Sem categoria') return -1
    return a.category.localeCompare(b.category, 'pt-BR')
  })
  for (const g of cats) {
    g.products.sort((a, b) => b.totalValue - a.totalValue)
  }

  let totalQty = 0
  let totalValue = 0
  for (const g of cats) {
    totalQty += g.totalQty
    totalValue += g.totalValue
  }

  return { groups: cats, channels, totalQty, totalValue }
}

export function emptyCell(): ChannelCell {
  return { qty: 0, value: 0 }
}
