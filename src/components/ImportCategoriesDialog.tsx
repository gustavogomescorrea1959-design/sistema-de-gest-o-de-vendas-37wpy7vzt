import { useRef, useState } from 'react'
import { Upload, Loader2, FileSpreadsheet, CheckCircle2, AlertCircle } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { parseCategoryXlsx } from '@/lib/category-xlsx'
import { upsertCategoryMapEntry, type CategoryMapEntry } from '@/services/product-category-map'

interface ImportCategoriesDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onImported: () => void
}

interface ImportSummary {
  created: number
  updated: number
  skipped: number
  semCategoria: string[]
}

export function ImportCategoriesDialog({
  open,
  onOpenChange,
  onImported,
}: ImportCategoriesDialogProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [importing, setImporting] = useState(false)
  const [summary, setSummary] = useState<ImportSummary | null>(null)
  const [error, setError] = useState<string | null>(null)

  const reset = () => {
    setFile(null)
    setSummary(null)
    setError(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  const handleClose = (next: boolean) => {
    if (!next) reset()
    onOpenChange(next)
  }

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSummary(null)
    setError(null)
    const selected = e.target.files?.[0] ?? null
    setFile(selected)
  }

  const handleImport = async () => {
    if (!file) return
    setImporting(true)
    setError(null)
    setSummary(null)
    try {
      const parsed = await parseCategoryXlsx(file)
      const semCategoria: string[] = []
      let created = 0
      let updated = 0
      for (const row of parsed.rows) {
        const result = await upsertCategoryMapEntry(row.categoria, row.grupo_saipos)
        if (result === 'created') created++
        else updated++
        if (row.categoria === 'Sem categoria') semCategoria.push(row.grupo_saipos)
      }
      setSummary({
        created,
        updated,
        skipped: parsed.skipped,
        semCategoria,
      })
      onImported()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao importar a planilha.')
    } finally {
      setImporting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5" />
            Importar categorias (XLSX)
          </DialogTitle>
          <DialogDescription>
            Selecione a planilha com as colunas "Categorias" (coluna A, preenchida só na primeira
            linha de cada bloco) e "Classificados pelo Saipos" (coluna B). Cada grupo do Saipos será
            vinculado à categoria do bloco correspondente.
          </DialogDescription>
        </DialogHeader>

        {error && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {summary && (
          <Alert className="border-green-500 bg-green-50 text-green-800">
            <CheckCircle2 className="h-4 w-4" />
            <AlertDescription>
              Importação concluída: {summary.created} novo(s) mapeamento(s), {summary.updated}{' '}
              atualizado(s)
              {summary.skipped > 0 ? `, ${summary.skipped} linha(s) em branco ignorada(s)` : ''}.
              {summary.semCategoria.length > 0 && (
                <> Sem categoria: {summary.semCategoria.join(', ')}.</>
              )}
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-2">
          <Label htmlFor="category-xlsx-input">Arquivo da planilha (.xlsx)</Label>
          <input
            ref={fileInputRef}
            id="category-xlsx-input"
            type="file"
            accept=".xlsx,.xls"
            onChange={handleFileChange}
            className="block w-full cursor-pointer rounded-md border border-input bg-background px-3 py-2 text-sm file:mr-3 file:rounded-md file:border-0 file:bg-primary file:px-3 file:py-1 file:text-sm file:font-medium file:text-primary-foreground"
          />
          {file && <p className="text-xs text-muted-foreground">Selecionado: {file.name}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => handleClose(false)} disabled={importing}>
            Fechar
          </Button>
          <Button onClick={handleImport} disabled={!file || importing}>
            {importing ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Importando…
              </>
            ) : (
              <>
                <Upload className="mr-2 h-4 w-4" />
                Importar
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// Re-export para o painel de listagem na página Produtos
export type { CategoryMapEntry }
