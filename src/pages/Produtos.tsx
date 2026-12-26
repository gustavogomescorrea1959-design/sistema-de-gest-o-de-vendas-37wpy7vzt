import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { format, parseISO } from 'date-fns'
import { ptBR } from 'date-fns/locale'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  ChevronDown,
  ChevronRight,
  FileSpreadsheet,
  RefreshCw,
  UtensilsCrossed,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useToast } from '@/hooks/use-toast'
import { useAuth } from '@/hooks/use-auth'
import { ImportCategoriesDialog } from '@/components/ImportCategoriesDialog'
import {
  fetchCategoryMap,
  recategorizeProducts,
  type CategoryMapEntry,
} from '@/services/product-category-map'
import {
  buildProductTable,
  currentMonthYm,
  currentYear,
  fetchProductSales,
  formatBRL,
  formatQty,
  lastDayWithSale,
  yearEnd,
  yearStart,
} from '@/services/product-sales'
import { syncSaiposProducts, syncSaiposProductsAll2026 } from '@/services/saipos-products-sync'
import { useRealtime } from '@/hooks/use-realtime'

const CURRENT_YEAR = currentYear()

function toISODate(d: Date): string {
  return format(d, 'yyyy-MM-dd')
}

function brLabel(iso: string): string {
  try {
    return format(parseISO(`${iso}T12:00:00`), 'dd/MM/yyyy', { locale: ptBR })
  } catch {
    return iso
  }
}

export function Produtos() {
  const { isAdmin } = useAuth()
  const { toast } = useToast()
  useRealtime('product_sales', () => reload(), true)

  const [from, setFrom] = useState<string>(yearStart())
  const [to, setTo] = useState<string>(lastDayWithSale(currentMonthYm()))
  const [records, setRecords] = useState<Awaited<ReturnType<typeof fetchProductSales>>>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [syncOpen, setSyncOpen] = useState(false)
  const [syncFrom, setSyncFrom] = useState<string>(yearStart())
  const [syncTo, setSyncTo] = useState<string>(lastDayWithSale(currentMonthYm()))
  const [syncing, setSyncing] = useState(false)
  const [currentSyncLabel, setCurrentSyncLabel] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const [importOpen, setImportOpen] = useState(false)
  const [categoryMap, setCategoryMap] = useState<CategoryMapEntry[]>([])
  const [applyOpen, setApplyOpen] = useState(false)
  const [applyFrom, setApplyFrom] = useState('2026-11-01')
  const [applyTo, setApplyTo] = useState('2026-11-30')
  const [applying, setApplying] = useState(false)
  const [mapLoading, setMapLoading] = useState(false)

  const reload = useCallback(() => {
    setTick((t) => t + 1)
  }, [])

  useEffect(() => {
    if (!isAdmin) return
    let cancelled = false
    setMapLoading(true)
    fetchCategoryMap()
      .then((rows) => {
        if (!cancelled) setCategoryMap(rows)
      })
      .catch(() => {
        if (!cancelled) setCategoryMap([])
      })
      .finally(() => {
        if (!cancelled) setMapLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [isAdmin, importOpen, tick])

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      setLoadError(null)
      try {
        const data = await fetchProductSales(from, to)
        if (!cancelled) setRecords(data)
      } catch (e: unknown) {
        if (!cancelled) {
          setRecords([])
          const err = e as { message?: string }
          setLoadError(err?.message || 'Não foi possível carregar os dados.')
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [from, to, tick])

  const table = useMemo(() => buildProductTable(records), [records])

  // Ao carregar os dados, abre por padrão as categorias que têm dados
  useEffect(() => {
    if (table.groups.length > 0) {
      setExpanded((prev) => {
        const next = { ...prev }
        for (const g of table.groups) {
          if (!(g.category in next)) next[g.category] = true
        }
        return next
      })
    }
  }, [table.groups])

  const quickRange = (start: string, end: string) => {
    setFrom(start)
    setTo(end)
  }

  const currentMonthStart = `${currentMonthYm()}-01`

  const handleSync = async () => {
    setSyncing(true)
    setCurrentSyncLabel(`${brLabel(syncFrom)} – ${brLabel(syncTo)}`)
    try {
      const res = await syncSaiposProducts(syncFrom, syncTo)
      if (res.ok) {
        toast({
          title: 'Sincronização concluída',
          description: `${res.totalItems} itens vendidos processados (${res.daysSynced} dias).`,
        })
      } else {
        toast({
          title: 'Sincronização com problemas',
          description: res.error || 'Verifique os logs do backend.',
          variant: 'destructive',
        })
      }
      setSyncOpen(false)
      setFrom(syncFrom)
      setTo(syncTo)
      reload()
    } catch (e: unknown) {
      const err = e as { message?: string }
      toast({
        title: 'Erro na sincronização',
        description: err?.message || 'Tente novamente.',
        variant: 'destructive',
      })
    } finally {
      setSyncing(false)
      setCurrentSyncLabel(null)
    }
  }

  const handleApplyCategories = async () => {
    setApplying(true)
    try {
      const res = await recategorizeProducts(applyFrom, applyTo)
      if (res.ok) {
        toast({
          title: 'Categorias aplicadas',
          description: `${res.updatedTotal} registro(s) categorizado(s) de ${brLabel(res.startDate || applyFrom)} a ${brLabel(res.endDate || applyTo)}. ${
            res.syncedDays != null
              ? `${res.syncedDays} dia(s) re-sincronizado(s) da Saipos (${res.totalItemsFetched ?? 0} itens; ${res.inserted ?? 0} novos, ${res.updated ?? 0} atualizados).`
              : ''
          }${
            res.unmappedGroups && res.unmappedGroups.length > 0
              ? ` Grupos sem mapeamento: ${res.unmappedGroups.join(', ')}.`
              : ''
          }`,
        })
        setApplyOpen(false)
        setFrom(applyFrom)
        setTo(applyTo)
        reload()
      } else {
        toast({
          title: 'Falha ao aplicar categorias',
          description: res.error || 'Verifique os logs do backend.',
          variant: 'destructive',
        })
      }
    } catch (e: unknown) {
      const err = e as { message?: string }
      toast({
        title: 'Erro ao aplicar categorias',
        description: err?.message || 'Tente novamente.',
        variant: 'destructive',
      })
    } finally {
      setApplying(false)
    }
  }

  const handleSyncAll2026 = async () => {
    setSyncing(true)
    setCurrentSyncLabel(`01/01/${CURRENT_YEAR} – ${brLabel(lastDayWithSale(currentMonthYm()))}`)
    try {
      const res = await syncSaiposProductsAll2026(yearStart(), yearEnd())
      if (res.ok) {
        toast({
          title: 'Sincronização 2026 concluída',
          description: `${res.totalItems} itens vendidos processados de ${res.from} a ${res.to}.`,
        })
      } else {
        toast({
          title: 'Sincronização com problemas',
          description: res.error || 'Verifique os logs do backend.',
          variant: 'destructive',
        })
      }
      setSyncOpen(false)
      setFrom(yearStart())
      setTo(lastDayWithSale(currentMonthYm()))
      reload()
    } catch (e: unknown) {
      const err = e as { message?: string }
      toast({
        title: 'Erro na sincronização',
        description: err?.message || 'Tente novamente.',
        variant: 'destructive',
      })
    } finally {
      setSyncing(false)
      setCurrentSyncLabel(null)
    }
  }

  const toggleCategory = (cat: string) => {
    setExpanded((prev) => ({ ...prev, [cat]: !prev[cat] }))
  }

  const hasData = table.groups.length > 0

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
            <UtensilsCrossed className="h-6 w-6 text-primary" aria-hidden="true" />
            Produtos
          </h1>
          <p className="text-sm text-muted-foreground">
            Itens vendidos por categoria e canal de vendas (dados Saipos).
          </p>
        </div>
        {isAdmin && (
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setSyncOpen(true)} disabled={syncing}>
              <RefreshCw
                className={cn('mr-2 h-4 w-4', syncing && 'animate-spin')}
                aria-hidden="true"
              />
              Sincronizar produtos
            </Button>
            <Button variant="outline" onClick={() => setImportOpen(true)}>
              <FileSpreadsheet className="mr-2 h-4 w-4" aria-hidden="true" />
              Importar categorias (XLSX)
            </Button>
            <Button variant="outline" onClick={() => setApplyOpen(true)} disabled={applying}>
              {applying ? (
                <>
                  <RefreshCw className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                  Aplicando…
                </>
              ) : (
                'Aplicar categorias (Novembro/26)'
              )}
            </Button>
          </div>
        )}
      </div>

      {isAdmin && (
        <Card>
          <CardHeader>
            <CardTitle>Categorias (mapeamento Saipos)</CardTitle>
            <CardDescription>
              Mapeamento lido em runtime do banco (collection product_category_map), alimentado pela
              planilha XLSX importada.{' '}
              {mapLoading ? 'Carregando…' : `${categoryMap.length} grupo(s) mapeado(s) no total.`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {categoryMap.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nenhum mapeamento importado ainda. Use "Importar categorias (XLSX)" para enviar a
                planilha — o sync e a recategorização passam a usar o mapeamento automaticamente.
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {categoryMap.map((m) => (
                  <span
                    key={m.id}
                    className="inline-flex items-center rounded-full border bg-muted/40 px-2.5 py-0.5 text-xs"
                  >
                    <span className="font-medium">{m.grupo_saipos}</span>
                    <span className="mx-1 text-muted-foreground">→</span>
                    <span className="text-muted-foreground">{m.categoria}</span>
                  </span>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Período</CardTitle>
          <CardDescription>
            De {brLabel(from)} a {brLabel(to)}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
            <div className="space-y-1.5">
              <Label htmlFor="prod-from">De</Label>
              <Input
                id="prod-from"
                type="date"
                value={from}
                min={yearStart()}
                max={yearEnd()}
                onChange={(e) => setFrom(e.target.value)}
                className="w-[180px]"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="prod-to">Até</Label>
              <Input
                id="prod-to"
                type="date"
                value={to}
                min={from}
                max={yearEnd()}
                onChange={(e) => setTo(e.target.value)}
                className="w-[180px]"
              />
            </div>
            <Button onClick={reload} disabled={loading}>
              Aplicar período
            </Button>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => quickRange(yearStart(), yearEnd())}>
              Jan–Dez {CURRENT_YEAR}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => quickRange(currentMonthStart, lastDayWithSale(currentMonthYm()))}
            >
              Mês atual
            </Button>
            {Number(currentMonthYm().slice(5, 7)) > 1 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  const prevYm = `${CURRENT_YEAR}-${String(
                    Number(currentMonthYm().slice(5, 7)) - 1,
                  ).padStart(2, '0')}`
                  const lastDay = new Date(
                    Date.UTC(Number(prevYm.slice(0, 4)), Number(prevYm.slice(5, 7)), 0),
                  )
                    .toISOString()
                    .slice(0, 10)
                  quickRange(`${prevYm}-01`, lastDay)
                }}
              >
                Mês anterior
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {loadError && (
        <Card className="border-destructive">
          <CardContent className="pt-6 text-sm text-destructive">
            Erro ao carregar dados: {loadError}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Itens vendidos por categoria</CardTitle>
          <CardDescription>
            Hierarquia Categoria → Produto → Canal (quantidade e valor).
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="space-y-2">
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-8 w-full" />
              ))}
            </div>
          ) : loadError ? (
            <p className="py-8 text-center text-sm text-destructive">{loadError}</p>
          ) : !hasData ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              Nenhum dado de produtos sincronizado para o período selecionado.
              {isAdmin && ' Use o botão "Sincronizar produtos" para buscar os dados na Saipos.'}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="min-w-[220px]">Categoria / Produto</TableHead>
                    {table.channels.map((ch) => (
                      <TableHead key={ch} className="text-right whitespace-nowrap">
                        {ch}
                      </TableHead>
                    ))}
                    <TableHead className="text-right whitespace-nowrap">Total Geral</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {table.groups.map((g) => {
                    const isOpen = expanded[g.category] ?? false
                    return (
                      <Fragment key={`cat-${g.category}`}>
                        <TableRow className="bg-muted/50 font-semibold">
                          <TableCell>
                            <button
                              type="button"
                              onClick={() => toggleCategory(g.category)}
                              aria-expanded={isOpen}
                              className="inline-flex items-center gap-1.5 rounded-sm text-left font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                            >
                              {isOpen ? (
                                <ChevronDown className="h-4 w-4" aria-hidden="true" />
                              ) : (
                                <ChevronRight className="h-4 w-4" aria-hidden="true" />
                              )}
                              {g.category}
                            </button>
                          </TableCell>
                          {table.channels.map((ch) => {
                            const cell = g.cells[ch]
                            return (
                              <TableCell key={ch} className="text-right whitespace-nowrap">
                                {cell ? (
                                  <>
                                    {formatQty(cell.qty)}
                                    <br />
                                    <span className="text-xs font-normal text-muted-foreground">
                                      {formatBRL(cell.value)}
                                    </span>
                                  </>
                                ) : (
                                  <span className="text-muted-foreground">–</span>
                                )}
                              </TableCell>
                            )
                          })}
                          <TableCell className="text-right whitespace-nowrap">
                            {formatQty(g.totalQty)}
                            <br />
                            <span className="text-xs font-normal text-muted-foreground">
                              {formatBRL(g.totalValue)}
                            </span>
                          </TableCell>
                        </TableRow>
                        {isOpen &&
                          g.products.map((p) => (
                            <TableRow key={`prod-${g.category}-${p.product}`}>
                              <TableCell className="pl-10">{p.product}</TableCell>
                              {table.channels.map((ch) => {
                                const cell = p.cells[ch]
                                return (
                                  <TableCell key={ch} className="text-right whitespace-nowrap">
                                    {cell ? (
                                      <>
                                        {formatQty(cell.qty)}
                                        <br />
                                        <span className="text-xs text-muted-foreground">
                                          {formatBRL(cell.value)}
                                        </span>
                                      </>
                                    ) : (
                                      <span className="text-muted-foreground">–</span>
                                    )}
                                  </TableCell>
                                )
                              })}
                              <TableCell className="text-right whitespace-nowrap">
                                {formatQty(p.totalQty)}
                                <br />
                                <span className="text-xs text-muted-foreground">
                                  {formatBRL(p.totalValue)}
                                </span>
                              </TableCell>
                            </TableRow>
                          ))}
                      </Fragment>
                    )
                  })}
                  <TableRow className="bg-primary/10 font-bold">
                    <TableCell>Total Geral</TableCell>
                    {table.channels.map((ch) => {
                      let qty = 0
                      let value = 0
                      for (const g of table.groups) {
                        const c = g.cells[ch]
                        if (c) {
                          qty += c.qty
                          value += c.value
                        }
                      }
                      return (
                        <TableCell key={ch} className="text-right whitespace-nowrap">
                          {qty > 0 ? (
                            <>
                              {formatQty(qty)}
                              <br />
                              <span className="text-xs font-normal">{formatBRL(value)}</span>
                            </>
                          ) : (
                            '–'
                          )}
                        </TableCell>
                      )
                    })}
                    <TableCell className="text-right whitespace-nowrap">
                      {formatQty(table.totalQty)}
                      <br />
                      <span className="text-xs font-normal">{formatBRL(table.totalValue)}</span>
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={syncOpen} onOpenChange={(o) => !syncing && setSyncOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Sincronizar itens vendidos (Saipos)</DialogTitle>
            <DialogDescription>
              Busca os itens vendidos do período na Saipos e grava por data, produto e canal.
              Períodos acima de 15 dias são divididos automaticamente.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
              <div className="space-y-1.5">
                <Label htmlFor="sync-from">De</Label>
                <Input
                  id="sync-from"
                  type="date"
                  value={syncFrom}
                  min={yearStart()}
                  max={yearEnd()}
                  onChange={(e) => setSyncFrom(e.target.value)}
                  className="w-[180px]"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sync-to">Até</Label>
                <Input
                  id="sync-to"
                  type="date"
                  value={syncTo}
                  min={syncFrom}
                  max={yearEnd()}
                  onChange={(e) => setSyncTo(e.target.value)}
                  className="w-[180px]"
                />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={syncing}
                onClick={() => {
                  setSyncFrom(yearStart())
                  setSyncTo(lastDayWithSale(currentMonthYm()))
                }}
              >
                Jan {CURRENT_YEAR} – hoje
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={syncing}
                onClick={() => {
                  setSyncFrom(currentMonthStart)
                  setSyncTo(lastDayWithSale(currentMonthYm()))
                }}
              >
                Mês atual
              </Button>
            </div>
            {currentSyncLabel && (
              <p className="text-sm text-muted-foreground">
                Sincronizando {currentSyncLabel}... isso pode levar alguns minutos.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSyncOpen(false)} disabled={syncing}>
              Cancelar
            </Button>
            <Button onClick={handleSync} disabled={syncing}>
              {syncing ? (
                <>
                  <RefreshCw className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                  Sincronizando...
                </>
              ) : (
                'Sincronizar período'
              )}
            </Button>
            <Button onClick={handleSyncAll2026} disabled={syncing} variant="secondary">
              Sincronizar todo o ano
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {isAdmin && (
        <>
          <ImportCategoriesDialog
            open={importOpen}
            onOpenChange={setImportOpen}
            onImported={() => reload()}
          />

          <Dialog open={applyOpen} onOpenChange={(o) => !applying && setApplyOpen(o)}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Aplicar categorias</DialogTitle>
                <DialogDescription>
                  Reprocessa os registros do período informado usando o mapeamento atual. Os demais
                  meses não são alterados. O período INTEIRO é re-sincronizado da Saipos antes de
                  aplicar (uma chamada por dia, com pausas/retry contra 429) — mesmo que ainda não
                  haja dados no banco. Pode levar alguns minutos.
                </DialogDescription>
              </DialogHeader>
              <div className="flex flex-col gap-4 py-2 sm:flex-row sm:items-end">
                <div className="space-y-1.5">
                  <Label htmlFor="apply-from">De</Label>
                  <Input
                    id="apply-from"
                    type="date"
                    value={applyFrom}
                    onChange={(e) => setApplyFrom(e.target.value)}
                    className="w-[180px]"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="apply-to">Até</Label>
                  <Input
                    id="apply-to"
                    type="date"
                    value={applyTo}
                    onChange={(e) => setApplyTo(e.target.value)}
                    className="w-[180px]"
                  />
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setApplyOpen(false)} disabled={applying}>
                  Cancelar
                </Button>
                <Button onClick={handleApplyCategories} disabled={applying || mapLoading}>
                  {applying ? (
                    <>
                      <RefreshCw className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                      Aplicando…
                    </>
                  ) : (
                    'Aplicar'
                  )}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}
    </div>
  )
}
