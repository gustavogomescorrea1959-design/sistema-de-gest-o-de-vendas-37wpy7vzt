// Parser da planilha de ORIENTAÇÃO de categorias (XLSX) para product_category_map.
//
// A planilha NÃO é uma tabela de dados rígida: é uma ORIENTAÇÃO de
// classificação. Layout da versão "Categorias dos Produtos-d08e6.xlsx":
//   - Linha 1: título ("Classificação de Produtos por Categorias")
//   - Linha 3: texto de regra (explicação, ignorado)
//   - Linha 5: cabeçalho real — "Categoria no Saipos" | "Categoria a ser Classificado"
//   - Linhas seguintes: pares diretos. Coluna A = grupo/produto como está no
//     Saipos; coluna B = uma das categorias do sistema (Refeições, Lanches,
//     Congelados, Bebidas, Sobremesas, Combos). Ambas as colunas vêm
//     preenchidas em cada linha de dados (sem herança de bloco).
//
// A versão anterior do formato (categoria na coluna A preenchida só no início
// do bloco, grupos na coluna B) continua aceita: o parser detecta qual coluna
// é qual pelo cabeçalho e, na dúvida, pela distribuição de células em branco.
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
  skipped: number // linhas em branco / sem par útil
}

/** Categorias válidas do sistema (a coluna de destino deve conter uma delas). */
export const VALID_CATEGORIES = [
  'Refeições',
  'Lanches',
  'Congelados',
  'Bebidas',
  'Sobremesas',
  'Combos',
  'Sem categoria',
] as const

function normalizeHeader(s: unknown): string {
  return String(s ?? '')
    .trim()
    .toLowerCase()
}

/** Colapsa espaços múltiplos, NBSP e corta bordas. */
function normalizeCell(s: unknown): string {
  return String(s ?? '')
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

/**
 * Tenta identificar, no cabeçalho, qual coluna é a de grupo Saipos e qual é a
 * de categoria destino. Retorna os índices na ordem [grupo, categoria].
 */
function pickColumns(head: string[]): [number, number] | null {
  // Novo layout: "Categoria no Saipos" | "Categoria a ser Classificado"
  const grpIdx = head.findIndex((h) => h.includes('saipos'))
  const catIdx = head.findIndex((h) => h.includes('classificad'))
  if (grpIdx >= 0 && catIdx >= 0 && grpIdx !== catIdx) return [grpIdx, catIdx]

  // Layout antigo: "Categorias" (A) | "Todos os Produtos"/"Classificados…" (B)
  const catOld = head.findIndex((h) => h === 'categorias')
  const grpOld = head.findIndex((h) => h.includes('todos os produtos'))
  if (catOld >= 0 && grpOld >= 0 && catOld !== grpOld) return [grpOld, catOld]

  return null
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

  const VALID = new Set(VALID_CATEGORIES.map((c) => c.toLowerCase()))

  // Localiza a linha de cabeçalho real (a nova planilha tem título e texto de
  // regra antes dela), dentro das 15 primeiras linhas.
  let headerRow = -1
  let catCol = 0
  let grpCol = 1
  for (let i = 0; i < Math.min(matrix.length, 15); i++) {
    const head = (matrix[i] || []).map(normalizeHeader)
    const picked = pickColumns(head)
    if (picked) {
      headerRow = i
      grpCol = picked[0]
      catCol = picked[1]
      break
    }
  }

  // Fallback por CONTEÚDO (cabeçalho irreconhecível): a coluna que concentra
  // valores de categoria válida é a de destino; a outra, os grupos Saipos.
  let hasHeader = headerRow >= 0
  if (!hasHeader) {
    let aValid = 0
    let bValid = 0
    let scanned = 0
    for (let i = 0; i < matrix.length && scanned < 50; i++) {
      const a = normalizeCell((matrix[i] || [])[0])
      const b = normalizeCell((matrix[i] || [])[1])
      if (!a && !b) continue
      scanned++
      if (VALID.has(a.toLowerCase())) aValid++
      if (VALID.has(b.toLowerCase())) bValid++
    }
    if (bValid >= 2 && bValid > aValid) {
      catCol = 1
      grpCol = 0
      hasHeader = true
    } else if (aValid >= 2 && aValid > bValid) {
      catCol = 0
      grpCol = 1
      hasHeader = true
    } else {
      // Layout antigo sem cabeçalho: assume A/B e trata a linha 1 como dado.
      catCol = 0
      grpCol = 1
    }
  }

  const rows: ParsedCategoryRow[] = []
  let skipped = 0
  let current = '' // herança para o layout antigo (categoria só no 1º do bloco)

  for (let i = headerRow + 1; i < matrix.length; i++) {
    const line = matrix[i] || []
    const a = normalizeCell(line[catCol])
    const b = normalizeCell(line[grpCol])
    if (!a && !b) {
      skipped++
      continue
    }

    if (hasHeader) {
      // Layout novo: coluna de categoria SEMPRE preenchida, uma das 6 válidas.
      const catOk = VALID.has(a.toLowerCase())
      if (catOk && b) {
        rows.push({ categoria: a, grupo_saipos: b, row: i + 1 })
        continue
      }
      // Linha de transição (categoria válida sem grupo, ou grupo sem categoria
      // válida) → contabiliza e segue.
      skipped++
      continue
    }

    // Layout antigo: coluna A = categoria do usuário (com herança de bloco),
    // coluna B = grupo do Saipos.
    if (a) current = a
    if (!b) {
      skipped++
      continue
    }
    if (!current) {
      throw new Error(
        `Linha ${i + 1}: o grupo "${b}" aparece antes da primeira categoria da coluna A.`,
      )
    }
    rows.push({ categoria: current, grupo_saipos: b, row: i + 1 })
  }

  if (rows.length === 0) {
    throw new Error(
      'Nenhum par categoria → grupo encontrado. Verifique se a planilha tem a coluna "Categoria no Saipos" (grupos) e a coluna "Categoria a ser Classificado" (categorias do sistema).',
    )
  }
  return { rows, skipped }
}
