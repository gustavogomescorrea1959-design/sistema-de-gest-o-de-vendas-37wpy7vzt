// Recategorização retroativa de product_sales por período.
//
// POST /backend/v1/recategorize-products
// body: { startDate: 'YYYY-MM-DD', endDate: 'YYYY-MM-DD' } (default: nov/2026)
//
// Reprocessa APENAS os registros dentro do período informado, aplicando o
// mapeamento atual de product_category_map (planilha XLSX importada pelo
// admin). Os demais meses NÃO são alterados.
//
// Estratégia:
//  1. Carrega o mapeamento atual (grupo_saipos normalizado → categoria).
//  2. Fase 1: para cada registro do período, aplica o mapeamento usando
//     source_category (grupo original gravado pelo sync) ou o nome do produto.
//  3. Fase 2: registros antigos sem source_category → re-sincroniza os dias
//     afetados na Saipos (itens vendidos, mesmas pausas/retry contra 429
//     usadas nos outros syncs) para descobrir o grupo, e aplica de novo.
//  4. Atualiza cada registro no lugar (sem apagar nada, sem tocar em outros
//     períodos) e devolve o resumo para a tela.
routerAdd('POST', '/backend/v1/recategorize-products', (e) => {
  const auth = e.auth
  if (!auth) {
    return e.json(401, { ok: false, error: 'Não autenticado.' })
  }
  let isAdmin = false
  try {
    isAdmin = String(auth.getString('role')) === 'admin'
  } catch (_) {
    isAdmin = false
  }
  if (!isAdmin) {
    return e.json(403, { ok: false, error: 'Apenas administradores.' })
  }

  let body = {}
  try {
    body = e.readBody() || {}
  } catch (_) {
    body = {}
  }

  const DEFAULT_START = '2026-11-01'
  const DEFAULT_END = '2026-11-30'
  const startDate = String(body.startDate || DEFAULT_START).trim()
  const endDate = String(body.endDate || DEFAULT_END).trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    return e.json(400, { ok: false, error: 'Datas devem estar no formato YYYY-MM-DD.' })
  }
  if (startDate > endDate) {
    return e.json(400, { ok: false, error: 'A data inicial deve ser menor ou igual à final.' })
  }

  const norm = (s) =>
    String(s || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ')

  // --- 1. Mapeamento atual (grupo Saipos normalizado → categoria) ---
  const catMap = {}
  try {
    const mapRecs = $app.findRecordsByFilter('product_category_map', '', '', 10000, 0)
    for (const mr of mapRecs) {
      const g = norm(mr.getString('grupo_saipos'))
      const c = String(mr.getString('categoria') || '').trim()
      if (g && c) catMap[g] = c
    }
  } catch (mapErr) {
    return e.json(500, {
      ok: false,
      error:
        'Falha ao ler product_category_map: ' +
        (mapErr && mapErr.message ? String(mapErr.message) : String(mapErr)),
    })
  }
  if (Object.keys(catMap).length === 0) {
    return e.json(400, {
      ok: false,
      error: 'Nenhum mapeamento de categorias importado. Importe a planilha XLSX antes de aplicar.',
    })
  }

  // `category` é um select legado com valores fixos; a categoria real (incluindo
  // as novas da planilha, ex. Combos) vai no campo de texto `category_name`.
  // O select só recebe um valor da lista legada para não rejeitar o save.
  const LEGACY_CATEGORIES = {
    Refeições: 1,
    Lanches: 1,
    Congelados: 1,
    Bebidas: 1,
    Sobremesas: 1,
    'Sem categoria': 1,
  }
  const legacyCategory = (cat) => (LEGACY_CATEGORIES[cat] ? cat : 'Sem categoria')

  // --- 2. Registros do período ---
  const PERIOD_FILTER = `date >= '${startDate}' && date <= '${endDate}'`
  const records = $app.findRecordsByFilter('product_sales', PERIOD_FILTER, 'date', 100000, 0)

  // --- 2a. Fase 1: mapeia direto via source_category / nome do produto ---
  const pendingProducts = new Set()
  const unmappedGroups = new Set()
  let updatedDirect = 0
  for (const r of records) {
    const src = norm(r.getString('source_category'))
    const prod = norm(r.getString('product'))
    const cat = catMap[src] || catMap[prod]
    if (cat) {
      r.set('category_name', cat)
      r.set('category', legacyCategory(cat))
      $app.save(r)
      updatedDirect++
    } else if (!src) {
      pendingProducts.add(r.getString('product'))
    } else {
      unmappedGroups.add(r.getString('source_category'))
    }
  }

  // --- 2b. Fase 2: registros antigos sem source_category → re-sync Saipos ---
  // Re-sincroniza da Saipos (itens vendidos) os dias informados, gravando o
  // source_category que faltava nos registros antigos. Usa as MESMAS pausas
  // e retries contra 429 usadas nos outros syncs (segmentos de 1 dia, backoff).
  let resyncedDays = 0
  let resyncErrors = 0
  const updatedAfterResync = { count: 0 }

  function reSyncDay(day) {
    const TOKEN = $os.getenv('SAIPOS_TOKEN') || $os.getenv('SAIPOS_API_TOKEN') || ''
    if (!TOKEN) {
      resyncErrors++
      return
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        // pausa entre tentativas (mesma ideia dos outros syncs — $http.send
        // é síncrono, então esperamos via busy-loop curto)
        const waitMs = 1500 * attempt
        const deadline = Date.now() + waitMs
        while (Date.now() < deadline) {}
      }
      let resp = null
      try {
        resp = $http.send({
          url:
            'https://data.saipos.io/v1/sales_items' +
            '?p_date_column_filter=shift_date&start_date=' +
            day +
            '&end_date=' +
            day +
            '&limit=5000',
          method: 'GET',
          headers: {
            accept: 'application/json',
            Authorization: 'Bearer ' + TOKEN,
          },
          timeout: 60,
        })
      } catch (httpErr) {
        resp = null
        $app
          .logger()
          .warn(
            'Recategorize: erro HTTP ao buscar ' +
              day +
              ' (tentativa ' +
              (attempt + 1) +
              '): ' +
              (httpErr && httpErr.message ? String(httpErr.message) : String(httpErr)),
          )
        continue
      }
      if (resp.statusCode === 429) continue // rate limit → próxima tentativa
      if (resp.statusCode !== 200) {
        resyncErrors++
        return
      }
      let data = resp.json
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data)
        } catch (_) {
          data = null
        }
      }
      const rows = Array.isArray(data) ? data : (data && data.data) || []
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue
        const saleItems = Array.isArray(row.items) ? row.items : [row]
        for (const item of saleItems) {
          if (!item || typeof item !== 'object') continue
          const productName = String(
            item.desc_sale_item || item.desc_product || item.product || '',
          ).trim()
          if (!productName) continue
          const src = String(
            item.desc_group ||
              item.desc_grupo ||
              item.grupo ||
              item.group ||
              item.desc_product_group ||
              item.group_name ||
              item.desc_category ||
              item.categoria ||
              item.category ||
              item.category_name ||
              '',
          ).trim()
          const cat = catMap[norm(src)] || catMap[norm(productName)]
          if (!cat) continue
          // Grava a categoria mapeada direto (o re-sync substitui o valor)
          let recs = []
          try {
            recs = $app.findRecordsByFilter(
              'product_sales',
              `date = '${day}' && product = '${String(productName).replace(/'/g, "\\'")}'`,
              '',
              500,
              0,
            )
          } catch (_) {
            recs = []
          }
          for (const r of recs) {
            if (src) r.set('source_category', src)
            r.set('category_name', cat)
            r.set('category', legacyCategory(cat))
            $app.save(r)
            updatedAfterResync.count++
          }
        }
      }
      resyncedDays++
      return
    }
    resyncErrors++
  }

  if (pendingProducts.size > 0) {
    const days = new Set()
    for (const r of records) {
      if (pendingProducts.has(r.getString('product'))) days.add(r.getString('date'))
    }
    for (const day of Array.from(days).sort()) reSyncDay(day)
    // Após o re-sync, alguns registros podem ter preenchido source_category:
    // aplica a fase 1 de novo no restante ainda pendente.
    const stillPending = $app.findRecordsByFilter('product_sales', PERIOD_FILTER, 'date', 100000, 0)
    for (const r of stillPending) {
      const src = norm(r.getString('source_category'))
      const prod = norm(r.getString('product'))
      const cat = catMap[src] || catMap[prod]
      if (cat && r.getString('category_name') !== cat) {
        r.set('category_name', cat)
        r.set('category', legacyCategory(cat))
        $app.save(r)
        updatedAfterResync.count++
      }
    }
  }

  const resyncMessages = []
  if (pendingProducts.size > 0) {
    resyncMessages.push(
      `${resyncErrors > 0 ? `${resyncErrors} erro(s) ao re-sincronizar` : 'Re-sincronizados'} ${resyncedDays} dia(s) da Saipos para preencher grupos que faltavam nos registros antigos.`,
    )
  }

  return e.json(200, {
    ok: true,
    startDate: startDate,
    endDate: endDate,
    recordsProcessed: records.length,
    updatedDirect: updatedDirect,
    resyncedDays: resyncedDays,
    resyncErrors: resyncErrors,
    updatedAfterResync: updatedAfterResync.count,
    updatedTotal: updatedDirect + updatedAfterResync.count,
    unmappedGroups: Array.from(unmappedGroups),
    resyncMessages: resyncMessages,
  })
})
