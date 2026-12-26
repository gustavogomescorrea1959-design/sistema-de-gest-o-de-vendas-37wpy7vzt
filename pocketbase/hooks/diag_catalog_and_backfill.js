// Hook TEMPORÁRIO de diagnóstico + backfill — REMOVE-SE ao final da rodada.
// 1) Testa candidatos de endpoint de catálogo Saipos (com o token) e loga o
//    resultado de forma controlada (sem gravar nenhum dado na collection).
// 2) Se algum endpoint devolver linhas mapeáveis, monta o catálogo
//    (id_store_item → categoria) e roda o reprocessamento de nov/2026
//    (re-sincroniza os dias para obter id_store_item de cada item vendido,
//    aplica categoria via catálogo, fallback por nome contra o catálogo).
cronAdd('diag_catalog_and_backfill', '*/5 * * * *', () => {
  try {
    const logger = $app.logger()

    // ---- flag/lock (settings) ----
    let done = ''
    try {
      const r = $app.findFirstRecordByData('settings', 'key', 'diag_catalog_done')
      if (r) done = String(r.getString('value') || '')
    } catch (_) {}
    if (done === '1') return

    let lock = ''
    let lockRec = null
    try {
      lockRec = $app.findFirstRecordByData('settings', 'key', 'diag_catalog_lock')
    } catch (_) {}
    if (lockRec && String(lockRec.getString('value') || '') === '1') {
      let upd = ''
      try {
        upd = lockRec.getDateTime('updated').string()
      } catch (_) {}
      const stale = new Date(Date.now() - 20 * 60000).toISOString().replace('T', ' ')
      if (upd && upd > stale) return
    }
    try {
      if (lockRec) {
        lockRec.set('value', '1')
        $app.save(lockRec)
      } else {
        const col = $app.findCollectionByNameOrId('settings')
        const nr = new Record(col)
        nr.set('key', 'diag_catalog_lock')
        nr.set('value', '1')
        $app.save(nr)
      }
    } catch (e1) {
      logger.warn('diag_catalog: falha lock: ' + (e1 && e1.message ? e1.message : String(e1)))
    }

    // ---- token ----
    let TOKEN = $os.getenv('SAIPOS_API_TOKEN') || $os.getenv('SAIPOS_TOKEN') || ''
    if (!TOKEN) {
      try {
        const s = $app.findFirstRecordByData('settings', 'key', 'SAIPOS_API_TOKEN')
        if (s) TOKEN = s.getString('value')
      } catch (_) {}
    }
    TOKEN = String(TOKEN || '')
      .replace(/^Bearer\s+/i, '')
      .trim()
    if (!TOKEN) {
      logger.error('diag_catalog: sem token — abortando')
      try {
        if (lockRec) {
          lockRec.set('value', '0')
          $app.save(lockRec)
        }
      } catch (_) {}
      return
    }

    // ============================================================
    // 1) Diagnóstico de catálogo: testar endpoints candidatos
    // ============================================================
    function extractRows(json) {
      if (Array.isArray(json)) return json
      if (!json || typeof json !== 'object') return []
      const cands = [
        json.data && json.data.data,
        json.data && json.data.results,
        json.data && json.data.items,
        json.data,
        json.items,
        json.results,
        json.rows,
        json.catalog,
        json.menu,
        json.categories,
      ]
      for (var i = 0; i < cands.length; i++) {
        if (Array.isArray(cands[i])) return cands[i]
      }
      return []
    }

    function mapMenuRows(rows) {
      var byId = {}
      var mapped = 0
      var sample = []
      var fieldNames = {}
      for (var i = 0; i < rows.length && sample.length < 3; i++) {
        var rw = rows[i]
        if (rw && typeof rw === 'object') {
          sample.push(JSON.stringify(rw).substring(0, 500))
          for (var k in rw) fieldNames[k] = 1
        }
      }
      for (var j = 0; j < rows.length; j++) {
        var rr = rows[j]
        if (!rr || typeof rr !== 'object') continue
        var idsi =
          rr.id_store_item != null
            ? String(rr.id_store_item)
            : rr.id_item != null
              ? String(rr.id_item)
              : ''
        if (!idsi) continue
        var cat = String(
          rr.categoria ||
            rr.desc_category ||
            rr.category ||
            rr.desc_grupo ||
            rr.grupo ||
            rr.group ||
            rr.category_name ||
            rr.desc_group ||
            '',
        ).trim()
        if (!cat) continue
        if (!byId[idsi]) {
          byId[idsi] = cat
          mapped++
        }
      }
      var keys = Object.keys(fieldNames)
      logger.info(
        'diag_catalog: campos observados nas linhas (' +
          keys.length +
          '): ' +
          keys.join(', ').substring(0, 800),
      )
      logger.info('diag_catalog: amostras: ' + sample.join(' || ').substring(0, 2000))
      return { byId: byId, mapped: mapped }
    }

    function tryCatalogUrl(url, label) {
      var resp = null
      try {
        resp = $http.send({
          url: url,
          method: 'GET',
          headers: { accept: 'application/json', Authorization: 'Bearer ' + TOKEN },
          timeout: 90,
        })
      } catch (err) {
        logger.warn(
          'diag_catalog[' + label + ']: ERRO ' + (err && err.message ? err.message : String(err)),
        )
        return null
      }
      logger.info('diag_catalog[' + label + ']: HTTP ' + resp.statusCode)
      if (resp.statusCode !== 200) return null
      var body = resp.json
      if (typeof body === 'string') {
        try {
          body = JSON.parse(body)
        } catch (_) {
          body = null
        }
      }
      if (!body || typeof body !== 'object') return null
      var link = body.link || body.url || body.arquivo || body.file || body.download || ''
      if (typeof link === 'string' && link.indexOf('http') === 0) {
        logger.info('diag_catalog[' + label + ']: segue redirect/link: ' + link.substring(0, 300))
        try {
          var r2 = $http.send({
            url: link,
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
          body = b2
        } catch (e2) {
          logger.warn(
            'diag_catalog[' +
              label +
              ']: falha ao seguir link: ' +
              (e2 && e2.message ? e2.message : String(e2)),
          )
          return null
        }
      }
      var rows = extractRows(body)
      logger.info('diag_catalog[' + label + ']: linhas obtidas=' + rows.length)
      if (rows.length === 0) return null
      var mr = mapMenuRows(rows)
      logger.info('diag_catalog[' + label + ']: mapeados por id_store_item=' + mr.mapped)
      if (mr.mapped === 0) return null
      return mr.byId
    }

    var CATALOG_URLS = [
      'https://data.saipos.io/v1/store_items?p_limit=5000&p_offset=0',
      'https://data.saipos.io/v1/store_item?p_limit=5000&p_offset=0',
      'https://order-api.saipos.com/v2/catalog',
      'https://data.saipos.io/v1/products?p_limit=5000&p_offset=0',
      'https://data.saipos.io/v1/group_items?p_limit=5000&p_offset=0',
      'https://data.saipos.io/v1/product_groups?p_limit=5000&p_offset=0',
      'https://data.saipos.io/v1/store_item_groups?p_limit=5000&p_offset=0',
      'https://data.saipos.io/v1/store_menu?p_limit=5000&p_offset=0',
    ]

    var catalogById = null
    var catalogSource = ''
    for (var ui = 0; ui < CATALOG_URLS.length; ui++) {
      var got = tryCatalogUrl(CATALOG_URLS[ui], String(ui))
      if (got) {
        catalogById = got
        catalogSource = CATALOG_URLS[ui]
        logger.info(
          'diag_catalog: CATÁLOGO OK via ' +
            catalogSource +
            ' (entradas=' +
            Object.keys(got).length +
            ')',
        )
        break
      }
    }

    if (!catalogById) {
      logger.error('diag_catalog: nenhum endpoint de catálogo devolveu linhas mapeáveis')
      try {
        if (lockRec) {
          lockRec.set('value', '0')
          $app.save(lockRec)
        }
      } catch (_) {}
      return
    }

    // ---- índice por nome (fallback) — preenchido em tryCatalogUrl ----
    var catalogByName = { __pending: 1 }
    function rememberCatalogByName(rows) {
      for (var i = 0; i < rows.length; i++) {
        var rr = rows[i]
        if (!rr || typeof rr !== 'object') continue
        var nm = String(
          rr.desc_store_item || rr.name || rr.desc_product || rr.product_name || '',
        ).trim()
        var cat = String(
          rr.categoria ||
            rr.desc_category ||
            rr.category ||
            rr.desc_grupo ||
            rr.grupo ||
            rr.group ||
            rr.category_name ||
            rr.desc_group ||
            '',
        ).trim()
        if (nm && cat && !catalogByName[nm]) catalogByName[nm] = cat
      }
      delete catalogByName.__pending
    }
    // roda junto com o diagnóstico
    ;(function buildNameIndex() {
      for (var ui2 = 0; ui2 < CATALOG_URLS.length; ui2++) {
        try {
          var resp2 = $http.send({
            url: CATALOG_URLS[ui2],
            method: 'GET',
            headers: { accept: 'application/json', Authorization: 'Bearer ' + TOKEN },
            timeout: 90,
          })
          if (resp2.statusCode !== 200) continue
          var body2 = resp2.json
          if (typeof body2 === 'string') {
            try {
              body2 = JSON.parse(body2)
            } catch (_) {
              body2 = null
            }
          }
          if (!body2 || typeof body2 !== 'object') continue
          var link2 = body2.link || body2.url || body2.arquivo || body2.file || body2.download || ''
          if (typeof link2 === 'string' && link2.indexOf('http') === 0) {
            var r3 = $http.send({
              url: link2,
              method: 'GET',
              headers: { accept: 'application/json' },
              timeout: 120,
            })
            var b3 = r3.json
            if (typeof b3 === 'string') {
              try {
                b3 = JSON.parse(b3)
              } catch (_) {
                b3 = null
              }
            }
            body2 = b3
          }
          var rows3 = extractRows(body2)
          if (rows3.length > 0) {
            rememberCatalogByName(rows3)
            break
          }
        } catch (_) {}
      }
    })()

    // ============================================================
    // 2) Backfill de nov/2026 com catálogo
    // ============================================================
    logger.info(
      'diag_catalog: iniciando backfill nov/2026 (catálogo de ' +
        Object.keys(catalogById).length +
        ' entradas)',
    )

    var catMap = {}
    try {
      var mapRecs = $app.findRecordsByFilter('product_category_map', '', '', 10000, 0)
      for (var mi = 0; mi < mapRecs.length; mi++) {
        var g = String(mapRecs[mi].getString('grupo_saipos') || '')
          .trim()
          .toLowerCase()
        var c = String(mapRecs[mi].getString('categoria') || '').trim()
        if (g && c) catMap[g] = c
      }
    } catch (mErr) {
      logger.error(
        'diag_catalog: falha ao ler product_category_map: ' +
          (mErr && mErr.message ? mErr.message : String(mErr)),
      )
      try {
        if (lockRec) {
          lockRec.set('value', '0')
          $app.save(lockRec)
        }
      } catch (_) {}
      return
    }
    if (Object.keys(catMap).length === 0) {
      logger.error('diag_catalog: product_category_map vazia — abortando')
      try {
        if (lockRec) {
          lockRec.set('value', '0')
          $app.save(lockRec)
        }
      } catch (_) {}
      return
    }

    var LEGACY = {
      Refeições: 1,
      Lanches: 1,
      Congelados: 1,
      Bebidas: 1,
      Sobremesas: 1,
      'Sem categoria': 1,
    }
    var legacyCategory = (cat) => (LEGACY[cat] ? cat : 'Sem categoria')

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

    // grupo NUNCA vem de choices[]; só campos diretos seguros do item/catálogo
    function extractSourceGroup(item, catalog) {
      var idsi = item && item.id_store_item != null ? String(item.id_store_item) : ''
      if (idsi && catalog[idsi]) return catalog[idsi]
      var direct = [
        'desc_group',
        'desc_grupo',
        'grupo',
        'group',
        'desc_category',
        'category',
        'category_name',
        'categoria',
      ]
      for (var i = 0; item && i < direct.length; i++) {
        var v = item[direct[i]]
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
    function extractChannel(entry) {
      var ps = entry.partner_sale
      if (ps && typeof ps === 'object') {
        var n = ps.desc_partner_sale || ps.partner || ps.name || ''
        if (n) {
          var m1 = mapChannel(String(n))
          if (m1) return m1
        }
      }
      var pd = entry.partner_delivery
      if (pd && typeof pd === 'object') {
        var n2 = pd.desc_partner_sale || pd.partner || pd.name || ''
        if (n2) {
          var m2 = mapChannel(String(n2))
          if (m2) return m2
        }
      }
      if (entry.desc_partner_sale) {
        var m3 = mapChannel(String(entry.desc_partner_sale))
        if (m3) return m3
      }
      if (entry.desc_store_partner) {
        var m4 = mapChannel(String(entry.desc_store_partner))
        if (m4) return m4
      }
      var sp = entry.store_partner
      if (sp && typeof sp === 'object') {
        var n4 = sp.desc_store_partner || sp.desc_partner_sale || sp.name || ''
        if (n4) {
          var m5 = mapChannel(String(n4))
          if (m5) return m5
        }
      }
      var saleType = entry.id_sale_type
      if (saleType != null && STORE_SALE_TYPES[saleType]) return 'Loja / Restaurante'
      if (!ps && !pd && saleType === 1) return 'Telefone'
      return 'Loja / Restaurante'
    }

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
          encodeURIComponent(day + 'T00:00:00Z') +
          '&p_filter_date_end=' +
          encodeURIComponent(day + 'T23:59:59Z') +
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
              headers: { accept: 'application/json', Authorization: 'Bearer ' + TOKEN },
              timeout: 90,
            })
          } catch (httpErr) {
            logger.warn(
              'diag_catalog: erro HTTP ao buscar ' +
                day +
                ' (tentativa ' +
                (attempt + 1) +
                '/3): ' +
                (httpErr && httpErr.message ? String(httpErr.message) : String(httpErr)),
            )
            continue
          }
          if (resp.statusCode === 429) {
            logger.warn('diag_catalog: HTTP 429 em ' + day + ' — retry em 2s')
            sleep(2000)
            continue
          }
          if (resp.statusCode === 401 || resp.statusCode === 403)
            return { fatal: 'Token inválido (HTTP ' + resp.statusCode + ')' }
          if (resp.statusCode !== 200) {
            logger.warn('diag_catalog: HTTP ' + resp.statusCode + ' em ' + day)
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
            const cands = [
              data.data && data.data.data,
              data.data && data.data.results,
              data.data && data.data.items,
              data.data,
              data.items,
              data.results,
              data.rows,
            ]
            for (let ci = 0; ci < cands.length; ci++) {
              if (Array.isArray(cands[ci])) {
                rows = cands[ci]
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

    function extractItems(json) {
      if (Array.isArray(json)) return json
      if (!json || typeof json !== 'object') return []
      const cands = [
        json.data && json.data.data,
        json.data && json.data.results,
        json.data && json.data.items,
        json.data,
        json.items,
        json.results,
        json.sales,
        json.rows,
      ]
      for (var i = 0; i < cands.length; i++) {
        if (Array.isArray(cands[i])) return cands[i]
      }
      return []
    }

    var psCollection = $app.findCollectionByNameOrId('product_sales')
    var stats = { inserted: 0, updated: 0, errors: 0 }
    var syncedDays = 0
    var failedDays = 0
    var totalItems = 0
    var fatal = null
    var ungroupedProducts = {}
    var unmappedSources = {}

    for (var day = 1; day <= 30 && !fatal; day++) {
      var dayISO = '2026-11-' + (day < 10 ? '0' + day : String(day))
      var fetched = fetchDay(dayISO)
      if (fetched.fatal) {
        fatal = fetched.fatal
        break
      }
      if (fetched.error) {
        failedDays++
        logger.warn('diag_catalog: ' + dayISO + ' — ' + fetched.error)
        continue
      }
      var saleRows = fetched.rows
      var dayGroups = {}
      var dayItems = 0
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

          var idsi = item.id_store_item != null ? String(item.id_store_item) : ''
          // Grupo = categoria do catálogo (cardápio). Fallback: nome do produto
          // contra o catálogo; nunca choices[] (complementos).
          var sourceGroup = extractSourceGroup(item, catalogById)
          if (!sourceGroup && catalogByName[productName]) {
            sourceGroup = catalogByName[productName]
          }
          var channel = extractChannel(rec)
          if (!channel) channel = 'Loja / Restaurante'
          var key = dayISO + '|' + productName + '|' + channel
          if (!dayGroups[key]) {
            dayGroups[key] = {
              date: dayISO,
              product: productName,
              source: sourceGroup,
              idStoreItem: idsi,
              channel: channel,
              quantity: 0,
              value: 0,
            }
          }
          var q = parseNum(item.quantity)
          if (q <= 0) q = 1
          dayGroups[key].quantity += q
          var unit = parseNum(item.unit_price)
          if (item.total_amount != null) {
            var itemTotal = parseNum(item.total_amount)
            if (itemTotal > 0) unit = itemTotal
          }
          dayGroups[key].value += unit * q
        }
      }
      totalItems += dayItems
      // upsert
      var keys = Object.keys(dayGroups)
      for (var ki = 0; ki < keys.length; ki++) {
        var g = dayGroups[keys[ki]]
        var value = g.value
        if (!isFinite(value) || isNaN(value)) value = 0
        value = Math.round(value * 100) / 100
        var qty2 = g.quantity
        if (!isFinite(qty2) || isNaN(qty2)) qty2 = 0
        var filter =
          "date = '" +
          g.date +
          "' && product = '" +
          g.product.replace(/'/g, "\\'") +
          "' && channel = '" +
          g.channel +
          "'"
        var existing = []
        try {
          existing = $app.findRecordsByFilter('product_sales', filter, '', 1, 0)
        } catch (_) {
          existing = []
        }
        var sourceNorm = String(g.source || '')
          .trim()
          .toLowerCase()
        var prodNorm = String(g.product || '')
          .trim()
          .toLowerCase()
        var cat = catMap[sourceNorm] || catMap[prodNorm] || ''
        try {
          if (existing.length > 0) {
            var r = existing[0]
            r.set('quantity', qty2)
            r.set('value', value)
            if (g.source) r.set('source_category', g.source)
            if (cat) {
              r.set('category_name', cat)
              r.set('category', legacyCategory(cat))
            }
            $app.save(r)
            stats.updated++
          } else {
            var nr = new Record(psCollection)
            nr.set('date', g.date)
            nr.set('product', g.product)
            nr.set('source_category', g.source)
            if (!cat) cat = 'Sem categoria'
            nr.set('category_name', cat)
            nr.set('category', legacyCategory(cat))
            $app.save(nr)
            stats.inserted++
          }
        } catch (saveErr) {
          stats.errors++
          logger.warn(
            'diag_catalog: falha ao salvar product_sales date=' +
              g.date +
              ' | product=' +
              g.product +
              ' | erro=' +
              (saveErr && saveErr.message ? String(saveErr.message) : String(saveErr)),
          )
        }
        if (!cat) {
          if (g.source) unmappedSources[g.source] = (unmappedSources[g.source] || 0) + 1
          else ungroupedProducts[g.product] = (ungroupedProducts[g.product] || 0) + 1
        }
      }
      syncedDays++
      logger.info(
        'diag_catalog: ' + dayISO + ' — ' + dayItems + ' item(ns), ' + keys.length + ' produto(s)',
      )
      sleep(250)
    }

    // FASE 2: aplica o mapeamento sobre todo o período (inclui pré-existentes)
    if (!fatal) {
      var records = $app.findRecordsByFilter(
        'product_sales',
        "date >= '2026-11-01' && date <= '2026-11-30'",
        'date',
        200000,
        0,
      )
      var categorized = 0
      var noCat = 0
      for (var pi = 0; pi < records.length; pi++) {
        var pr = records[pi]
        var src = String(pr.getString('source_category') || '')
          .trim()
          .toLowerCase()
        var prod = String(pr.getString('product') || '')
          .trim()
          .toLowerCase()
        var cat2 = catMap[src] || catMap[prod] || ''
        if (cat2) {
          if (pr.getString('category_name') !== cat2) {
            pr.set('category_name', cat2)
            pr.set('category', legacyCategory(cat2))
            $app.save(pr)
          }
          categorized++
        } else {
          noCat++
        }
      }
      logger.info(
        'diag_catalog: concluído — dias=' +
          syncedDays +
          ' | falhas=' +
          failedDays +
          ' | itens=' +
          totalItems +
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
      logger.info(
        'diag_catalog: sem grupo no catálogo (produtos): ' +
          Object.keys(ungroupedProducts).join(', ').substring(0, 1500),
      )
      logger.info(
        'diag_catalog: fontes não mapeadas (source): ' +
          Object.keys(unmappedSources).join(', ').substring(0, 1500),
      )
    } else {
      logger.error('diag_catalog: abortado — ' + fatal)
      try {
        if (lockRec) {
          lockRec.set('value', '0')
          $app.save(lockRec)
        }
      } catch (_) {}
      return
    }

    try {
      let doneRec = null
      try {
        doneRec = $app.findFirstRecordByData('settings', 'key', 'diag_catalog_done')
      } catch (_) {}
      if (doneRec) {
        doneRec.set('value', '1')
        $app.save(doneRec)
      } else {
        const col2 = $app.findCollectionByNameOrId('settings')
        const doneNew = new Record(col2)
        doneNew.set('key', 'diag_catalog_done')
        doneNew.set('value', '1')
        $app.save(doneNew)
      }
      if (lockRec) {
        lockRec.set('value', '0')
        $app.save(lockRec)
      }
      logger.info('diag_catalog: flag diag_catalog_done gravada; lock liberado')
    } catch (fErr) {
      logger.warn(
        'diag_catalog: falha gravar flag done: ' +
          (fErr && fErr.message ? fErr.message : String(fErr)),
      )
    }
  } catch (outer) {
    $app
      .logger()
      .error(
        'diag_catalog: exceção não tratada: ' +
          (outer && outer.message ? String(outer.message) : String(outer)),
      )
  }
})
