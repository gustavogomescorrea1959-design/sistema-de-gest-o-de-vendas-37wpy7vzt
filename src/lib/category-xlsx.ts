// Parser da planilha de categorias (XLSX) para product_category_map.
//
// Layout esperado (planilha montada a partir da configuração do Saipos):
//  - Coluna A ("Categorias"): a categoria do usuário — preenchida só na
//    PRIMEIRA linha de cada bloco; linhas em branco herdam a categoria
//    anterior (merge de células no Excel gera exatamente esse padrão).
//  - Coluna B ("Todos os Produtos" / "Classificados pelo Saipos"): o nome do
//    grupo/produto como classificado no Saipos.
//  - Linha 1 é cabeçalho e é ignorada.
//
// A planilha NUNCA é embutida no código: o arquivo é lido aqui, no cliente,
// e os pares (categoria, grupo) vão para a collection product_category_map.

import * as XLSX from 'xlsx'

export interface ParsedCategoryRow {
  categoria: string
  grupo_saipos: string
  row: number // nº da linha na planilha (1-based, para mensagens de erro)
}

export interface ParsedCategoryFile {
  rows: ParsedCategoryRow[]
  skipped: number // linhas sem grupo Saipos (em branco)
}

function normalizeHeader(s: unknown): string {
  return String(s ?? '')
    .trim()
    .toLowerCase()
}

/** Colapsa espaços múltiplos e corta bordas (grupos do Saipos têm 1 espaço simples). */
function normalizeCell(s: unknown): string {
  return String(s ?? '')
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

export async function parseCategoryXlsx(file: File): Promise<ParsedCategoryFile> {
  const buf = await file.arrayBuffer()
  let wb: XLSX.WorkBook
  try {
    wb = XLSX.read(buf, { type: 'array' })
  } catch {
    throw new Error(
      'Não foi possível ler o arquivo. Confirme que é uma planilha .xlsx válida do Excel.',
    )
  }
  const sheetName = wb.SheetNames[0]
  if (!sheetName) throw new Error('A planilha está vazia.')
  const sheet = wb.Sheets[sheetName]
  if (!sheet) throw new Error('A planilha está vazia.')

  // header:1 → matriz de linhas; defval '' mantém posições das colunas
  const matrix = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    defval: '',
    raw: false,
  }) as unknown[][]
  if (matrix.length < 1) {
    throw new Error('A planilha está vazia.')
  }

  // Detecta a coluna de categoria e a de grupo pelas células do cabeçalho;
  // cai para A/B quando os títulos variarem.
  let catCol = 0
  let grpCol = 1
  const header = matrix[0].map(normalizeHeader)
  const catIdx = header.findIndex((h) => h.includes('categoria'))
  const grpIdx = header.findIndex(
    (h) => h.includes('saipos') || h.includes('todos os produtos') || h.includes('classificad'),
  )
  const hasHeader = catIdx >= 0 && grpIdx >= 0 && catIdx !== grpIdx
  if (hasHeader) {
    catCol = catIdx
    grpCol = grpIdx
  }

  // Sem linha de cabeçalho reconhecível → a linha 1 já é dado (não pule-a).
  const firstDataRow = hasHeader ? 1 : 0

  const rows: ParsedCategoryRow[] = []
  let skipped = 0
  let current = ''

  for (let i = firstDataRow; i < matrix.length; i++) {
    const line = matrix[i] || []
    const rawCat = normalizeCell(line[catCol])
    const rawGrp = normalizeCell(line[grpCol])
    if (rawCat) current = rawCat
    if (!rawGrp) {
      if (!rawCat) skipped++
      continue
    }
    if (!current) {
      throw new Error(
        `Linha ${i + 1}: o grupo "${rawGrp}" aparece antes da primeira categoria da coluna A.`,
      )
    }
    rows.push({ categoria: current, grupo_saipos: rawGrp, row: i + 1 })
  }

  if (rows.length === 0) {
    throw new Error(
      'Nenhum par categoria → grupo encontrado. Verifique se a coluna A tem as categorias e a coluna B os grupos do Saipos.',
    )
  }
  return { rows, skipped }
}
