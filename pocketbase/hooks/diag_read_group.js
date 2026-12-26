// ===========================================================================
// DIAGNÓSTICO TEMPORÁRIO 2 — REMOVE-SE depois da investigação.
//
// Expõe via rota GET pública o campo `value` do registro settings
// key='diag_result_group' (corpo bruto de uma resposta sales_items gravado
// pelo hook diag_saipos_group.js da rodada anterior) — os logs de runtime não
// retêm texto longo e o painel trunca o campo, então esta rota é a única
// forma de ler o JSON completo.
// ===========================================================================
routerAdd('GET', '/backend/v1/diag-read-group', (e) => {
  try {
    let rec = null
    try {
      rec = $app.findFirstRecordByData('settings', 'key', 'diag_result_group')
    } catch (_) {
      rec = null
    }
    if (!rec) {
      return e.json(404, { error: 'diag_result_group não encontrado' })
    }
    const value = rec.getString('value') || ''
    return new Response(value, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  } catch (err) {
    return e.json(500, {
      error: err && err.message ? String(err.message) : String(err),
    })
  }
})
