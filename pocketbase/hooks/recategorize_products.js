// Recategorização retroativa de product_sales por período.
//
// POST /backend/v1/recategorize-products
// body: { startDate: 'YYYY-MM-DD', endDate: 'YYYY-MM-DD' } (default: nov/2026)
//
// Fluxo:
//  1. Carrega o mapeamento atual de product_category_map (planilha XLSX
//     importada pelo admin). Sem mapeamento → erro explícito.
//  2. FASE 1 — RE-SYNC COMPLETO DO PERÍODO: busca TODOS os dias informados na
//     API da Saipos (itens vendidos, /v1/sales_items), MESMO que o período
//     ainda não tenha nenhum registro no banco (caso do novembro/26 vazio).
//     Cada dia é gravado em lote (upsert por date+product+channel) com o
//     grupo original da Saipos em source_category. Pausa/retry contra 429.
//  3. FASE 2 — APLICA O MAPEAMENTO: refaz a leitura dos registros do período
//     no banco e aplica categoria por source_category (fallback: nome do
//     produto). Nada é apagado; outros meses não são tocados.
//  4. Log de progresso por dia + erros claros; resumo devolvido para a tela.
//
// IMPORTANTE (convenção do JSVM): callbacks de routerAdd rodam em um pool de
// VMs separado do que as registra — toda a lógica fica inline no callback.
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

  // --- Token Saipos (mesma fonte dos outros syncs) ---
  let TOKEN = $os.getenv('SAIPOS_API_TOKEN') || $os.getenv('SAIPOS_TOKEN') || ''
  if (!TOKEN) {
    try {
      const settingsRec = $app.findFirstRecordByData('settings', 'key', 'SAIPOS_API_TOKEN')
      if (settingsRec) TOKEN = settingsRec.getString('value')
    } catch (_) {}
  }
  TOKEN = String(TOKEN || '')
    .replace(/^Bearer\s+/i, '')
    .trim()
  if (!TOKEN) {
    return e.json(500, {
      ok: false,
      error: 'Token Saipos não configurado (secret SAIPOS_API_TOKEN).',
    })
  }

  // Categorias oficiais (aceitas mesmo sem entrada na planilha, pois são o
  // próprio valor final do mapeamento).
  var OFFICIAL_CATS = {
    refeições: 'Refeições',
    lanches: 'Lanches',
    congelados: 'Congelados',
    bebidas: 'Bebidas',
    sobremesas: 'Sobremesas',
    combos: 'Combos',
  }

  // --- Cardápio: fonte DEFINITIVA do grupo do item ---
  // O array choices[] do sales_item lista COMPLEMENTOS/opções ("Arroz
  // Integral", "FF1", "Não Quero") e NÃO o grupo. O grupo real vem do
  // cardápio: categoria cadastrada para o id_store_item do item vendido.
  function extractMenuRows(json) {
    if (Array.isArray(json)) return { rows: json }
    if (!json || typeof json !== 'object') return { rows: [] }
    var link = json.link || json.url || json.arquivo || json.file || json.download || ''
    if (typeof link === 'string' && link.indexOf('http') === 0) return { link: link }
    var cands = [
      json.data && json.data.data,
      json.data && json.data.results,
      json.data,
      json.items,
      json.results,
      json.rows,
      json.menu,
      json.catalog,
      json.cardapio,
      json['cardápio'],
    ]
    for (var i = 0; i < cands.length; i++) {
      if (Array.isArray(cands[i])) return { rows: cands[i] }
    }
    return { rows: [] }
  }

  function mapMenuRows(rows) {
    var byId = {}
    var mapped = 0
    for (var i = 0; i < rows.length; i++) {
      var rw = rows[i]
      if (!rw || typeof rw !== 'object') continue
      var idsi =
        rw.id_store_item != null
          ? String(rw.id_store_item)
          : rw.id_item != null
            ? String(rw.id_item)
            : ''
      if (!idsi) continue
      var cat = String(
        rw.categoria ||
          rw.desc_category ||
          rw.category ||
          rw.desc_grupo ||
          rw.grupo ||
          rw.group ||
          '',
      ).trim()
      if (!cat) continue
      if (!byId[idsi]) {
        byId[idsi] = cat
        mapped++
      }
    }
    return { byId: byId, mapped: mapped }
  }

  function buildMenuCatalog(tok, logger) {
    var log = []
    var byId = {}
    var urls = [
      'https://order-api.saipos.com/v2/catalog',
      'https://data.saipos.io/v1/store_items?p_limit=5000&p_offset=0',
      'https://data.saipos.io/v1/store_item?p_limit=5000&p_offset=0',
      'https://data.saipos.io/v1/products?p_limit=5000&p_offset=0',
    ]
    for (var u = 0; u < urls.length; u++) {
      var resp = null
      try {
        resp = $http.send({
          url: urls[u],
          method: 'GET',
          headers: { accept: 'application/json', Authorization: 'Bearer ' + tok },
          timeout: 90,
        })
      } catch (mErr) {
        log.push(urls[u] + ' => ERRO ' + (mErr && mErr.message ? mErr.message : String(mErr)))
        continue
      }
      if (resp.statusCode !== 200) {
        log.push(urls[u] + ' => HTTP ' + resp.statusCode)
        continue
      }
      var body = resp.json
      if (typeof body === 'string') {
        try {
          body = JSON.parse(body)
        } catch (_) {
          body = null
        }
      }
      var ex = extractMenuRows(body)
      if (ex.link) {
        try {
          var r2 = $http.send({
            url: ex.link,
            method: 'GET',
            headers: { accept: 'application/json' },
            timeout: 120,
          })
          var b2 = r2.json
          if (typeof b2 === 'string') {
            try {
              b2 = JSON.parse(b2)
            } catch (_) {
              b2 = null
            }
          }
          ex = extractMenuRows(b2)
        } catch (lErr) {
          log.push(
            'download cardápio => ERRO ' + (lErr && lErr.message ? lErr.message : String(lErr)),
          )
          continue
        }
      }
      var mr = mapMenuRows(ex.rows || [])
      log.push(
        urls[u] + ' => HTTP 200, linhas=' + (ex.rows || []).length + ', mapeados=' + mr.mapped,
      )
      if (mr.mapped > 0) {
        byId = mr.byId
        break
      }
    }
    if (logger) {
      for (var li = 0; li < log.length; li++) logger.info('Cardápio: ' + log[li])
    }
    return byId
  }

  // --- Helpers de data ---
  const pad2 = (n) => {
    n = String(n)
    return n.length < 2 ? '0' + n : n
  }
  const isoOf = (y, m, d) => y + '-' + pad2(m) + '-' + pad2(d)
  const parseYMD = (s) => {
    const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})$/)
    if (!m) return null
    return { y: +m[1], m: +m[2], d: +m[3] }
  }
  const addDays = (ymd, n) => {
    const dt = new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d))
    dt.setUTCDate(dt.getUTCDate() + n)
    return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() }
  }
  const toISODateTime = (ymd, endOfDay) =>
    isoOf(ymd.y, ymd.m, ymd.d) + (endOfDay ? 'T23:59:59' : 'T00:00:00') + 'Z'

  // --- FASE 1: RE-SYNC COMPLETO DO PERÍODO (dia a dia, upsert em lote) ---
  const logger = $app.logger()

  function fetchDayWithRetry(day) {
    // 1 dia = 1 segmento (a API da Saipos rejeita períodos > 15 dias).
    // Paginação de 1000 em 1000 (dias muito movimentados passam de 1000
    // registros) com retry por página contra 429/timeout.
    const LIMIT = 1000
    const MAX_ATTEMPTS = 3
    let all = []
    let offset = 0
    let hasMore = true
    while (hasMore) {
      const url =
        'https://data.saipos.io/v1/sales_items' +
        '?p_date_column_filter=shift_date' +
        '&p_filter_date_start=' +
        encodeURIComponent(toISODateTime(day, false)) +
        '&p_filter_date_end=' +
        encodeURIComponent(toISODateTime(day, true)) +
        '&p_limit=' +
        LIMIT +
        '&p_offset=' +
        offset
      let pageRows = null
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        if (attempt > 0) sleep(1500 * attempt)
        let resp = null
        try {
          resp = $http.send({
            url: url,
            method: 'GET',
            headers: { accept: 'application/json', Authorization: 'Bearer ' + TOKEN },
            timeout: 90,
          })
        } catch (httpErr) {
          logger.warn(
            'Recategorize: erro HTTP ao buscar ' +
              isoOf(day.y, day.m, day.d) +
              ' (tentativa ' +
              (attempt + 1) +
              '/' +
              MAX_ATTEMPTS +
              '): ' +
              (httpErr && httpErr.message ? String(httpErr.message) : String(httpErr)),
          )
          continue
        }
        if (resp.statusCode === 429) {
          logger.warn(
            'Recategorize: HTTP 429 ao buscar ' + isoOf(day.y, day.m, day.d) + ' — retry em 2s',
          )
          sleep(2000)
          continue
        }
        if (resp.statusCode === 401 || resp.statusCode === 403) {
          return { fatal: 'Token Saipos inválido (HTTP ' + resp.statusCode + ').' }
        }
        if (resp.statusCode !== 200) {
          logger.warn(
            'Recategorize: HTTP ' + resp.statusCode + ' ao buscar ' + isoOf(day.y, day.m, day.d),
          )
          continue
        }
        let data = resp.json
        if (typeof data === 'string') {
          try {
            data = JSON.parse(data)
          } catch (_) {
            data = null
          }
        }
        pageRows = extractItems(data)
        break
      }
      if (pageRows === null) {
        return { error: 'Falha ao buscar ' + isoOf(day.y, day.m, day.d) + ' após 3 tentativas.' }
      }
      if (pageRows.length === 0) {
        hasMore = false
        break
      }
      all = all.concat(pageRows)
      if (pageRows.length < LIMIT) {
        hasMore = false
      } else {
        offset += LIMIT
        sleep(300)
      }
    }
    return { rows: all }
  }

  function extractItems(json) {
    if (Array.isArray(json)) return json
    if (!json || typeof json !== 'object') return []
    const candidates = [
      json.data && json.data.data,
      json.data && json.data.results,
      json.data && json.data.items,
      json.data,
      json.items,
      json.results,
      json.sales,
      json.vendas,
      json.rows,
    ]
    for (var i = 0; i < candidates.length; i++) {
      if (Array.isArray(candidates[i])) return candidates[i]
    }
    return []
  }

  function parseNum(raw) {
    if (typeof raw === 'number') return isFinite(raw) ? raw : 0
    if (raw == null) return 0
    var s = String(raw).trim()
    if (!s) return 0
    s = s.replace(/[R$\s]/g, '')
    if (s.indexOf(',') >= 0 && s.indexOf('.') >= 0) s = s.replace(/\./g, '').replace(',', '.')
    else if (s.indexOf(',') >= 0) s = s.replace(',', '.')
    var n = parseFloat(s)
    return isFinite(n) ? n : 0
  }

  function isCanceledFlag(v) {
    if (v === true) return true
    if (v == null) return false
    var s = String(v).trim().toUpperCase()
    return s === '1' || s === 'Y' || s === 'S' || s === 'SIM' || s === 'TRUE' || s === 'YES'
  }

  // Fonte real do grupo (confirmada por diagnóstico): aninhado em
  // sale.items[].choices[].desc_sale_item_choice — os campos diretos do item
  // vêm vazios. PRIORIDADE: primeira choice não vazia; campos diretos só como
  // fallback (podem conter lixo como "Não quero salada", "FP2" etc.).
  function extractSourceGroup(item) {
    var choices = item && Array.isArray(item.choices) ? item.choices : []
    for (var c = 0; c < choices.length; c++) {
      var ch = choices[c]
      if (!ch || typeof ch !== 'object') continue
      var gc = String(ch.desc_sale_item_choice || '').trim()
      if (gc) return gc
    }
    var candidates = [
      'desc_group',
      'desc_grupo',
      'grupo',
      'group',
      'desc_product_group',
      'group_name',
      'desc_category',
      'categoria',
      'category',
      'category_name',
    ]
    for (var i = 0; i < candidates.length; i++) {
      var v = item[candidates[i]]
      if (v == null || typeof v === 'object') continue
      var s = String(v).trim()
      if (s) return s
    }
    return ''
  }

  function parseDateStr(raw) {
    var s = String(raw || '').trim()
    var m = s.match(/(\d{2})\/(\d{2})\/(\d{4})/)
    if (m) return m[3] + '-' + m[2] + '-' + m[1]
    var im = s.match(/(\d{4})-(\d{2})-(\d{2})/)
    if (im) return im[0].substring(0, 10)
    return ''
  }

  // --- Canal: extração IDÊNTICA ao sync de produtos (sync_saipos_products.js) ---
  var CHANNEL_MAP = {
    ifood: 'iFood',
    'i food': 'iFood',
    'i-food': 'iFood',
    'cardapio web': 'Cardápio Web',
    'cardápio web': 'Cardápio Web',
    cardapioweb: 'Cardápio Web',
    '99food': '99Food',
    '99 food': '99Food',
    '99foods': '99Food',
    whatsapp: 'WhatsApp',
    'whats app': 'WhatsApp',
    wpp: 'WhatsApp',
    telefone: 'Telefone',
    tel: 'Telefone',
    'tel.': 'Telefone',
    telefonico: 'Telefone',
    telefônico: 'Telefone',
    ligação: 'Telefone',
    ligacao: 'Telefone',
    phone: 'Telefone',
    'central de pedidos': 'Central de Pedidos',
    'central pedidos': 'Central de Pedidos',
    central: 'Central de Pedidos',
    loja: 'Loja / Restaurante',
    restaurante: 'Loja / Restaurante',
    'loja / restaurante': 'Loja / Restaurante',
    balcao: 'Loja / Restaurante',
    balcão: 'Loja / Restaurante',
    mesa: 'Loja / Restaurante',
    presencial: 'Loja / Restaurante',
  }

  function mapChannel(raw) {
    var c = (raw || '').trim().toLowerCase()
    if (!c) return ''
    c = c.replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    if (CHANNEL_MAP[c]) return CHANNEL_MAP[c]
    if (c.indexOf('telefone') === 0) return 'Telefone'
    for (var k in CHANNEL_MAP) {
      var words = k.split(/\s+/)
      var wordCount = 0
      for (var wi = 0; wi < words.length; wi++) {
        if (words[wi].length > 0) wordCount++
      }
      if (wordCount >= 2 && c.indexOf(k) >= 0) return CHANNEL_MAP[k]
    }
    return ''
  }

  var STORE_SALE_TYPES = { 2: true, 3: true, 4: true }

  function getDescPartnerSale(entry) {
    var ps = entry.partner_sale
    if (ps && typeof ps === 'object') {
      var n = ps.desc_partner_sale || ps.partner || ps.name || ''
      if (n) return String(n)
    }
    var pd = entry.partner_delivery
    if (pd && typeof pd === 'object') {
      var n2 = pd.desc_partner_sale || pd.partner || pd.name || ''
      if (n2) return String(n2)
    }
    if (entry.desc_partner_sale) return String(entry.desc_partner_sale)
    return ''
  }

  function getDescStorePartner(entry) {
    if (entry.desc_store_partner) return String(entry.desc_store_partner)
    var ps = entry.partner_sale
    if (ps && typeof ps === 'object' && ps.desc_store_partner) {
      return String(ps.desc_store_partner)
    }
    var sp = entry.store_partner
    if (sp && typeof sp === 'object') {
      var n = sp.desc_store_partner || sp.desc_partner_sale || sp.name || ''
      if (n) return String(n)
    }
    return ''
  }

  function extractChannel(entry) {
    var psName = getDescPartnerSale(entry)
    if (psName) {
      var psMapped = mapChannel(psName)
      if (psMapped) return psMapped
    }
    var spName = getDescStorePartner(entry)
    if (spName) {
      var spMapped = mapChannel(spName)
      if (spMapped) return spMapped
    }
    var saleType = entry.id_sale_type
    if (saleType != null && STORE_SALE_TYPES[saleType]) return 'Loja / Restaurante'
    if (!psName && !spName && saleType === 1) return 'Telefone'
    return 'Loja / Restaurante'
  }

  function upsertDayGroups(dayISO, dayGroups, stats) {
    const collection = $app.findCollectionByNameOrId('product_sales')
    const keys = Object.keys(dayGroups)
    for (const k of keys) {
      const g = dayGroups[k]
      let value = g.value
      if (!isFinite(value) || isNaN(value)) value = 0
      value = Math.round(value * 100) / 100
      let qty = g.quantity
      if (!isFinite(qty) || isNaN(qty)) qty = 0
      const filter =
        "date = '" +
        g.date +
        "' && product = '" +
        g.product.replace(/'/g, "\\'") +
        "' && channel = '" +
        g.channel +
        "'"
      let existing = []
      try {
        existing = $app.findRecordsByFilter('product_sales', filter, '', 1, 0)
      } catch (_) {
        existing = []
      }
      try {
        if (existing.length > 0) {
          const r = existing[0]
          r.set('quantity', qty)
          r.set('value', value)
          if (g.source) r.set('source_category', g.source)
          const cat =
            catMap[norm(g.source)] || catMap[norm(g.product)] || r.getString('category_name')
          if (cat) {
            r.set('category_name', cat)
            r.set('category', legacyCategory(cat))
          }
          $app.save(r)
          stats.updated++
        } else {
          const nr = new Record(collection)
          nr.set('date', g.date)
          nr.set('product', g.product)
          nr.set('source_category', g.source)
          const cat = catMap[norm(g.source)] || catMap[norm(g.product)] || 'Sem categoria'
          nr.set('category_name', cat)
          nr.set('category', legacyCategory(cat))
          nr.set('channel', g.channel)
          nr.set('quantity', qty)
          nr.set('value', value)
          $app.save(nr)
          stats.inserted++
        }
      } catch (saveErr) {
        stats.errors++
        logger.warn(
          'Recategorize: falha ao salvar product_sales date=' +
            g.date +
            ' | product=' +
            g.product +
            ' | erro=' +
            (saveErr && saveErr.message ? String(saveErr.message) : String(saveErr)),
        )
      }
    }
  }

  // --- Executa a FASE 1 dia a dia ---
  const startParsed = parseYMD(startDate)
  const endParsed = parseYMD(endDate)
  if (!startParsed || !endParsed) {
    return e.json(400, { ok: false, error: 'Datas inválidas.' })
  }

  // Limite de segurança: períodos acima de 400 dias são rejeitados.
  const spanDays =
    Math.round(
      (new Date(Date.UTC(endParsed.y, endParsed.m - 1, endParsed.d)).getTime() -
        new Date(Date.UTC(startParsed.y, startParsed.m - 1, startParsed.d)).getTime()) /
        86400000,
    ) + 1
  if (spanDays > 400) {
    return e.json(400, {
      ok: false,
      error: 'Período muito longo (máximo de 400 dias por execução).',
    })
  }

  const collection = $app.findCollectionByNameOrId('product_sales')
  const stats = { inserted: 0, updated: 0, errors: 0 }
  let syncedDays = 0
  let failedDays = 0
  let totalItemsFetched = 0
  let fatal = null
  const dayLog = []

  let cursor = startParsed
  while (cursor && !fatal) {
    const dayISO = isoOf(cursor.y, cursor.m, cursor.d)
    const fetched = fetchDayWithRetry(cursor)
    if (fetched.fatal) {
      fatal = fetched.fatal
      break
    }
    if (fetched.error) {
      failedDays++
      dayLog.push(dayISO + ': ERRO — ' + fetched.error)
      logger.warn('Recategorize: ' + dayISO + ' — ' + fetched.error)
    } else {
      const saleRows = fetched.rows
      const dayGroups = {}
      let dayItems = 0
      for (var ri = 0; ri < saleRows.length; ri++) {
        var rec = saleRows[ri]
        if (!rec || typeof rec !== 'object') continue

        var recStoreId = rec.id_store != null ? String(rec.id_store) : ''
        if (recStoreId && recStoreId !== '29090') continue

        var recCanceled = rec.canceled || rec.cancelado || rec.canceled_sn || rec.is_canceled || ''
        if (isCanceledFlag(recCanceled)) continue

        var saleItems = Array.isArray(rec.items) ? rec.items : []
        for (var h = 0; h < saleItems.length; h++) {
          var item = saleItems[h]
          if (!item || typeof item !== 'object') continue
          var itemDeleted =
            item.deleted ||
            item.deleted_sn ||
            item.is_deleted ||
            item.removed ||
            item.deleted_at ||
            ''
          if (isCanceledFlag(itemDeleted)) continue

          var productName = String(
            item.desc_sale_item || item.desc_product || item.product || '',
          ).trim()
          if (!productName) continue
          dayItems++

          var qty = parseNum(item.quantity)
          if (qty <= 0) qty = 1
          var unit = parseNum(item.unit_price)
          if (item.total_amount != null) {
            var itemTotal = parseNum(item.total_amount)
            if (itemTotal > 0) unit = itemTotal
          }

          var sourceGroup = extractSourceGroup(item)
          var channel = extractChannel(rec)
          if (!channel) channel = 'Loja / Restaurante'
          var key = dayISO + '|' + productName + '|' + channel
          if (!dayGroups[key]) {
            dayGroups[key] = {
              date: dayISO,
              product: productName,
              source: sourceGroup,
              channel: channel,
              quantity: 0,
              value: 0,
            }
          }
          dayGroups[key].quantity += qty
          dayGroups[key].value += unit * qty
        }
      }
      totalItemsFetched += dayItems
      upsertDayGroups(dayISO, dayGroups, stats)
      syncedDays++
      dayLog.push(
        dayISO + ': ' + dayItems + ' item(ns), ' + Object.keys(dayGroups).length + ' produto(s)',
      )
      logger.info('Recategorize: ' + dayISO + ' — ' + dayItems + ' item(ns) processado(s)')
      // Pausa entre dias para respeitar o rate limit da Saipos
      sleep(250)
    }
    if (isoOf(cursor.y, cursor.m, cursor.d) === isoOf(endParsed.y, endParsed.m, endParsed.d)) break
    cursor = addDays(cursor, 1)
  }

  // --- FASE 2: aplica o mapeamento sobre o período re-sincronizado ---
  const PERIOD_FILTER = `date >= '${startDate}' && date <= '${endDate}'`
  const records = $app.findRecordsByFilter('product_sales', PERIOD_FILTER, 'date', 200000, 0)
  let updatedDirect = 0
  let stillNoCategory = 0
  const unmappedGroups = new Set()
  for (const r of records) {
    const src = norm(r.getString('source_category'))
    const prod = norm(r.getString('product'))
    const cat = catMap[src] || catMap[prod]
    if (cat) {
      if (r.getString('category_name') !== cat) {
        r.set('category_name', cat)
        r.set('category', legacyCategory(cat))
        $app.save(r)
      }
      updatedDirect++
    } else {
      stillNoCategory++
      if (src) unmappedGroups.add(r.getString('source_category'))
    }
  }

  logger.info(
    'Recategorize: concluído — dias re-sincronizados=' +
      syncedDays +
      ' | dias com erro=' +
      failedDays +
      ' | itens lidos=' +
      totalItemsFetched +
      ' | inseridos=' +
      stats.inserted +
      ' | atualizados=' +
      stats.updated +
      ' | erros de gravação=' +
      stats.errors +
      ' | categorizados=' +
      updatedDirect +
      ' | sem categoria=' +
      stillNoCategory,
  )

  if (fatal) {
    return e.json(502, {
      ok: false,
      error: fatal,
      partial: {
        syncedDays: syncedDays,
        failedDays: failedDays,
        inserted: stats.inserted,
        updated: stats.updated,
      },
    })
  }

  return e.json(200, {
    ok: true,
    startDate: startDate,
    endDate: endDate,
    syncedDays: syncedDays,
    failedDays: failedDays,
    totalItemsFetched: totalItemsFetched,
    inserted: stats.inserted,
    updated: stats.updated,
    saveErrors: stats.errors,
    recordsProcessed: records.length,
    updatedTotal: updatedDirect,
    stillNoCategory: stillNoCategory,
    unmappedGroups: Array.from(unmappedGroups),
    dayLog: dayLog,
  })
})

// ===========================================================================
// CRON TEMPORÁRIO (re-sync nov/2026 com extração de grupo em
// items[].choices[].desc_sale_item_choice) — REMOVE-SE: roda a cada minuto até
// completar; guarda "done" na collection settings para não repetir.
// ===========================================================================
cronAdd('recategorize_one_shot_backfill', '* * * * *', () => {
  try {
    const logger = $app.logger()
    let doneFlag = null
    try {
      const doneRec = $app.findFirstRecordByData('settings', 'key', 'backfill_nov2026_v2_done')
      if (doneRec) doneFlag = doneRec.getString('value')
    } catch (_) {}
    if (doneFlag === '1') return

    // Lock anti-sobreposição: ticks do cron podem se cruzar enquanto a
    // execução (vários minutos) está em andamento, o que duplicaria gravações.
    let lockRec = null
    try {
      lockRec = $app.findFirstRecordByData('settings', 'key', 'backfill_nov2026_v2_lock')
    } catch (_) {}
    if (lockRec && String(lockRec.getString('value') || '') === '1') {
      let updatedStr = ''
      try {
        updatedStr = lockRec.getDateTime('updated').string()
      } catch (_) {}
      const staleThreshold = new Date(Date.now() - 10 * 60000).toISOString().replace('T', ' ')
      if (updatedStr && updatedStr > staleThreshold) return // execução em andamento
    }
    try {
      if (lockRec) {
        lockRec.set('value', '1')
        $app.save(lockRec)
      } else {
        const lockCol = $app.findCollectionByNameOrId('settings')
        const lockNew = new Record(lockCol)
        lockNew.set('key', 'backfill_nov2026_v2_lock')
        lockNew.set('value', '1')
        $app.save(lockNew)
      }
    } catch (lockErr) {
      logger.warn(
        'One-shot: falha ao gravar lock: ' +
          (lockErr && lockErr.message ? String(lockErr.message) : String(lockErr)),
      )
    }

    logger.info('One-shot: iniciando re-sync completo de novembro/2026 + aplicação de categorias')

    // Mapeamento
    const catMap = {}
    const mapRecs = $app.findRecordsByFilter('product_category_map', '', '', 10000, 0)
    for (const mr of mapRecs) {
      const g = String(mr.getString('grupo_saipos') || '')
        .trim()
        .toLowerCase()
      const c = String(mr.getString('categoria') || '').trim()
      if (g && c) catMap[g] = c
    }
    if (Object.keys(catMap).length === 0) {
      logger.error('One-shot: product_category_map vazia — abortando')
      return
    }

    // Token
    let token = $os.getenv('SAIPOS_API_TOKEN') || ''
    if (!token) {
      try {
        const settingsRec = $app.findFirstRecordByData('settings', 'key', 'SAIPOS_API_TOKEN')
        if (settingsRec) token = settingsRec.getString('value')
      } catch (_) {}
    }
    token = String(token || '')
      .replace(/^Bearer\s+/i, '')
      .trim()
    if (!token) {
      logger.error('One-shot: token Saipos não configurado — abortando')
      return
    }

    const pad2 = (n) => {
      n = String(n)
      return n.length < 2 ? '0' + n : n
    }
    const toISODateTime = (d, endOfDay) => d + (endOfDay ? 'T23:59:59' : 'T00:00:00') + 'Z'

    function fetchDay(day) {
      const LIMIT = 1000
      let all = []
      let offset = 0
      let hasMore = true
      while (hasMore) {
        const url =
          'https://data.saipos.io/v1/sales_items' +
          '?p_date_column_filter=shift_date' +
          '&p_filter_date_start=' +
          encodeURIComponent(toISODateTime(day, false)) +
          '&p_filter_date_end=' +
          encodeURIComponent(toISODateTime(day, true)) +
          '&p_limit=' +
          LIMIT +
          '&p_offset=' +
          offset
        let pageRows = null
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) sleep(1500 * attempt)
          let resp = null
          try {
            resp = $http.send({
              url: url,
              method: 'GET',
              headers: { accept: 'application/json', Authorization: 'Bearer ' + token },
              timeout: 90,
            })
          } catch (httpErr) {
            logger.warn(
              'One-shot: erro HTTP ao buscar ' +
                day +
                ' (tentativa ' +
                (attempt + 1) +
                '/3): ' +
                (httpErr && httpErr.message ? String(httpErr.message) : String(httpErr)),
            )
            continue
          }
          if (resp.statusCode === 429) {
            logger.warn('One-shot: HTTP 429 ao buscar ' + day + ' — retry em 2s')
            sleep(2000)
            continue
          }
          if (resp.statusCode === 401 || resp.statusCode === 403) {
            return { fatal: 'Token Saipos inválido (HTTP ' + resp.statusCode + ').' }
          }
          if (resp.statusCode !== 200) {
            logger.warn('One-shot: HTTP ' + resp.statusCode + ' ao buscar ' + day)
            continue
          }
          let data = resp.json
          if (typeof data === 'string') {
            try {
              data = JSON.parse(data)
            } catch (_) {
              data = null
            }
          }
          let rows = []
          if (Array.isArray(data)) rows = data
          else if (data && typeof data === 'object') {
            const candidates = [
              data.data && data.data.data,
              data.data && data.data.results,
              data.data && data.data.items,
              data.data,
              data.items,
              data.results,
              data.rows,
            ]
            for (let ci = 0; ci < candidates.length; ci++) {
              if (Array.isArray(candidates[ci])) {
                rows = candidates[ci]
                break
              }
            }
          }
          pageRows = rows
          break
        }
        if (pageRows === null) return { error: 'Falha ao buscar ' + day + ' após 3 tentativas.' }
        if (pageRows.length === 0) {
          hasMore = false
          break
        }
        all = all.concat(pageRows)
        if (pageRows.length < LIMIT) hasMore = false
        else {
          offset += LIMIT
          sleep(300)
        }
      }
      return { rows: all }
    }

    function parseNum(raw) {
      if (typeof raw === 'number') return isFinite(raw) ? raw : 0
      if (raw == null) return 0
      var s = String(raw).trim()
      if (!s) return 0
      s = s.replace(/[R$\s]/g, '')
      if (s.indexOf(',') >= 0 && s.indexOf('.') >= 0) s = s.replace(/\./g, '').replace(',', '.')
      else if (s.indexOf(',') >= 0) s = s.replace(',', '.')
      var n = parseFloat(s)
      return isFinite(n) ? n : 0
    }

    function isCanceledFlag(v) {
      if (v === true) return true
      if (v == null) return false
      var s = String(v).trim().toUpperCase()
      return s === '1' || s === 'Y' || s === 'S' || s === 'SIM' || s === 'TRUE' || s === 'YES'
    }

    // Fonte real do grupo (confirmada por diagnóstico): aninhado em
    // sale.items[].choices[].desc_sale_item_choice — os campos diretos do item
    // vêm vazios. PRIORIDADE: primeira choice não vazia; campos diretos só como
    // fallback (podem conter lixo como "Não quero salada", "FP2" etc.).
    function extractSourceGroup(item) {
      var choices = item && Array.isArray(item.choices) ? item.choices : []
      for (var c = 0; c < choices.length; c++) {
        var ch = choices[c]
        if (!ch || typeof ch !== 'object') continue
        var gc = String(ch.desc_sale_item_choice || '').trim()
        if (gc) return gc
      }
      var candidates = [
        'desc_group',
        'desc_grupo',
        'grupo',
        'group',
        'desc_product_group',
        'group_name',
        'desc_category',
        'categoria',
        'category',
        'category_name',
      ]
      for (var i = 0; i < candidates.length; i++) {
        var v = item[candidates[i]]
        if (v == null || typeof v === 'object') continue
        var s = String(v).trim()
        if (s) return s
      }
      return ''
    }

    var CHANNEL_MAP = {
      ifood: 'iFood',
      'i food': 'iFood',
      'i-food': 'iFood',
      'cardapio web': 'Cardápio Web',
      'cardápio web': 'Cardápio Web',
      cardapioweb: 'Cardápio Web',
      '99food': '99Food',
      '99 food': '99Food',
      '99foods': '99Food',
      whatsapp: 'WhatsApp',
      'whats app': 'WhatsApp',
      wpp: 'WhatsApp',
      telefone: 'Telefone',
      tel: 'Telefone',
      'tel.': 'Telefone',
      telefonico: 'Telefone',
      telefônico: 'Telefone',
      ligação: 'Telefone',
      ligacao: 'Telefone',
      phone: 'Telefone',
      'central de pedidos': 'Central de Pedidos',
      'central pedidos': 'Central de Pedidos',
      central: 'Central de Pedidos',
      loja: 'Loja / Restaurante',
      restaurante: 'Loja / Restaurante',
      'loja / restaurante': 'Loja / Restaurante',
      balcao: 'Loja / Restaurante',
      balcão: 'Loja / Restaurante',
      mesa: 'Loja / Restaurante',
      presencial: 'Loja / Restaurante',
    }
    function mapChannel(raw) {
      var c = (raw || '').trim().toLowerCase()
      if (!c) return ''
      c = c.replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
      if (CHANNEL_MAP[c]) return CHANNEL_MAP[c]
      if (c.indexOf('telefone') === 0) return 'Telefone'
      for (var k in CHANNEL_MAP) {
        var words = k.split(/\s+/)
        var wc = 0
        for (var wi = 0; wi < words.length; wi++) if (words[wi].length > 0) wc++
        if (wc >= 2 && c.indexOf(k) >= 0) return CHANNEL_MAP[k]
      }
      return ''
    }
    var STORE_SALE_TYPES = { 2: true, 3: true, 4: true }
    function getDescPartnerSale(entry) {
      var ps = entry.partner_sale
      if (ps && typeof ps === 'object') {
        var n = ps.desc_partner_sale || ps.partner || ps.name || ''
        if (n) return String(n)
      }
      var pd = entry.partner_delivery
      if (pd && typeof pd === 'object') {
        var n2 = pd.desc_partner_sale || pd.partner || pd.name || ''
        if (n2) return String(n2)
      }
      if (entry.desc_partner_sale) return String(entry.desc_partner_sale)
      return ''
    }
    function getDescStorePartner(entry) {
      if (entry.desc_store_partner) return String(entry.desc_store_partner)
      var ps = entry.partner_sale
      if (ps && typeof ps === 'object' && ps.desc_store_partner) {
        return String(ps.desc_store_partner)
      }
      var sp = entry.store_partner
      if (sp && typeof sp === 'object') {
        var n = sp.desc_store_partner || sp.desc_partner_sale || sp.name || ''
        if (n) return String(n)
      }
      return ''
    }
    function extractChannel(entry) {
      var psName = getDescPartnerSale(entry)
      if (psName) {
        var m1 = mapChannel(psName)
        if (m1) return m1
      }
      var spName = getDescStorePartner(entry)
      if (spName) {
        var m2 = mapChannel(spName)
        if (m2) return m2
      }
      var saleType = entry.id_sale_type
      if (saleType != null && STORE_SALE_TYPES[saleType]) return 'Loja / Restaurante'
      if (!psName && !spName && saleType === 1) return 'Telefone'
      return 'Loja / Restaurante'
    }

    function parseDateStr(raw) {
      var s = String(raw || '').trim()
      var m = s.match(/(\d{2})\/(\d{2})\/(\d{4})/)
      if (m) return m[3] + '-' + m[2] + '-' + m[1]
      var im = s.match(/(\d{4})-(\d{2})-(\d{2})/)
      if (im) return im[0].substring(0, 10)
      return ''
    }

    const LEGACY_CATEGORIES = {
      Refeições: 1,
      Lanches: 1,
      Congelados: 1,
      Bebidas: 1,
      Sobremesas: 1,
      'Sem categoria': 1,
    }
    function legacyCategory(cat) {
      return LEGACY_CATEGORIES[cat] ? cat : 'Sem categoria'
    }

    const collection = $app.findCollectionByNameOrId('product_sales')
    const stats = { inserted: 0, updated: 0, errors: 0 }
    let syncedDays = 0
    let failedDays = 0
    let totalFetched = 0
    let fatal = null

    for (let day = 1; day <= 30 && !fatal; day++) {
      const dayISO = '2026-11-' + pad2(day)
      const fetched = fetchDay(dayISO)
      if (fetched.fatal) {
        fatal = fetched.fatal
        break
      }
      if (fetched.error) {
        failedDays++
        logger.warn('One-shot: ' + dayISO + ' — ' + fetched.error)
        continue
      }
      const saleRows = fetched.rows
      const dayGroups = {}
      let dayItems = 0
      for (let ri = 0; ri < saleRows.length; ri++) {
        var rec = saleRows[ri]
        if (!rec || typeof rec !== 'object') continue
        var recStoreId = rec.id_store != null ? String(rec.id_store) : ''
        if (recStoreId && recStoreId !== '29090') continue
        var recCanceled = rec.canceled || rec.cancelado || rec.canceled_sn || rec.is_canceled || ''
        if (isCanceledFlag(recCanceled)) continue
        var saleItems = Array.isArray(rec.items) ? rec.items : []
        for (var h = 0; h < saleItems.length; h++) {
          var item = saleItems[h]
          if (!item || typeof item !== 'object') continue
          var itemDeleted =
            item.deleted ||
            item.deleted_sn ||
            item.is_deleted ||
            item.removed ||
            item.deleted_at ||
            ''
          if (isCanceledFlag(itemDeleted)) continue
          var productName = String(
            item.desc_sale_item || item.desc_product || item.product || '',
          ).trim()
          if (!productName) continue
          dayItems++
          var qty = parseNum(item.quantity)
          if (qty <= 0) qty = 1
          var unit = parseNum(item.unit_price)
          if (item.total_amount != null) {
            var itemTotal = parseNum(item.total_amount)
            if (itemTotal > 0) unit = itemTotal
          }
          var sourceGroup = extractSourceGroup(item)
          var channel = extractChannel(rec)
          if (!channel) channel = 'Loja / Restaurante'
          var key = dayISO + '|' + productName + '|' + channel
          if (!dayGroups[key]) {
            dayGroups[key] = {
              date: dayISO,
              product: productName,
              source: sourceGroup,
              channel: channel,
              quantity: 0,
              value: 0,
            }
          }
          dayGroups[key].quantity += qty
          dayGroups[key].value += unit * qty
        }
      }
      totalFetched += dayItems
      for (const k of Object.keys(dayGroups)) {
        const g = dayGroups[k]
        let value = g.value
        if (!isFinite(value) || isNaN(value)) value = 0
        value = Math.round(value * 100) / 100
        let qty2 = g.quantity
        if (!isFinite(qty2) || isNaN(qty2)) qty2 = 0
        const filter =
          "date = '" +
          g.date +
          "' && product = '" +
          g.product.replace(/'/g, "\\'") +
          "' && channel = '" +
          g.channel +
          "'"
        let existing = []
        try {
          existing = $app.findRecordsByFilter('product_sales', filter, '', 1, 0)
        } catch (_) {
          existing = []
        }
        try {
          if (existing.length > 0) {
            const r = existing[0]
            r.set('quantity', qty2)
            r.set('value', value)
            if (g.source) r.set('source_category', g.source)
            const cat =
              catMap[
                String(g.source || '')
                  .trim()
                  .toLowerCase()
              ] || 'Sem categoria'
            r.set('category_name', cat)
            r.set('category', legacyCategory(cat))
            $app.save(r)
            stats.updated++
          } else {
            const nr = new Record(collection)
            nr.set('date', g.date)
            nr.set('product', g.product)
            nr.set('source_category', g.source)
            const cat =
              catMap[
                String(g.source || '')
                  .trim()
                  .toLowerCase()
              ] || 'Sem categoria'
            nr.set('category_name', cat)
            nr.set('category', legacyCategory(cat))
            nr.set('channel', g.channel)
            nr.set('quantity', qty2)
            nr.set('value', value)
            $app.save(nr)
            stats.inserted++
          }
        } catch (saveErr) {
          stats.errors++
          logger.warn(
            'One-shot: falha ao salvar product_sales date=' +
              g.date +
              ' | product=' +
              g.product +
              ' | erro=' +
              (saveErr && saveErr.message ? String(saveErr.message) : String(saveErr)),
          )
        }
      }
      syncedDays++
      logger.info(
        'One-shot: ' +
          dayISO +
          ' — ' +
          dayItems +
          ' item(ns), ' +
          Object.keys(dayGroups).length +
          ' produto(s)',
      )
      sleep(250)
    }

    if (!fatal) {
      // FASE 2: aplica o mapeamento sobre tudo de novembro (inclui registros
      // pré-existentes que o re-sync possa não ter tocado).
      const records = $app.findRecordsByFilter(
        'product_sales',
        "date >= '2026-11-01' && date <= '2026-11-30'",
        'date',
        200000,
        0,
      )
      let categorized = 0
      let noCat = 0
      for (const r of records) {
        const src = String(r.getString('source_category') || '')
          .trim()
          .toLowerCase()
        const prod = String(r.getString('product') || '')
          .trim()
          .toLowerCase()
        const cat = catMap[src] || catMap[prod]
        if (cat) {
          if (r.getString('category_name') !== cat) {
            r.set('category_name', cat)
            r.set('category', legacyCategory(cat))
            $app.save(r)
          }
          categorized++
        } else {
          noCat++
        }
      }
      logger.info(
        'One-shot: concluído — dias=' +
          syncedDays +
          ' | falhas=' +
          failedDays +
          ' | itens=' +
          totalFetched +
          ' | inseridos=' +
          stats.inserted +
          ' | atualizados=' +
          stats.updated +
          ' | erros=' +
          stats.errors +
          ' | categorizados=' +
          categorized +
          ' | sem categoria=' +
          noCat,
      )
    } else {
      logger.error('One-shot: abortado — ' + fatal)
      return
    }

    // Marca done para as próximas execuções do cron (até ser removido).
    try {
      let doneRec = null
      try {
        doneRec = $app.findFirstRecordByData('settings', 'key', 'backfill_nov2026_v2_done')
      } catch (_) {}
      if (doneRec) {
        doneRec.set('value', '1')
        $app.save(doneRec)
      } else {
        const settingsCol = $app.findCollectionByNameOrId('settings')
        const doneNew = new Record(settingsCol)
        doneNew.set('key', 'backfill_nov2026_v2_done')
        doneNew.set('value', '1')
        $app.save(doneNew)
      }
      logger.info('One-shot: flag backfill_nov2026_v2_done gravada')
      // Libera o lock anti-sobreposição.
      try {
        const relRec = $app.findFirstRecordByData('settings', 'key', 'backfill_nov2026_v2_lock')
        if (relRec) {
          relRec.set('value', '0')
          $app.save(relRec)
        }
      } catch (_) {}
    } catch (flagErr) {
      logger.warn(
        'One-shot: falha ao gravar flag done: ' +
          (flagErr && flagErr.message ? String(flagErr.message) : String(flagErr)),
      )
    }
  } catch (err) {
    $app
      .logger()
      .error(
        'One-shot: exceção não tratada: ' +
          (err && err.message ? String(err.message) : String(err)),
      )
  }
})
