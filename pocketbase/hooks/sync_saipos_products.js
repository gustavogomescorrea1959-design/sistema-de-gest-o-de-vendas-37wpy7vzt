// ===========================================================================
// Sincronização de ITENS VENDIDOS da Saipos (relatório "Itens Vendidos").
//
// Endpoint da Saipos: GET https://data.saipos.io/v1/sales_items
//   (mesma base e mesmo esquema de parâmetros do /v1/search_sales usado pelo
//   sync de vendas: p_date_column_filter, p_filter_date_start/end, p_limit,
//   p_offset; período máximo de 15 dias por requisição e limite de 500
//   requisições a cada 5 min → mesma segmentação e pausas/retry já usadas).
//
// A resposta traz vendas com o array `items` (layout-definicoes-itens-venda):
//   items[].desc_sale_item (produto), items[].quantity, items[].unit_price,
//   items[].deleted — itens removidos de vendas canceladas/deletadas NÃO
//   contam no relatório "Itens Vendidos" da Saipos, então filtramos igual.
//
// Categorias: NÃO são mais deduzidas por palavra-chave. O grupo/categoria
//   original que o Saipos informa para o item é gravado em
//   product_sales.source_category e a categoria do usuário vem do
//   mapeamento em product_category_map (planilha XLSX importada pelo admin
//   na aba Produtos). Sem mapeamento → "Sem categoria".
//
// Canais: extraídos do MESMO jeito do sync de vendas (desc_partner_sale /
// desc_store_partner / id_sale_type), com fallback "Loja / Restaurante" para
// parceiros não mapeados — igual ao comportamento do sync existente, que
// também aceita id_sale_type 1 (entrega sem parceiro) como Telefone.
//
// Gravação: upsert em product_sales por (date, product, channel), somando
//   quantity e value dos itens do período.
//
// IMPORTANTE (convenção do JSVM do PocketBase): callbacks de routerAdd rodam
// em um pool de VMs SEPARADO do que os registra — declarações de top-level NÃO
// são visíveis em runtime (ReferenceError). Toda a lógica fica inline dentro
// do callback, igual aos hooks sync_saipos.js e sync_saipos_all_2026.js.
// ===========================================================================
routerAdd(
  'POST',
  '/backend/v1/sync-saipos-products',
  (e) => {
    // --- Guarda de admin: só admin autenticado pode sincronizar ---
    var auth = e.auth
    if (!auth) {
      return e.json(401, { error: 'Não autenticado.' })
    }
    var isAdmin = false
    try {
      if (auth.isSuperuser && auth.isSuperuser()) {
        isAdmin = true
      }
    } catch (_) {}
    if (!isAdmin) {
      try {
        if (auth.getString && auth.getString('role') === 'admin') {
          isAdmin = true
        }
      } catch (_) {}
    }
    if (!isAdmin) {
      return e.json(403, {
        error: 'Apenas administradores podem executar a sincronização de produtos.',
      })
    }

    // --- Token (igual aos endpoints de sync de vendas) ---
    var token = $os.getenv('SAIPOS_API_TOKEN') || ''
    if (!token) {
      try {
        var settingsRec = $app.findFirstRecordByData('settings', 'key', 'SAIPOS_API_TOKEN')
        if (settingsRec) {
          token = settingsRec.getString('value')
        }
      } catch (_) {}
    }
    if (!token) {
      return e.json(500, {
        error: 'Token Saipos não configurado. Defina o secret SAIPOS_API_TOKEN.',
      })
    }
    token = token.replace(/^Bearer\s+/i, '').trim()

    var body = e.requestInfo().body || {}
    // Aceita ambas as chaves (startDate/endDate é o padrão novo; from/to era o
    // padrão antigo do frontend) para o período escolhido pelo admin respeitar.
    var startDateRaw = body.startDate || body.from || '2026-01-01'
    var endDateRaw = body.endDate || body.to || '2026-12-31'

    // --- Helpers (inline — cópia fiel do sync de vendas) ---

    function pad2(n) {
      n = String(n)
      return n.length < 2 ? '0' + n : n
    }

    function parseStartDate(s) {
      var m = String(s).match(/(\d{4})-(\d{2})-(\d{2})/)
      if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
      var d = new Date(s)
      if (!isNaN(d.getTime())) return d
      return null
    }

    function toISO(d) {
      return (
        d.getUTCFullYear() +
        '-' +
        pad2(d.getUTCMonth() + 1) +
        '-' +
        pad2(d.getUTCDate()) +
        'T' +
        pad2(d.getUTCHours()) +
        ':' +
        pad2(d.getUTCMinutes()) +
        ':' +
        pad2(d.getUTCSeconds())
      )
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

      if (CHANNEL_MAP[c]) {
        return CHANNEL_MAP[c]
      }

      if (c.indexOf('telefone') === 0) {
        return 'Telefone'
      }

      for (var k in CHANNEL_MAP) {
        var words = k.split(/\s+/)
        var wordCount = 0
        for (var wi = 0; wi < words.length; wi++) {
          if (words[wi].length > 0) wordCount++
        }
        if (wordCount >= 2 && c.indexOf(k) >= 0) {
          return CHANNEL_MAP[k]
        }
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
      if (saleType != null && STORE_SALE_TYPES[saleType]) {
        return 'Loja / Restaurante'
      }

      if (!psName && !spName && saleType === 1) {
        return 'Telefone'
      }

      // Fallback: parceiro existente mas não mapeado nos 7 canais → loja física
      return 'Loja / Restaurante'
    }

    function parseDateStr(raw) {
      var s = (raw || '').trim()
      var m = s.match(/(\d{2})\/(\d{2})\/(\d{4})/)
      if (m) return m[3] + '-' + m[2] + '-' + m[1]
      var im = s.match(/(\d{4})-(\d{2})-(\d{2})/)
      if (im) return im[0].substring(0, 10)
      return ''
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

    function extractItems(json) {
      if (Array.isArray(json)) return json
      if (!json || typeof json !== 'object') return []
      var candidates = [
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
      var keys = Object.keys(json)
      for (var k = 0; k < keys.length; k++) {
        if (Array.isArray(json[keys[k]])) return json[keys[k]]
      }
      return []
    }

    // --- Categorias: mapeamento dinâmico importado pelo admin ---
    // product_category_map: grupo_saipos (grupo/produto "Todos os Produtos"
    // do Saipos) → categoria do usuário. Carregado a cada execução.
    var catMap = {}
    var catMapEntries = 0
    try {
      var mapRecs = $app.findRecordsByFilter('product_category_map', '', '', 10000, 0)
      catMapEntries = mapRecs.length
      for (var m = 0; m < mapRecs.length; m++) {
        var grupoKey = normKey(mapRecs[m].getString('grupo_saipos'))
        var catVal = String(mapRecs[m].getString('categoria') || '').trim()
        if (grupoKey && catVal) catMap[grupoKey] = catVal
      }
    } catch (mapErr) {
      $app
        .logger()
        .warn(
          'Saipos produtos: falha ao carregar product_category_map: ' +
            (mapErr && mapErr.message ? String(mapErr.message) : String(mapErr)),
        )
    }

    function normKey(s) {
      return String(s || '')
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')
    }

    // --- Catálogo/cardápio Saipos: fonte DEFINITIVA do grupo do item ---
    // O grupo NÃO vem em choices[] (são COMPLEMENTOS: "Arroz Integral", "FF1").
    // Vem do cardápio: grupo/categoria cadastrado para o id_store_item.
    // O catálogo é construído UMA VEZ por execução (vários endpoints são
    // testados) e o fallback é o nome do produto dentro do cardápio.
    // Sem grupo/catalogo → 'Sem categoria'. NUNCA usar choices como grupo.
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

    function menuCategoryOf(rw) {
      if (!rw || typeof rw !== 'object') return ''
      return String(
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
    }

    function mapMenuRows(rows) {
      var byId = {}
      var byName = {}
      var mapped = 0
      for (var i = 0; i < rows.length; i++) {
        var rw = rows[i]
        if (!rw || typeof rw !== 'object') continue
        var cat = menuCategoryOf(rw)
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

    function fetchMenuJson(tok, url) {
      var resp = $http.send({
        url: url,
        method: 'GET',
        headers: { accept: 'application/json', Authorization: 'Bearer ' + tok },
        timeout: 90,
      })
      if (resp.statusCode !== 200) {
        $app.logger().warn('Saipos catálogo: ' + url + ' => HTTP ' + resp.statusCode)
        return null
      }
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
        var r2 = $http.send({
          url: link,
          method: 'GET',
          headers: { accept: 'application/json' },
          timeout: 120,
        })
        body = r2.json
        if (typeof body === 'string') {
          try {
            body = JSON.parse(body)
          } catch (_) {
            body = null
          }
        }
      }
      return body
    }

    function buildMenuCatalog(tok) {
      var urls = [
        'https://order-api.saipos.com/v2/catalog',
        'https://data.saipos.io/v1/store_items?p_limit=5000&p_offset=0',
        'https://data.saipos.io/v1/store_item?p_limit=5000&p_offset=0',
        'https://data.saipos.io/v1/products?p_limit=5000&p_offset=0',
        'https://data.saipos.io/v1/group_items?p_limit=5000&p_offset=0',
        'https://data.saipos.io/v1/product_groups?p_limit=5000&p_offset=0',
      ]
      for (var u = 0; u < urls.length; u++) {
        try {
          var body = fetchMenuJson(tok, urls[u])
          if (!body) continue
          var ex = extractMenuRows(body)
          if (ex.link) continue
          var mr = mapMenuRows(ex.rows || [])
          $app
            .logger()
            .info(
              'Saipos catálogo: ' +
                urls[u] +
                ' => linhas=' +
                (ex.rows || []).length +
                ', mapeados=' +
                mr.mapped,
            )
          if (mr.mapped > 0) return { byId: mr.byId, byName: mr.byName, source: urls[u] }
        } catch (cErr) {
          $app
            .logger()
            .warn(
              'Saipos catálogo: erro em ' +
                urls[u] +
                ': ' +
                (cErr && cErr.message ? cErr.message : String(cErr)),
            )
        }
      }
      return { byId: {}, byName: {}, source: '' }
    }

    var saiposMenu = buildMenuCatalog(token)
    var catalogById = saiposMenu.byId
    var catalogByName = saiposMenu.byName
    $app
      .logger()
      .info(
        'Saipos produtos: catálogo ' +
          (saiposMenu.source || 'INDISPONÍVEL') +
          ' — por id=' +
          Object.keys(catalogById).length +
          ', por nome=' +
          Object.keys(catalogByName).length,
      )

    // Grupo real do item: catálogo por id_store_item → campos diretos →
    // catálogo por nome do produto. NUNCA choices[] (complementos).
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

    function resolveCategory(sourceGroup, productName) {
      var byGroup = catMap[normKey(sourceGroup)]
      if (byGroup) return byGroup
      var byProduct = catMap[normKey(productName)]
      if (byProduct) return byProduct
      return 'Sem categoria'
    }

    // O campo antigo `category` é um select com valores fixos; categorias
    // novas (ex.: Combos) ficam só em category_name (texto).
    var LEGACY_CATEGORIES = {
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
    function requestWithRetry(url, timeoutSecs) {
      var MAX_ATTEMPTS = 3
      var res = null
      for (var attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        res = null
        var isTimeoutErr = false
        var isConnErr = false
        var caughtErrMsg = ''
        try {
          res = $http.send({
            url: url,
            method: 'GET',
            headers: {
              accept: 'application/json',
              Authorization: 'Bearer ' + token,
            },
            timeout: timeoutSecs,
          })
        } catch (err) {
          caughtErrMsg = err && err.message ? String(err.message) : ''
          var lowErr = caughtErrMsg.toLowerCase()
          if (
            lowErr.indexOf('deadline') >= 0 ||
            lowErr.indexOf('timeout') >= 0 ||
            lowErr.indexOf('context deadline') >= 0
          ) {
            isTimeoutErr = true
          } else {
            isConnErr = true
          }
        }

        if (isTimeoutErr || isConnErr) {
          if (attempt < MAX_ATTEMPTS - 1) {
            $app
              .logger()
              .warn(
                'Saipos produtos requisição falhou (' +
                  (isTimeoutErr ? 'timeout' : 'conexão') +
                  ') na tentativa ' +
                  (attempt + 1) +
                  '/' +
                  MAX_ATTEMPTS +
                  ' (' +
                  caughtErrMsg +
                  ') — retryando em 3s',
              )
            sleep(3000)
            continue
          }
          if (isTimeoutErr) {
            return {
              errorResponse: e.json(504, {
                error:
                  'Timeout: a API do Saipos demorou demais para responder após ' +
                  MAX_ATTEMPTS +
                  ' tentativas. Tente novamente em alguns instantes.',
              }),
            }
          }
          return {
            errorResponse: e.json(503, {
              error: 'Erro de conexão com a API do Saipos: ' + caughtErrMsg,
            }),
          }
        }

        var isPoolTimeout = false
        try {
          var rj = res.json
          if (rj && rj.code === 'PGRST003') isPoolTimeout = true
        } catch (_) {}
        if (!isPoolTimeout) {
          var rawBody = ''
          try {
            if (res.body) rawBody = new TextDecoder().decode(res.body)
          } catch (_) {}
          if (
            rawBody.indexOf('PGRST003') >= 0 ||
            rawBody.indexOf('Timed out acquiring connection') >= 0
          ) {
            isPoolTimeout = true
          }
        }

        if (isPoolTimeout) {
          if (attempt < MAX_ATTEMPTS - 1) {
            $app
              .logger()
              .warn(
                'Saipos produtos PGRST003 (pool) tentativa ' +
                  (attempt + 1) +
                  '/' +
                  MAX_ATTEMPTS +
                  ' — retry em 2s',
              )
            sleep(2000)
            continue
          }
          $app
            .logger()
            .error('Saipos produtos PGRST003: pool esgotado após ' + MAX_ATTEMPTS + ' tentativas')
          return {
            errorResponse: e.json(503, {
              error:
                'A API do Saipos está indisponível no momento (PGRST003). Tente novamente em alguns instantes.',
              code: 'PGRST003',
              retries: MAX_ATTEMPTS,
            }),
          }
        }

        return { res: res }
      }
      return { res: res }
    }

    function fetchSegment(startISO, endISO) {
      var allItems = []
      var offset = 0
      var limit = 1000
      var hasMore = true
      var maxPages = 500
      var segDiagnostic = null

      for (var page = 0; page < maxPages && hasMore; page++) {
        var apiUrl =
          'https://data.saipos.io/v1/sales_items' +
          '?p_date_column_filter=shift_date' +
          '&p_filter_date_start=' +
          encodeURIComponent(startISO) +
          '&p_filter_date_end=' +
          encodeURIComponent(endISO) +
          '&p_limit=' +
          limit +
          '&p_offset=' +
          offset

        var requestResult = requestWithRetry(apiUrl, 90)
        if (requestResult.errorResponse) return { errorResponse: requestResult.errorResponse }
        var res = requestResult.res

        if (res.statusCode === 401 || res.statusCode === 403) {
          return { errorResponse: e.json(401, { error: 'Token Saipos Inválido' }) }
        }
        if (res.statusCode === 404) {
          return {
            errorResponse: e.json(404, {
              error: 'Endpoint de itens vendidos não encontrado na API do Saipos: ' + apiUrl,
            }),
          }
        }
        if (res.statusCode === 429) {
          var retryAfter = res.headers['Retry-After'] || res.headers['retry-after'] || '60'
          return {
            errorResponse: e.json(429, {
              error:
                'Limite de requisições atingido. Tente novamente em ' + retryAfter + ' segundos.',
              retryAfter: parseInt(retryAfter),
            }),
          }
        }
        if (res.statusCode === 400) {
          var b400 = ''
          try {
            if (res.body) b400 = new TextDecoder().decode(res.body).substring(0, 500)
          } catch (_) {}
          $app
            .logger()
            .error('Saipos produtos 400 no segmento ' + startISO + '..' + endISO + ': ' + b400)
          return {
            errorResponse: e.json(502, {
              error: 'A API do Saipos rejeitou o período (HTTP 400). Detalhe: ' + b400,
            }),
          }
        }
        if (res.statusCode !== 200) {
          return {
            errorResponse: e.json(502, {
              error: 'Erro na API do Saipos (HTTP ' + res.statusCode + ')',
            }),
          }
        }

        var items = extractItems(res.json)

        if (page === 0) {
          var rj0 = res.json
          var rjType0 = Array.isArray(rj0) ? 'array' : rj0 === null ? 'null' : typeof rj0
          var topKeys0 =
            rj0 && typeof rj0 === 'object' && !Array.isArray(rj0) ? Object.keys(rj0) : []
          var rawSnippet0 = ''
          if (items.length === 0) {
            try {
              if (res.body) rawSnippet0 = new TextDecoder().decode(res.body).substring(0, 500)
            } catch (_) {}
          }
          segDiagnostic = {
            statusCode: res.statusCode,
            responseType: rjType0,
            topLevelKeys: topKeys0,
            itemsLength: items.length,
            firstItemKeys: items.length > 0 ? Object.keys(items[0]) : [],
            segmentStart: startISO,
            segmentEnd: endISO,
            rawBodySnippet: rawSnippet0,
          }
        }

        if (items.length === 0) {
          hasMore = false
          break
        }

        allItems = allItems.concat(items)

        if (items.length < limit) {
          hasMore = false
        } else {
          offset += limit
          // Pausa preventiva de 300ms entre páginas do mesmo segmento
          sleep(300)
        }
      }

      return { items: allItems, diagnostic: segDiagnostic }
    }

    // --- Segmentação do período em chunks de no máximo 15 dias ---
    var startD = parseStartDate(startDateRaw)
    var endD = parseStartDate(endDateRaw)
    if (!startD || !endD) {
      return e.json(400, {
        error: 'Formato de data inválido. Use YYYY-MM-DD (ex: 2026-01-01).',
      })
    }
    if (endD.getTime() < startD.getTime()) {
      return e.json(400, { error: 'endDate deve ser maior ou igual a startDate.' })
    }

    var MAX_DAYS = 15
    var DAY_MS = 24 * 60 * 60 * 1000
    var segments = []
    var cursor = new Date(startD.getTime())
    var finalEnd = new Date(endD.getTime())
    while (cursor.getTime() <= finalEnd.getTime()) {
      var segEnd = new Date(cursor.getTime() + (MAX_DAYS - 1) * DAY_MS)
      if (segEnd.getTime() > finalEnd.getTime()) segEnd = new Date(finalEnd.getTime())
      segments.push({ start: new Date(cursor.getTime()), end: new Date(segEnd.getTime()) })
      cursor = new Date(segEnd.getTime() + DAY_MS)
    }

    $app
      .logger()
      .info(
        'Saipos produtos: período ' +
          startDateRaw +
          '..' +
          endDateRaw +
          ' dividido em ' +
          segments.length +
          ' segmento(s) de até ' +
          MAX_DAYS +
          ' dias',
      )

    var allSales = []
    var firstPageDiagnostic = null

    for (var si = 0; si < segments.length; si++) {
      var seg = segments[si]
      var startISO = toISO(seg.start)
      var endISO = toISO(
        new Date(seg.end.getTime() + 23 * 60 * 60 * 1000 + 59 * 60 * 1000 + 59 * 1000),
      )
      var segResult = fetchSegment(startISO, endISO)
      if (segResult.errorResponse) return segResult.errorResponse
      allSales = allSales.concat(segResult.items)
      if (firstPageDiagnostic === null) firstPageDiagnostic = segResult.diagnostic

      // Pausa entre segmentos de 15 dias para liberar pool na Saipos
      if (si < segments.length - 1) {
        sleep(600)
      }
    }

    // --- Mapeamento da resposta para product_sales ---
    var groups = {}
    var skipped = 0
    var skippedOtherStore = 0
    var skippedDeletedItem = 0
    var totalItems = 0
    var productsWithoutCategory = new Set()

    for (var i = 0; i < allSales.length; i++) {
      var rec = allSales[i]

      var recStoreId = rec.id_store != null ? String(rec.id_store) : ''
      if (recStoreId && recStoreId !== '29090') {
        skippedOtherStore++
        continue
      }

      var rawDate = rec.shift_date || rec.data_venda || rec.date || rec.data || rec.sale_date || ''
      var dateStr = parseDateStr(rawDate)
      if (!dateStr) {
        skipped++
        continue
      }

      var recCanceled = rec.canceled || rec.cancelado || rec.canceled_sn || rec.is_canceled || ''
      if (isCanceledFlag(recCanceled)) continue

      // Canal vem da venda (mesma lógica do sync de vendas)
      var channel = extractChannel(rec)

      var saleItems = Array.isArray(rec.items) ? rec.items : []
      totalItems += saleItems.length

      for (var h = 0; h < saleItems.length; h++) {
        var item = saleItems[h]

        var itemDeleted =
          item.deleted ||
          item.deleted_sn ||
          item.is_deleted ||
          item.removed ||
          item.deleted_at ||
          ''
        if (isCanceledFlag(itemDeleted)) {
          skippedDeletedItem++
          continue
        }

        var productName = item.desc_sale_item || item.desc_product || item.product || ''
        productName = String(productName).trim()
        if (!productName) {
          skipped++
          continue
        }

        var qty = parseNum(item.quantity)
        if (qty <= 0) qty = 1

        var unit = parseNum(item.unit_price)
        if (item.total_amount != null) {
          var itemTotal = parseNum(item.total_amount)
          if (itemTotal > 0) unit = itemTotal
        }
        var value = unit * qty

        var sourceGroup = extractSourceGroup(item)
        var category = resolveCategory(sourceGroup, productName)
        if (category === 'Sem categoria') {
          productsWithoutCategory.add(productName)
        }

        var key = dateStr + '|' + productName + '|' + channel

        if (!groups[key]) {
          groups[key] = {
            date: dateStr,
            product: productName,
            category: category,
            source: sourceGroup,
            channel: channel,
            quantity: 0,
            value: 0,
          }
        }
        groups[key].quantity += qty
        groups[key].value += value
      }
    }

    $app
      .logger()
      .warn(
        'Saipos produtos: ' +
          allSales.length +
          ' venda(s) processada(s), ' +
          totalItems +
          ' item(ns). ' +
          productsWithoutCategory.size +
          ' produto(s) sem categoria.',
      )

    // --- Salvamento no banco + estatísticas por mês ---
    var collection = $app.findCollectionByNameOrId('product_sales')
    var inserted = 0
    var updated = 0
    var saveErrors = 0
    var monthStats = {}
    var keys = Object.keys(groups)

    for (var j = 0; j < keys.length; j++) {
      var g = groups[keys[j]]

      var value = g.value
      if (!isFinite(value) || isNaN(value)) value = 0
      value = Math.round(value * 100) / 100

      var qty = g.quantity
      if (!isFinite(qty) || isNaN(qty)) qty = 0

      var monthKey = (g.date || '').substring(0, 7)
      if (!monthStats[monthKey]) {
        monthStats[monthKey] = {
          month: monthKey,
          inserted: 0,
          updated: 0,
          quantity: 0,
          value: 0,
        }
      }
      monthStats[monthKey].value += value
      monthStats[monthKey].quantity += qty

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
      } catch (_) {}

      try {
        if (existing.length > 0) {
          existing[0].set('quantity', qty)
          existing[0].set('value', value)
          existing[0].set('source_category', g.source)
          existing[0].set('category_name', g.category)
          existing[0].set('category', legacyCategory(g.category))
          $app.save(existing[0])
          updated++
          monthStats[monthKey].updated++
        } else {
          var nr = new Record(collection)
          nr.set('date', g.date)
          nr.set('product', g.product)
          nr.set('source_category', g.source)
          nr.set('category_name', g.category)
          nr.set('category', legacyCategory(g.category))
          nr.set('channel', g.channel)
          nr.set('quantity', qty)
          nr.set('value', value)
          $app.save(nr)
          inserted++
          monthStats[monthKey].inserted++
        }
      } catch (saveErr) {
        saveErrors++
        var errMsg = saveErr && saveErr.message ? String(saveErr.message) : 'Erro desconhecido'
        $app
          .logger()
          .warn(
            'Saipos produtos: falha ao salvar product_sales date=' +
              g.date +
              ' | product=' +
              g.product +
              ' | channel=' +
              g.channel +
              ' | qty=' +
              qty +
              ' | value=' +
              value +
              ' | erro=' +
              errMsg,
          )
      }
    }

    // Ordena os meses cronologicamente para o retorno.
    var monthsArr = []
    var monthKeys = Object.keys(monthStats)
    monthKeys.sort()
    for (var mi = 0; mi < monthKeys.length; mi++) {
      var ms = monthStats[monthKeys[mi]]
      ms.value = Math.round(ms.value * 100) / 100
      monthsArr.push(ms)
    }

    $app
      .logger()
      .info(
        'Saipos produtos: concluído — inseridos=' +
          inserted +
          ' | atualizados=' +
          updated +
          ' | sem data=' +
          skipped +
          ' | itens removidos=' +
          skippedDeletedItem +
          ' | outra loja=' +
          skippedOtherStore +
          ' | erros de salvamento=' +
          saveErrors,
      )

    return e.json(200, {
      success: true,
      period: { startDate: startDateRaw, endDate: endDateRaw },
      insertedCount: inserted,
      updatedCount: updated,
      skippedCount: skipped,
      skippedDeletedItemCount: skippedDeletedItem,
      skippedOtherStoreCount: skippedOtherStore,
      segments: segments.length,
      totalSales: allSales.length,
      totalItems: totalItems,
      saveErrors: saveErrors,
      months: monthsArr,
      productsWithoutCategory: Array.from(productsWithoutCategory),
      categoryMapEntries: catMapEntries,
      diagnostic: firstPageDiagnostic || null,
    })
  },
  $apis.requireAuth(),
)

// ===========================================================================
// Cron diário de ITENS VENDIDOS ("Saipos products daily sync")
//   '0 10 * * *' = 07:00 em Brasília (UTC-3) — MESMO horário do cron de
//   vendas (saipos_daily_sync), que usa 10:00 UTC porque a Saipos só
//   consolida o dia anterior depois disso.
// Sincroniza os itens vendidos de ONTEM em BRT (UTC-3) em product_sales.
//
// Convenção do JSVM: o callback do cronAdd roda em um pool de VMs separado,
// então NÃO enxerga declarações de top-level nem o callback do routerAdd
// acima (ReferenceError). A lógica é duplicada inline, adaptada ao cron:
// sem objeto `e` — helpers retornam `{ error: msg }`, erros são logados e a
// execução aborta com `return` (nunca lança exceção ao scheduler).
// ===========================================================================
cronAdd('saipos_products_daily_sync', '0 10 * * *', () => {
  try {
    var nowUtc = new Date().toISOString()
    console.log('[Saipos produtos cron] Disparo: UTC = ' + nowUtc)
    $app.logger().info('Saipos produtos cron: iniciando sincronização diária de itens vendidos')

    // --- Token (igual aos endpoints de sync) ---
    var token = $os.getenv('SAIPOS_API_TOKEN') || ''
    if (!token) {
      try {
        var settingsRec = $app.findFirstRecordByData('settings', 'key', 'SAIPOS_API_TOKEN')
        if (settingsRec) {
          token = settingsRec.getString('value')
        }
      } catch (_) {}
    }
    if (!token) {
      $app
        .logger()
        .error('Saipos produtos cron: token não configurado (SAIPOS_API_TOKEN). Abortando.')
      return
    }
    token = token.replace(/^Bearer\s+/i, '').trim()

    // --- Helpers (tudo inline — o JSVM não enxerga declarações de top-level) ---

    function pad2(n) {
      n = String(n)
      return n.length < 2 ? '0' + n : n
    }

    function parseStartDate(s) {
      var m = String(s).match(/(\d{4})-(\d{2})-(\d{2})/)
      if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
      var d = new Date(s)
      if (!isNaN(d.getTime())) return d
      return null
    }

    function toISO(d) {
      return (
        d.getUTCFullYear() +
        '-' +
        pad2(d.getUTCMonth() + 1) +
        '-' +
        pad2(d.getUTCDate()) +
        'T' +
        pad2(d.getUTCHours()) +
        ':' +
        pad2(d.getUTCMinutes()) +
        ':' +
        pad2(d.getUTCSeconds())
      )
    }

    function parseDateStr(raw) {
      var s = (raw || '').trim()
      var m = s.match(/(\d{2})\/(\d{2})\/(\d{4})/)
      if (m) return m[3] + '-' + m[2] + '-' + m[1]
      var im = s.match(/(\d{4})-(\d{2})-(\d{2})/)
      if (im) return im[0].substring(0, 10)
      return ''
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

    function extractItems(json) {
      if (Array.isArray(json)) return json
      if (!json || typeof json !== 'object') return []
      var candidates = [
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
      var keys = Object.keys(json)
      for (var k = 0; k < keys.length; k++) {
        if (Array.isArray(json[keys[k]])) return json[keys[k]]
      }
      return []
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

    // --- Categorias: mapeamento dinâmico (idêntico ao endpoint manual) ---
    var catMap = {}
    try {
      var mapRecs = $app.findRecordsByFilter('product_category_map', '', '', 10000, 0)
      for (var m = 0; m < mapRecs.length; m++) {
        var grupoKey = normKey(mapRecs[m].getString('grupo_saipos'))
        var catVal = String(mapRecs[m].getString('categoria') || '').trim()
        if (grupoKey && catVal) catMap[grupoKey] = catVal
      }
    } catch (mapErr) {
      $app
        .logger()
        .warn(
          'Saipos produtos cron: falha ao carregar product_category_map: ' +
            (mapErr && mapErr.message ? String(mapErr.message) : String(mapErr)),
        )
    }

    function normKey(s) {
      return String(s || '')
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')
    }

    // --- Catálogo/cardápio Saipos: fonte DEFINITIVA do grupo do item ---
    // O grupo NÃO vem em choices[] (são COMPLEMENTOS: "Arroz Integral", "FF1").
    // Vem do cardápio: grupo/categoria cadastrado para o id_store_item.
    // O catálogo é construído UMA VEZ por execução (vários endpoints são
    // testados) e o fallback é o nome do produto dentro do cardápio.
    // Sem grupo/catalogo → 'Sem categoria'. NUNCA usar choices como grupo.
    function extractMenuRowsCron(json) {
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

    function menuCategoryOf(rw) {
      if (!rw || typeof rw !== 'object') return ''
      return String(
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
    }

    function mapMenuRowsCron(rows) {
      var byId = {}
      var byName = {}
      var mapped = 0
      for (var i = 0; i < rows.length; i++) {
        var rw = rows[i]
        if (!rw || typeof rw !== 'object') continue
        var cat = menuCategoryOf(rw)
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

    function fetchMenuJsonCron(tok, url) {
      var resp = null
      try {
        resp = $http.send({
          url: url,
          method: 'GET',
          headers: { accept: 'application/json', Authorization: 'Bearer ' + tok },
          timeout: 90,
        })
      } catch (mErr) {
        $app
          .logger()
          .warn(
            'Saipos catálogo cron: erro em ' +
              url +
              ': ' +
              (mErr && mErr.message ? mErr.message : String(mErr)),
          )
        return null
      }
      if (resp.statusCode !== 200) {
        $app.logger().warn('Saipos catálogo cron: ' + url + ' => HTTP ' + resp.statusCode)
        return null
      }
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
        var r2 = $http.send({
          url: link,
          method: 'GET',
          headers: { accept: 'application/json' },
          timeout: 120,
        })
        body = r2.json
        if (typeof body === 'string') {
          try {
            body = JSON.parse(body)
          } catch (_) {
            body = null
          }
        }
      }
      return body
    }

    function buildMenuCatalogCron(tok) {
      var urls = [
        'https://order-api.saipos.com/v2/catalog',
        'https://data.saipos.io/v1/store_items?p_limit=5000&p_offset=0',
        'https://data.saipos.io/v1/store_item?p_limit=5000&p_offset=0',
        'https://data.saipos.io/v1/products?p_limit=5000&p_offset=0',
        'https://data.saipos.io/v1/group_items?p_limit=5000&p_offset=0',
        'https://data.saipos.io/v1/product_groups?p_limit=5000&p_offset=0',
      ]
      for (var u = 0; u < urls.length; u++) {
        try {
          var body = fetchMenuJsonCron(tok, urls[u])
          if (!body) continue
          var ex = extractMenuRowsCron(body)
          if (ex.link) continue
          var mr = mapMenuRowsCron(ex.rows || [])
          $app
            .logger()
            .info(
              'Saipos catálogo cron: ' +
                urls[u] +
                ' => linhas=' +
                (ex.rows || []).length +
                ', mapeados=' +
                mr.mapped,
            )
          if (mr.mapped > 0) return { byId: mr.byId, byName: mr.byName, source: urls[u] }
        } catch (cErr) {
          $app
            .logger()
            .warn(
              'Saipos catálogo cron: erro em ' +
                urls[u] +
                ': ' +
                (cErr && cErr.message ? cErr.message : String(cErr)),
            )
        }
      }
      return { byId: {}, byName: {}, source: '' }
    }

    var saiposMenuCron = buildMenuCatalogCron(token)
    var catalogByIdCron = saiposMenuCron.byId
    var catalogByNameCron = saiposMenuCron.byName
    $app
      .logger()
      .info(
        'Saipos produtos cron: catálogo ' +
          (saiposMenuCron.source || 'INDISPONÍVEL') +
          ' — por id=' +
          Object.keys(catalogByIdCron).length +
          ', por nome=' +
          Object.keys(catalogByNameCron).length,
      )

    // Grupo real do item: catálogo por id_store_item → campos diretos →
    // catálogo por nome do produto. NUNCA choices[] (complementos).
    function extractSourceGroup(item) {
      var idsi = item && item.id_store_item != null ? String(item.id_store_item) : ''
      if (idsi && catalogByIdCron[idsi]) return catalogByIdCron[idsi]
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
      if (pn && catalogByNameCron[pn]) return catalogByNameCron[pn]
      return ''
    }

    function resolveCategory(sourceGroup, productName) {
      var byGroup = catMap[normKey(sourceGroup)]
      if (byGroup) return byGroup
      var byProduct = catMap[normKey(productName)]
      if (byProduct) return byProduct
      return 'Sem categoria'
    }

    var LEGACY_CATEGORIES = {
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

    // --- requestWithRetry / fetchSegment adaptados ao cron (sem `e`) ---
    function requestWithRetry(url, timeoutSecs) {
      var MAX_ATTEMPTS = 3
      var res = null
      for (var attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        res = null
        var isTimeoutErr = false
        var isConnErr = false
        var caughtErrMsg = ''
        try {
          res = $http.send({
            url: url,
            method: 'GET',
            headers: {
              accept: 'application/json',
              Authorization: 'Bearer ' + token,
            },
            timeout: timeoutSecs,
          })
        } catch (err) {
          caughtErrMsg = err && err.message ? String(err.message) : ''
          var lowErr = caughtErrMsg.toLowerCase()
          if (
            lowErr.indexOf('deadline') >= 0 ||
            lowErr.indexOf('timeout') >= 0 ||
            lowErr.indexOf('context deadline') >= 0
          ) {
            isTimeoutErr = true
          } else {
            isConnErr = true
          }
        }

        if (isTimeoutErr || isConnErr) {
          if (attempt < MAX_ATTEMPTS - 1) {
            $app
              .logger()
              .warn(
                'Saipos produtos cron requisição falhou (' +
                  (isTimeoutErr ? 'timeout' : 'conexão') +
                  ') na tentativa ' +
                  (attempt + 1) +
                  '/' +
                  MAX_ATTEMPTS +
                  ' (' +
                  caughtErrMsg +
                  ') — retryando em 3s',
              )
            sleep(3000)
            continue
          }
          if (isTimeoutErr) {
            return {
              error:
                'Timeout: a API do Saipos demorou demais para responder após ' +
                MAX_ATTEMPTS +
                ' tentativas.',
            }
          }
          return { error: 'Erro de conexão com a API do Saipos: ' + caughtErrMsg }
        }

        var isPoolTimeout = false
        try {
          var rj = res.json
          if (rj && rj.code === 'PGRST003') isPoolTimeout = true
        } catch (_) {}
        if (!isPoolTimeout) {
          var rawBody = ''
          try {
            if (res.body) rawBody = new TextDecoder().decode(res.body)
          } catch (_) {}
          if (
            rawBody.indexOf('PGRST003') >= 0 ||
            rawBody.indexOf('Timed out acquiring connection') >= 0
          ) {
            isPoolTimeout = true
          }
        }

        if (isPoolTimeout) {
          if (attempt < MAX_ATTEMPTS - 1) {
            $app
              .logger()
              .warn(
                'Saipos produtos cron PGRST003 (pool) tentativa ' +
                  (attempt + 1) +
                  '/' +
                  MAX_ATTEMPTS +
                  ' — retry em 2s',
              )
            sleep(2000)
            continue
          }
          $app
            .logger()
            .error(
              'Saipos produtos cron PGRST003: pool esgotado após ' + MAX_ATTEMPTS + ' tentativas',
            )
          return {
            error: 'A API do Saipos está indisponível no momento (PGRST003).',
          }
        }

        return { res: res }
      }
      return { res: res }
    }

    function fetchSegment(startISO, endISO) {
      var allItems = []
      var offset = 0
      var limit = 1000
      var hasMore = true
      var maxPages = 500

      for (var page = 0; page < maxPages && hasMore; page++) {
        var apiUrl =
          'https://data.saipos.io/v1/sales_items' +
          '?p_date_column_filter=shift_date' +
          '&p_filter_date_start=' +
          encodeURIComponent(startISO) +
          '&p_filter_date_end=' +
          encodeURIComponent(endISO) +
          '&p_limit=' +
          limit +
          '&p_offset=' +
          offset

        var requestResult = requestWithRetry(apiUrl, 90)
        if (requestResult.error) return { error: requestResult.error }
        var res = requestResult.res

        if (res.statusCode === 401 || res.statusCode === 403) {
          return { error: 'Token Saipos Inválido (HTTP ' + res.statusCode + ')' }
        }
        if (res.statusCode === 404) {
          return { error: 'Endpoint de itens vendidos não encontrado na API do Saipos: ' + apiUrl }
        }
        if (res.statusCode === 429) {
          var retryAfter = res.headers['Retry-After'] || res.headers['retry-after'] || '60'
          return {
            error:
              'Limite de requisições atingido. Tente novamente em ' + retryAfter + ' segundos.',
          }
        }
        if (res.statusCode === 400) {
          var b400 = ''
          try {
            if (res.body) b400 = new TextDecoder().decode(res.body).substring(0, 500)
          } catch (_) {}
          $app
            .logger()
            .error('Saipos produtos cron 400 no segmento ' + startISO + '..' + endISO + ': ' + b400)
          return {
            error: 'A API do Saipos rejeitou o período (HTTP 400). Detalhe: ' + b400,
          }
        }
        if (res.statusCode !== 200) {
          return { error: 'Erro na API do Saipos (HTTP ' + res.statusCode + ')' }
        }

        var items = extractItems(res.json)
        if (items.length === 0) {
          hasMore = false
          break
        }
        allItems = allItems.concat(items)
        if (items.length < limit) {
          hasMore = false
        } else {
          offset += limit
          sleep(300)
        }
      }

      return { items: allItems }
    }

    // --- Cálculo de "ontem" em horário de Brasília (UTC-3) ---
    // Mesma técnica do cron de vendas: BRT é sempre UTC-3 (o Brasil não usa
    // horário de verão desde 2019), então subtraímos 3h do instante UTC e
    // lemos os campos getUTC* do Date resultante; em seguida -1 dia.
    var now = new Date()
    var brtNow = new Date(now.getTime() - 3 * 60 * 60 * 1000)
    var yesterdayBrt = new Date(brtNow.getTime() - 24 * 60 * 60 * 1000)
    var startDateRaw =
      yesterdayBrt.getUTCFullYear() +
      '-' +
      pad2(yesterdayBrt.getUTCMonth() + 1) +
      '-' +
      pad2(yesterdayBrt.getUTCDate())
    var endDateRaw = startDateRaw

    $app
      .logger()
      .info(
        'Saipos produtos cron: sincronizando itens vendidos de ' + startDateRaw + ' (ontem BRT)',
      )

    var startD = parseStartDate(startDateRaw)
    var endD = parseStartDate(endDateRaw)
    if (!startD || !endD) {
      $app.logger().error('Saipos produtos cron: data de ontem inválida: ' + startDateRaw)
      return
    }

    // 1 dia = 1 segmento (a API da Saipos rejeita períodos > 15 dias)
    var startISO = toISO(startD)
    var endISO = toISO(new Date(endD.getTime() + 23 * 60 * 60 * 1000 + 59 * 60 * 1000 + 59 * 1000))
    var segResult = fetchSegment(startISO, endISO)
    if (segResult.error) {
      $app
        .logger()
        .error(
          'Saipos produtos cron: erro ao buscar ' +
            startISO +
            '..' +
            endISO +
            ': ' +
            segResult.error,
        )
      return
    }
    var allSales = segResult.items

    // --- Mapeamento para product_sales (idêntico ao endpoint manual) ---
    var groups = {}
    var skipped = 0
    var skippedOtherStore = 0
    var skippedDeletedItem = 0
    var totalItems = 0
    var productsWithoutCategory = new Set()

    for (var i = 0; i < allSales.length; i++) {
      var rec = allSales[i]

      var recStoreId = rec.id_store != null ? String(rec.id_store) : ''
      if (recStoreId && recStoreId !== '29090') {
        skippedOtherStore++
        continue
      }

      var rawDate = rec.shift_date || rec.data_venda || rec.date || rec.data || rec.sale_date || ''
      var dateStr = parseDateStr(rawDate)
      if (!dateStr) {
        skipped++
        continue
      }

      var recCanceled = rec.canceled || rec.cancelado || rec.canceled_sn || rec.is_canceled || ''
      if (isCanceledFlag(recCanceled)) continue

      var channel = extractChannel(rec)

      var saleItems = Array.isArray(rec.items) ? rec.items : []
      totalItems += saleItems.length

      for (var h = 0; h < saleItems.length; h++) {
        var item = saleItems[h]

        var itemDeleted =
          item.deleted ||
          item.deleted_sn ||
          item.is_deleted ||
          item.removed ||
          item.deleted_at ||
          ''
        if (isCanceledFlag(itemDeleted)) {
          skippedDeletedItem++
          continue
        }

        var productName = item.desc_sale_item || item.desc_product || item.product || ''
        productName = String(productName).trim()
        if (!productName) {
          skipped++
          continue
        }

        var qty = parseNum(item.quantity)
        if (qty <= 0) qty = 1

        var unit = parseNum(item.unit_price)
        if (item.total_amount != null) {
          var itemTotal = parseNum(item.total_amount)
          if (itemTotal > 0) unit = itemTotal
        }
        var value = unit * qty

        var sourceGroup = extractSourceGroup(item)
        var category = resolveCategory(sourceGroup, productName)
        if (category === 'Sem categoria') {
          productsWithoutCategory.add(productName)
        }

        var key = dateStr + '|' + productName + '|' + channel
        if (!groups[key]) {
          groups[key] = {
            date: dateStr,
            product: productName,
            category: category,
            source: sourceGroup,
            channel: channel,
            quantity: 0,
            value: 0,
          }
        }
        groups[key].quantity += qty
        groups[key].value += value
      }
    }

    // --- Salvamento no banco (upsert por date+product+channel) ---
    var collection = $app.findCollectionByNameOrId('product_sales')
    var inserted = 0
    var updated = 0
    var saveErrors = 0
    var keys = Object.keys(groups)

    for (var j = 0; j < keys.length; j++) {
      var g = groups[keys[j]]

      var value = g.value
      if (!isFinite(value) || isNaN(value)) value = 0
      value = Math.round(value * 100) / 100

      var qty = g.quantity
      if (!isFinite(qty) || isNaN(qty)) qty = 0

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
      } catch (_) {}

      try {
        if (existing.length > 0) {
          existing[0].set('quantity', qty)
          existing[0].set('value', value)
          existing[0].set('source_category', g.source)
          existing[0].set('category_name', g.category)
          existing[0].set('category', legacyCategory(g.category))
          $app.save(existing[0])
          updated++
        } else {
          var nr = new Record(collection)
          nr.set('date', g.date)
          nr.set('product', g.product)
          nr.set('source_category', g.source)
          nr.set('category_name', g.category)
          nr.set('category', legacyCategory(g.category))
          nr.set('channel', g.channel)
          nr.set('quantity', qty)
          nr.set('value', value)
          $app.save(nr)
          inserted++
        }
      } catch (saveErr) {
        saveErrors++
        var errMsg = saveErr && saveErr.message ? String(saveErr.message) : 'Erro desconhecido'
        $app
          .logger()
          .warn(
            'Saipos produtos cron: falha ao salvar product_sales date=' +
              g.date +
              ' | product=' +
              g.product +
              ' | channel=' +
              g.channel +
              ' | erro=' +
              errMsg,
          )
      }
    }

    console.log(
      '[Saipos produtos cron] Vendas recebidas da Saipos: ' +
        allSales.length +
        ' | itens: ' +
        totalItems,
    )
    $app
      .logger()
      .info(
        'Saipos produtos cron: sincronização de ' +
          startDateRaw +
          ' concluída — inseridos=' +
          inserted +
          ' | atualizados=' +
          updated +
          ' | sem data/produto=' +
          skipped +
          ' | itens removidos=' +
          skippedDeletedItem +
          ' | outra loja=' +
          skippedOtherStore +
          ' | erros de salvamento=' +
          saveErrors,
      )
  } catch (error) {
    console.error('[Saipos produtos cron] ERRO:', error)
    var errorStack = error && error.stack ? error.stack : ''
    var errorMessage = error && error.message ? error.message : String(error)
    $app
      .logger()
      .error(
        '[Saipos produtos cron] Exceção não tratada capturada no cron: ' +
          errorMessage +
          (errorStack ? ' | stack: ' + errorStack : ''),
      )
  }
})
