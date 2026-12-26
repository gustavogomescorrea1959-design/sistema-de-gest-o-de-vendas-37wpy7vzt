// ===========================================================================
// DIAGNÓSTICO TEMPORÁRIO #2 — REMOVE-SE depois da investigação.
//
// Percorre RECURSIVAMENTE o JSON de 1 venda (com seus items) do
// /v1/sales_items e lista TODOS os caminhos (dot-notation) que terminam em
// string não vazia contendo "executiv" (case-insensitive) — ou seja, onde o
// texto de um grupo (ex.: "Executivo") aparece na estrutura. Grava o
// resultado em settings (key='diag_paths'), max ~3900 chars.
// Cron de 1 minuto com flag 'diag_paths_done': roda UMA vez.
// ===========================================================================
cronAdd('diag_saipos_paths_one_shot', '* * * * *', () => {
  const logger = $app.logger()
  try {
    let done = null
    try {
      const r = $app.findFirstRecordByData('settings', 'key', 'diag_paths_done')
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
      logger.error('Diag3: token Saipos não configurado — abortando')
      return
    }

    const resp = $http.send({
      url:
        'https://data.saipos.io/v1/sales_items' +
        '?p_date_column_filter=shift_date' +
        '&p_filter_date_start=2026-12-24T00:00:00Z' +
        '&p_filter_date_end=2026-12-24T23:59:59Z' +
        '&p_limit=3&p_offset=0',
      method: 'GET',
      headers: { accept: 'application/json', Authorization: 'Bearer ' + token },
      timeout: 90,
    })
    if (resp.statusCode !== 200) {
      logger.error('Diag3: HTTP ' + resp.statusCode)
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
      logger.error('Diag3: resposta sem vendas')
      return
    }

    // Acha uma venda que tenha items não vazio
    let sale = null
    for (const s of data) {
      if (s && Array.isArray(s.items) && s.items.length > 0) {
        sale = s
        break
      }
    }
    if (!sale) sale = data[0]

    // Percorre recursivamente e anota os caminhos de todas as strings
    const allPaths = []
    const groupPaths = []
    const walk = (obj, prefix) => {
      if (obj == null) return
      if (typeof obj === 'string') {
        allPaths.push(prefix + ' = "' + obj + '"')
        if (/execut|bebida|lanche|combo|sobremes|congelad/i.test(obj)) {
          groupPaths.push(prefix + ' = "' + obj + '"')
        }
        return
      }
      if (typeof obj !== 'object') return
      if (Array.isArray(obj)) {
        // arrays: só o primeiro elemento (para não repetir)
        if (obj.length > 0) walk(obj[0], prefix + '[]')
        return
      }
      const keys = Object.keys(obj)
      for (const k of keys) {
        walk(obj[k], prefix ? prefix + '.' + k : k)
      }
    }
    // Limita o tamanho: percorre a venda inteira, mas strings curtas demais
    // não interessam — filtra por comprimento >= 3 quando for anotar grupos.
    walk(sale, 'sale')

    let out = 'venda: ' + (sale.desc_partner_sale || sale.id || '?') + '\n'
    out += '--- caminhos com texto de grupo ---\n'
    out += groupPaths.slice(0, 40).join('\n')
    out += '\n--- todas as strings (primeiras 80) ---\n'
    out += allPaths.slice(0, 80).join('\n')
    if (out.length > 3900) out = out.substring(0, 3900)

    try {
      const col = $app.findCollectionByNameOrId('settings')
      let rec = null
      try {
        rec = $app.findFirstRecordByData('settings', 'key', 'diag_paths')
      } catch (_) {}
      if (rec) {
        rec.set('value', out)
        $app.save(rec)
      } else {
        const nr = new Record(col)
        nr.set('key', 'diag_paths')
        nr.set('value', out)
        $app.save(nr)
      }
      logger.warn('Diag3: resultado gravado em settings (diag_paths), ' + out.length + ' chars')
    } catch (fe) {
      logger.error(
        'Diag3: falha ao gravar resultado: ' + (fe && fe.message ? String(fe.message) : String(fe)),
      )
    }

    try {
      let rec = null
      try {
        rec = $app.findFirstRecordByData('settings', 'key', 'diag_paths_done')
      } catch (_) {}
      if (rec) {
        rec.set('value', '1')
        $app.save(rec)
      } else {
        const settingsCol = $app.findCollectionByNameOrId('settings')
        const nr = new Record(settingsCol)
        nr.set('key', 'diag_paths_done')
        nr.set('value', '1')
        $app.save(nr)
      }
      logger.warn('Diag3: concluído — flag diag_paths_done gravada')
    } catch (fe) {
      logger.warn(
        'Diag3: falha ao gravar flag: ' + (fe && fe.message ? String(fe.message) : String(fe)),
      )
    }
  } catch (err) {
    logger.error(
      'Diag3: exceção não tratada: ' + (err && err.message ? String(err.message) : String(err)),
    )
  }
})
