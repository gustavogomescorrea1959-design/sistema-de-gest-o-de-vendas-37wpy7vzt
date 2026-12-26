// DIAGNÓSTICO TEMPORÁRIO — REMOVE-SE.
// Testa endpoint /v2/catalog da Order API (fonte real do grupo = categoria do
// cardápio por id_store_item) e grava o resultado em `settings` (logs de cron
// não aparecem no stream de hooks — o resultado precisa ser lido do banco).
cronAdd('diag_saipos_structure', '* * * * *', () => {
  try {
    // Flag done: roda uma única vez
    try {
      const done = $app.findFirstRecordByData('settings', 'key', 'diag_saipos_structure_done')
      if (done && done.getString('value') === '1') return
    } catch (_) {}

    let token = $os.getenv('SAIPOS_API_TOKEN') || ''
    if (!token) {
      try {
        const rec = $app.findFirstRecordByData('settings', 'key', 'SAIPOS_API_TOKEN')
        if (rec) token = rec.getString('value')
      } catch (_) {}
    }
    token = String(token || '')
      .replace(/^Bearer\s+/i, '')
      .trim()
    if (!token) return

    const upsertSetting = (key, value) => {
      let rec = null
      try {
        rec = $app.findFirstRecordByData('settings', 'key', key)
      } catch (_) {}
      const col = $app.findCollectionByNameOrId('settings')
      if (!rec) {
        rec = new Record(col)
        rec.set('key', key)
      }
      rec.set('value', String(value).substring(0, 9000))
      $app.save(rec)
    }

    // 1. Order API: cardápio (categoria por id_store_item)
    const catalogUrls = [
      'https://order-api.saipos.com/v2/catalog',
      'https://order-api.saipos.com/v2/catalog?store_id=29090',
      'https://order-api.saipos.com/v2/catalog?loja=29090',
      'https://order-api.saipos.com/v2/catalog?store=29090',
    ]
    let catalogFound = ''
    for (var i = 0; i < catalogUrls.length; i++) {
      try {
        const resp = $http.send({
          url: catalogUrls[i],
          method: 'GET',
          headers: { accept: 'application/json', Authorization: 'Bearer ' + token },
          timeout: 60,
        })
        let body = resp.json
        if (typeof body === 'string') {
          try {
            body = JSON.parse(body)
          } catch (_) {
            body = null
          }
        }
        let preview = String(JSON.stringify(body)).substring(0, 2500)
        const line = 'HTTP ' + resp.statusCode + ' | ' + catalogUrls[i] + ' => ' + preview
        if (!catalogFound) catalogFound = line
        else catalogFound += '\n\n---\n\n' + line
        if (resp.statusCode === 200 && body) {
          try {
            upsertSetting('diag_catalog_data', String(JSON.stringify(body)).substring(0, 9000))
          } catch (_) {}
          break
        }
      } catch (e2) {
        const line =
          'ERRO | ' + catalogUrls[i] + ' => ' + (e2 && e2.message ? e2.message : String(e2))
        if (!catalogFound) catalogFound = line
        else catalogFound += '\n\n---\n\n' + line
      }
      sleep(400)
    }
    try {
      upsertSetting('diag_catalog_result', catalogFound || 'vazio')
    } catch (_) {}
  } catch (err) {
    try {
      const col = $app.findCollectionByNameOrId('settings')
      const nr = new Record(col)
      nr.set('key', 'diag_catalog_result')
      nr.set('value', 'EXCEÇÃO: ' + (err && err.message ? err.message : String(err)))
      $app.save(nr)
    } catch (_) {}
  }
})
