// ===========================================================================
// DIAGNÓSTICO TEMPORÁRIO #3 — REMOVE-SE depois da investigação.
// Dump COMPLETO (sem truncar) do 1º item de uma venda de sales_items,
// dividido em várias settings rows (diag3_part0..n, cada uma ≤1500 chars)
// para não sofrer truncamento na leitura.
// Flag: diag3_done. Cron a cada minuto, roda uma vez.
// ===========================================================================
cronAdd('diag_saipos_item_dump', '* * * * *', () => {
  const logger = $app.logger()
  try {
    let done = null
    try {
      const r = $app.findFirstRecordByData('settings', 'key', 'diag3_done')
      if (r) done = r.getString('value')
    } catch (_) {}
    if (done === '1') return

    let token = $os.getenv('SAIPOS_API_TOKEN') || ''
    if (!token) {
      try {
        const sr = $app.findFirstRecordByData('settings', 'key', 'SAIPOS_API_TOKEN')
        if (sr) token = sr.getString('value')
      } catch (_) {}
    }
    token = String(token || '')
      .replace(/^Bearer\s+/i, '')
      .trim()
    if (!token) {
      logger.error('Diag4: token Saipos não configurado')
      return
    }

    const resp = $http.send({
      url:
        'https://data.saipos.io/v1/sales_items' +
        '?p_date_column_filter=shift_date' +
        '&p_filter_date_start=2026-11-15T00:00:00Z' +
        '&p_filter_date_end=2026-11-15T23:59:59Z' +
        '&p_limit=2&p_offset=0',
      method: 'GET',
      headers: { accept: 'application/json', Authorization: 'Bearer ' + token },
      timeout: 90,
    })
    if (resp.statusCode !== 200) {
      logger.error('Diag4: HTTP ' + resp.statusCode)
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
    if (data && !Array.isArray(data) && typeof data === 'object') {
      const cands = [data.data && data.data.data, data.data, data.items, data.results]
      for (const c of cands) {
        if (Array.isArray(c)) {
          data = c
          break
        }
      }
    }
    if (!Array.isArray(data) || data.length === 0) {
      logger.error('Diag4: resposta sem vendas')
      return
    }
    const sale = data[0]

    // Dump folha a folha: path = tipo valor
    const lines = []
    const walk = (obj, prefix) => {
      if (obj == null) {
        lines.push(prefix + ' = null')
        return
      }
      if (typeof obj === 'string') {
        lines.push(prefix + ' [str] = "' + obj + '"')
        return
      }
      if (typeof obj === 'number' || typeof obj === 'boolean') {
        lines.push(prefix + ' [' + typeof obj + '] = ' + String(obj))
        return
      }
      if (Array.isArray(obj)) {
        lines.push(prefix + ' [array len=' + obj.length + ']')
        if (obj.length > 0) walk(obj[0], prefix + '[0]')
        return
      }
      if (typeof obj === 'object') {
        const keys = Object.keys(obj)
        for (const k of keys) walk(obj[k], prefix ? prefix + '.' + k : k)
        return
      }
      lines.push(prefix + ' [' + typeof obj + ']')
    }
    walk(sale, 'sale')

    // Divide em chunks de 1400 chars
    const parts = []
    let cur = ''
    for (const l of lines) {
      if ((cur + l + '\n').length > 1400) {
        parts.push(cur)
        cur = ''
      }
      cur += l + '\n'
    }
    if (cur) parts.push(cur)

    const col = $app.findCollectionByNameOrId('settings')
    for (let p = 0; p < parts.length && p < 12; p++) {
      let rec = null
      try {
        rec = $app.findFirstRecordByData('settings', 'key', 'diag3_part' + p)
      } catch (_) {}
      if (rec) {
        rec.set('value', parts[p])
        $app.save(rec)
      } else {
        const nr = new Record(col)
        nr.set('key', 'diag3_part' + p)
        nr.set('value', parts[p])
        $app.save(nr)
      }
    }

    let rec2 = null
    try {
      rec2 = $app.findFirstRecordByData('settings', 'key', 'diag3_done')
    } catch (_) {}
    if (rec2) {
      rec2.set('value', '1')
      $app.save(rec2)
    } else {
      const nr2 = new Record(col)
      nr2.set('key', 'diag3_done')
      nr2.set('value', '1')
      $app.save(nr2)
    }
    logger.warn(
      'Diag4: gravado diag3_part0..' + (parts.length - 1) + ' (' + lines.length + ' linhas)',
    )
  } catch (err) {
    logger.error('Diag4: exceção: ' + (err && err.message ? String(err.message) : String(err)))
  }
})
