// ===========================================================================
// DIAGNÓSTICO TEMPORÁRIO — REMOVE-SE depois da investigação.
//
// Descobrir de onde vem o GRUPO do produto (fonte de source_category):
//  1. Baixa o JSON bruto de 3 vendas do /v1/sales_items para ver a estrutura
//     real dos itens (campos rasos e aninhados).
//  2. Testa endpoints candidatos de cadastro de produtos/grupos da Saipos
//     (/v1/products, /v1/store_items, /v1/product_groups) para ver se algum
//     devolve produto → grupo.
//
// O resultado é GRAVADO na collection settings (key='diag_result_group'),
// porque os logs de runtime não ficam retidos. Cron de 1 minuto com flag
// 'diag_group2_done': roda UMA vez e não repete. Depois de lido, o hook é
// removido.
// ===========================================================================
cronAdd('diag_saipos_group_one_shot', '* * * * *', () => {
  const logger = $app.logger()
  try {
    let done = null
    try {
      const r = $app.findFirstRecordByData('settings', 'key', 'diag_group2_done')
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
      logger.error('Diag2: token Saipos não configurado — abortando')
      return
    }

    function probe(label, url) {
      try {
        const resp = $http.send({
          url: url,
          method: 'GET',
          headers: { accept: 'application/json', Authorization: 'Bearer ' + token },
          timeout: 60,
        })
        let body = ''
        try {
          if (resp.body) body = new TextDecoder().decode(resp.body)
          else if (resp.json) body = JSON.stringify(resp.json)
        } catch (_) {
          try {
            body = JSON.stringify(resp.json)
          } catch (_) {}
        }
        return (
          '\n\n===== ' +
          label +
          ' | HTTP ' +
          resp.statusCode +
          ' | body(4000): ' +
          body.substring(0, 4000)
        )
      } catch (e2) {
        return (
          '\n\n===== ' +
          label +
          ' | EXCEÇÃO: ' +
          (e2 && e2.message ? String(e2.message) : String(e2))
        )
      }
    }

    let result = ''

    // 1. Estrutura real de sales_items (3 vendas de um dia com movimento)
    result += probe(
      'sales_items',
      'https://data.saipos.io/v1/sales_items' +
        '?p_date_column_filter=shift_date' +
        '&p_filter_date_start=2026-12-24T00:00:00Z' +
        '&p_filter_date_end=2026-12-24T23:59:59Z' +
        '&p_limit=3&p_offset=0',
    )

    // 2. Endpoints candidatos de cadastro (produto → grupo)
    result += probe('products', 'https://data.saipos.io/v1/products?p_limit=5')
    result += probe('store_items', 'https://data.saipos.io/v1/store_items?p_limit=5')
    result += probe('product_groups', 'https://data.saipos.io/v1/product_groups?p_limit=5')

    // Grava o resultado na collection settings para leitura posterior
    try {
      const col = $app.findCollectionByNameOrId('settings')
      let rec = null
      try {
        rec = $app.findFirstRecordByData('settings', 'key', 'diag_result_group')
      } catch (_) {}
      if (rec) {
        rec.set('value', result)
        $app.save(rec)
      } else {
        const nr = new Record(col)
        nr.set('key', 'diag_result_group')
        nr.set('value', result)
        $app.save(nr)
      }
      logger.warn(
        'Diag2: resultado gravado em settings (diag_result_group), ' + result.length + ' chars',
      )
    } catch (fe) {
      logger.error(
        'Diag2: falha ao gravar resultado: ' + (fe && fe.message ? String(fe.message) : String(fe)),
      )
    }

    // Marca done para não rodar de novo
    try {
      let rec = null
      try {
        rec = $app.findFirstRecordByData('settings', 'key', 'diag_group2_done')
      } catch (_) {}
      if (rec) {
        rec.set('value', '1')
        $app.save(rec)
      } else {
        const col = $app.findCollectionByNameOrId('settings')
        const nr = new Record(col)
        nr.set('key', 'diag_group2_done')
        nr.set('value', '1')
        $app.save(nr)
      }
      logger.warn('Diag2: concluído — flag diag_group2_done gravada')
    } catch (fe) {
      logger.warn(
        'Diag2: falha ao gravar flag: ' + (fe && fe.message ? String(fe.message) : String(fe)),
      )
    }
  } catch (err) {
    logger.error(
      'Diag2: exceção não tratada: ' + (err && err.message ? String(err.message) : String(err)),
    )
  }
})
