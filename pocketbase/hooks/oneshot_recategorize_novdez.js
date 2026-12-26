// ===== TEMPORÁRIO — CRON ONE-SHOT DE REPROCESSAMENTO (nov/2026) =====
//
// Roda a cada 5 minutos. No primeiro tick em que a flag
// `recat_oneshot_done` não for '1', executa a recategorização completa de
// novembro/2026 (re-sync na Saipos + aplicação do mapeamento) e grava done=1
// (executa UMA vez). Após confirmar o resultado, este arquivo é REMOVIDO do
// projeto e as flags de lock/done são apagadas por migration.
//
// Fluxo (idêntico ao da rota admin recategorize-products, com o fallback por
// nome já corrigido e a extração do grupo NUNCA via choices[]):
cronAdd('recat_oneshot_novdez_2026', '*/5 * * * *', () => {
  const logger = $app.logger()

  // --- flag done (idempotência) ---
  try {
    const d = $app.findFirstRecordByData('settings', 'key', 'recat_oneshot_done')
    if (d && String(d.getString('value') || '') === '1') return
  } catch (_) {}

  // --- lock (ticks que se sobrepõem) ---
  let lockRec = null
  try {
    lockRec = $app.findFirstRecordByData('settings', 'key', 'recat_oneshot_lock')
  } catch (_) {}
  if (lockRec && String(lockRec.getString('value') || '') === '1') return

  const setSetting = (key, value) => {
    try {
      if (lockRec && key === 'recat_oneshot_lock') {
        lockRec.set('value', value)
        $app.save(lockRec)
        return
      }
      let rec = null
      try {
        rec = $app.findFirstRecordByData('settings', 'key', key)
      } catch (_) {}
      if (rec) {
        rec.set('value', value)
        $app.save(rec)
      } else {
        const col = $app.findCollectionByNameOrId('settings')
        const nr = new Record(col)
        nr.set('key', key)
        nr.set('value', value)
        $app.save(nr)
      }
    } catch (sErr) {
      logger.warn(
        'One-shot nov: falha ao gravar setting ' +
          key +
          ': ' +
          (sErr && sErr.message ? sErr.message : String(sErr)),
      )
    }
  }
  setSetting('recat_oneshot_lock', '1')

  try {
    const norm = (s) =>
      String(s || '')
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')

    // --- 1. mapeamento ---
    const catMap = {}
    const mapRecs = $app.findRecordsByFilter('product_category_map', '', '', 10000, 0)
    for (const mr of mapRecs) {
      const g = norm(mr.getString('grupo_saipos'))
      const c = String(mr.getString('categoria') || '').trim()
      if (g && c) catMap[g] = c
    }
    if (Object.keys(catMap).length === 0) {
      logger.error('One-shot nov: product_category_map vazio — abortando.')
      setSetting('recat_oneshot_lock', '0')
      return
    }

    const LEGACY_CATEGORIES = {
      Refeições: 1,
      Lanches: 1,
      Congelados: 1,
      Bebidas: 1,
      Sobremesas: 1,
      'Sem categoria': 1,
    }
    const legacyCategory = (cat) => (LEGACY_CATEGORIES[cat] ? cat : 'Sem categoria')

    // --- token (mesma fonte dos outros syncs) ---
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
      logger.error('One-shot nov: token Saipos ausente — abortando.')
      setSetting('recat_oneshot_lock', '0')
      return
    }

    // --- 2. catálogo do cardápio (mesma lógica do sync) ---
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
      ]
      for (var i = 0; i < cands.length; i++) {
        if (Array.isArray(cands[i])) return { rows: cands[i] }
      }
      return { rows: [] }
    }

    function mapMenuRows(rows) {
      var byId = {}
      var byName = {}
      var mapped = 0
      for (var i = 0; i < rows.length; i++) {
        var rw = rows[i]
        if (!rw || typeof rw !== 'object') continue
        var cat = String(
          rw.categoria ||
            rw.desc_category ||
            rw.category ||
            rw.category_name ||
            rw.desc_group ||
            rw.desc_grupo ||
            rw.grupo ||
            rw.group ||
            '',
        ).trim()
        if (!cat) continue
        var idsi =
          rw.id_store_item != null
            ? String(rw.id_store_item)
            : rw.id_item != null
              ? String(rw.id_item)
              : ''
        if (idsi && !byId[idsi]) {
          byId[idsi] = cat
          mapped++
        }
        var nm = String(
          rw.desc_store_item || rw.name || rw.desc_product || rw.product_name || '',
        ).trim()
        if (nm && !byName[nm]) byName[nm] = cat
      }
      return { byId: byId, byName: byName, mapped: mapped }
    }

    var catalogById = {}
    var catalogByName = {}
    var catalogSource = ''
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
          headers: { accept: 'application/json', Authorization: 'Bearer ' + TOKEN },
          timeout: 90,
        })
      } catch (mErr) {
        logger.info(
          'One-shot nov catálogo: ' +
            urls[u] +
            ' => ERRO ' +
            (mErr && mErr.message ? mErr.message : String(mErr)),
        )
        continue
      }
      if (resp.statusCode !== 200) {
        logger.info('One-shot nov catálogo: ' + urls[u] + ' => HTTP ' + resp.statusCode)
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
          logger.info(
            'One-shot nov catálogo: download => ERRO ' +
              (lErr && lErr.message ? lErr.message : String(lErr)),
          )
          continue
        }
      }
      var mr = mapMenuRows(ex.rows || [])
      logger.info(
        'One-shot nov catálogo: ' +
          urls[u] +
          ' => HTTP 200, linhas=' +
          (ex.rows || []).length +
          ', mapeados=' +
          mr.mapped,
      )
      if (mr.mapped > 0) {
        catalogById = mr.byId
        catalogByName = mr.byName
        catalogSource = urls[u]
        break
      }
    }
    logger.info(
      'One-shot nov catálogo: FONTE=' +
        (catalogSource || 'NENHUMA (fallback por nome)') +
        ' | por id=' +
        Object.keys(catalogById).length +
        ' | por nome=' +
        Object.keys(catalogByName).length,
    )

    function extractSourceGroup(item) {
      var idsi = item && item.id_store_item != null ? String(item.id_store_item) : ''
      if (idsi && catalogById[idsi]) return catalogById[idsi]
      var direct = [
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
      for (var i = 0; item && i < direct.length; i++) {
        var v = item[direct[i]]
        if (v == null || typeof v === 'object') continue
        var s = String(v).trim()
        if (s) return s
      }
      var pn = String(
        item ? item.desc_sale_item || item.desc_product || item.product || '' : '',
      ).trim()
      if (pn && catalogByName[pn]) return catalogByName[pn]
      return ''
    }

    // --- helpers de data / fetch ---
    const pad2 = (n) => (String(n).length < 2 ? '0' + n : String(n))
    const isoOf = (y, m, d) => y + '-' + pad2(m) + '-' + pad2(d)
    const toISODateTime = (dayISO, endOfDay) =>
      dayISO + (endOfDay ? 'T23:59:59' : 'T00:00:00') + 'Z'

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
        for (var wi = 0; wi < words.length; wi++) if (words[wi].length > 0) wordCount++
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
      if (ps && typeof ps === 'object' && ps.desc_store_partner)
        return String(ps.desc_store_partner)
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

    function fetchDayWithRetry(dayISO) {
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
          encodeURIComponent(toISODateTime(dayISO, false)) +
          '&p_filter_date_end=' +
          encodeURIComponent(toISODateTime(dayISO, true)) +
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
              'One-shot nov: erro HTTP em ' +
                dayISO +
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
            logger.warn('One-shot nov: HTTP 429 em ' + dayISO + ' — retry em 2s')
            sleep(2000)
            continue
          }
          if (resp.statusCode === 401 || resp.statusCode === 403) {
            return { fatal: 'Token Saipos inválido (HTTP ' + resp.statusCode + ').' }
          }
          if (resp.statusCode !== 200) {
            logger.warn('One-shot nov: HTTP ' + resp.statusCode + ' em ' + dayISO)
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
          return { error: 'Falha ao buscar ' + dayISO + ' após 3 tentativas.' }
        }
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
            const cat = catMap[norm(g.source)] || catMap[norm(g.product)]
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
            'One-shot nov: falha ao salvar date=' +
              g.date +
              ' | product=' +
              g.product +
              ' | erro=' +
              (saveErr && saveErr.message ? String(saveErr.message) : String(saveErr)),
          )
        }
      }
    }

    // --- 3. re-sync dia a dia (nov/2026) ---
    const stats = { inserted: 0, updated: 0, errors: 0 }
    let syncedDays = 0
    let failedDays = 0
    let totalItemsFetched = 0
    let fatal = null
    let cursorISO = '2026-11-01'
    const END_ISO = '2026-11-30'

    while (cursorISO && cursorISO <= END_ISO && !fatal) {
      const fetched = fetchDayWithRetry(cursorISO)
      if (fetched.fatal) {
        fatal = fetched.fatal
        break
      }
      if (fetched.error) {
        failedDays++
        logger.warn('One-shot nov: ' + cursorISO + ' — ' + fetched.error)
      } else {
        const saleRows = fetched.rows
        const dayGroups = {}
        let dayItems = 0
        for (var ri = 0; ri < saleRows.length; ri++) {
          var rec = saleRows[ri]
          if (!rec || typeof rec !== 'object') continue
          var recStoreId = rec.id_store != null ? String(rec.id_store) : ''
          if (recStoreId && recStoreId !== '29090') continue
          var recCanceled =
            rec.canceled || rec.cancelado || rec.canceled_sn || rec.is_canceled || ''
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
            var key = cursorISO + '|' + productName + '|' + channel
            if (!dayGroups[key]) {
              dayGroups[key] = {
                date: cursorISO,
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
        upsertDayGroups(cursorISO, dayGroups, stats)
        syncedDays++
        logger.info('One-shot nov: ' + cursorISO + ' — ' + dayItems + ' item(ns) processado(s)')
        sleep(250)
      }
      // avança 1 dia (ISO)
      const ymd = cursorISO.split('-')
      const dt = new Date(Date.UTC(+ymd[0], +ymd[1] - 1, +ymd[2]))
      dt.setUTCDate(dt.getUTCDate() + 1)
      cursorISO = isoOf(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate())
    }

    // --- 4. aplica o mapeamento sobre o período re-sincronizado ---
    let updatedTotal = 0
    let stillNoCategory = 0
    const unmappedGroups = new Set()
    const stillNoCategoryNames = new Set()
    if (!fatal) {
      const PERIOD_FILTER = "date >= '2026-11-01' && date <= '2026-11-30'"
      const records = $app.findRecordsByFilter('product_sales', PERIOD_FILTER, 'date', 200000, 0)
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
          updatedTotal++
        } else {
          stillNoCategory++
          if (src) unmappedGroups.add(r.getString('source_category'))
          stillNoCategoryNames.add(r.getString('product'))
        }
      }
    }

    logger.info(
      'One-shot nov: concluído — fatal=' +
        (fatal || 'não') +
        ' | dias ok=' +
        syncedDays +
        ' | dias c/ erro=' +
        failedDays +
        ' | itens lidos=' +
        totalItemsFetched +
        ' | inseridos=' +
        stats.inserted +
        ' | atualizados=' +
        stats.updated +
        ' | erros gravação=' +
        stats.errors +
        ' | categorizados=' +
        updatedTotal +
        ' | sem categoria=' +
        stillNoCategory +
        ' | grupos não mapeados=' +
        JSON.stringify(Array.from(unmappedGroups)) +
        ' | produtos sem categoria=' +
        JSON.stringify(Array.from(stillNoCategoryNames)),
    )
  } catch (oErr) {
    logger.error(
      'One-shot nov: erro: ' + (oErr && oErr.message ? String(oErr.message) : String(oErr)),
    )
    logger.error('One-shot nov: stack: ' + (oErr && oErr.stack ? String(oErr.stack) : ''))
  }

  setSetting('recat_oneshot_done', '1')
  setSetting('recat_oneshot_lock', '0')
})
