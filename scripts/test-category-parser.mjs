/* eslint-disable no-console */
// TESTE TEMPORÁRIO (apagar depois): valida a lógica de DETECÇÃO do parser
// category-xlsx contra a planilha real anexada pelo usuário, exatamente como o
// parser vai vê-la no import. Como o parser é TypeScript com alias '@', este
// script REIMPLEMENTA a MESMA lógica (mesmas constantes, mesma ordem de
// detecção) e valida contra a planilha real baixada da URL anexada.
import * as XLSX from 'xlsx'

const FILE_URL =
  'https://dagtlwojkqyivnjgveda.supabase.co/storage/v1/object/public/message-attachments/446c886c-663a-49ca-b5ce-727de2fc317b/categorias-dos-produtos-d08e6.xlsx'

const res = await fetch(FILE_URL)
if (!res.ok) throw new Error('Falha ao baixar a planilha: ' + res.status)
const buf = Buffer.from(await res.arrayBuffer())

const wb = XLSX.read(buf, { type: 'buffer' })
const sheet = wb.Sheets[wb.SheetNames[0]]
const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false })

// ---- Lógica IDÊNTICA ao src/lib/category-xlsx.ts ----
const VALID_CATEGORIES = [
  'Refeições',
  'Lanches',
  'Congelados',
  'Bebidas',
  'Sobremesas',
  'Combos',
  'Sem categoria',
]

const normalizeHeader = (s) =>
  String(s ?? '')
    .trim()
    .toLowerCase()
const normalizeCell = (s) =>
  String(s ?? '')
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')

function pickColumns(head) {
  const grpIdx = head.findIndex((h) => h.includes('saipos'))
  const catIdx = head.findIndex((h) => h.includes('classificad'))
  if (grpIdx >= 0 && catIdx >= 0 && grpIdx !== catIdx) return [grpIdx, catIdx]
  const catOld = head.findIndex((h) => h === 'categorias')
  const grpOld = head.findIndex((h) => h.includes('todos os produtos'))
  if (catOld >= 0 && grpOld >= 0 && catOld !== grpOld) return [grpOld, catOld]
  return null
}

const VALID = new Set(VALID_CATEGORIES.map((c) => c.toLowerCase()))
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
let hasHeader = headerRow >= 0
if (!hasHeader) {
  let aValid = 0,
    bValid = 0,
    scanned = 0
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
  }
}

const rows = []
let skipped = 0
let current = ''
for (let i = headerRow + 1; i < matrix.length; i++) {
  const line = matrix[i] || []
  const a = normalizeCell(line[catCol])
  const b = normalizeCell(line[grpCol])
  if (!a && !b) {
    skipped++
    continue
  }
  if (hasHeader) {
    if (VALID.has(a.toLowerCase()) && b) {
      rows.push({ categoria: a, grupo_saipos: b, row: i + 1 })
      continue
    }
    skipped++
    continue
  }
  if (a) current = a
  if (!b) {
    skipped++
    continue
  }
  if (!current) throw new Error('Linha ' + (i + 1) + ' sem categoria')
  rows.push({ categoria: current, grupo_saipos: b, row: i + 1 })
}
// ---- fim da lógica espelhada ----

console.log(
  'headerRow (1-based):',
  headerRow + 1,
  '| catCol:',
  catCol,
  '| grpCol:',
  grpCol,
  '| hasHeader:',
  hasHeader,
)
console.log('Total de pares categoria→grupo:', rows.length, '| ignoradas:', skipped)

const byCat = {}
for (const r of rows) byCat[r.categoria] = (byCat[r.categoria] || 0) + 1
console.log('Por categoria:', JSON.stringify(byCat))

const exec = rows.filter((r) => r.grupo_saipos.toLowerCase().includes('executivo'))
console.log('Pares "Executivo":', JSON.stringify(exec))

const grupos = rows.map((r) => r.grupo_saipos)
const dupes = grupos.filter((g, i) => grupos.indexOf(g) !== i)
console.log('Grupos duplicados (chave grupo_saipos):', JSON.stringify(dupes))

const distinctCats = Object.keys(byCat)
console.log('CHECK 30 pares:', rows.length === 30 ? 'OK' : 'FALHOU (' + rows.length + ')')
console.log(
  'CHECK 6 categorias:',
  distinctCats.length === 6 ? 'OK' : 'FALHOU (' + distinctCats.length + ')',
)
console.log(
  'CHECK Executivo→Refeições:',
  exec.length >= 2 && exec.every((r) => r.categoria === 'Refeições') ? 'OK' : 'FALHOU',
)
