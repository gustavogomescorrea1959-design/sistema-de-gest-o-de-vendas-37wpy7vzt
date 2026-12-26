// ===========================================================================
// DIAGNÓSTICO TEMPORÁRIO 3 — REMOVE-SE depois da investigação.
// Rota GET pública que concatena todos os settings key~'diag3_part*' em ordem
// (o dump folha-a-folha do 1º item de sales_items gravado pelo
// diag_saipos_item_dump.js).
// ===========================================================================
routerAdd('GET', '/backend/v1/diag-read-parts', (e) => {
  try {
    const recs = $app.findRecordsByFilter('settings', "key ~ 'diag3_part'", 'key', 50, 0)
    let out = ''
    for (const r of recs) out += r.getString('value') || ''
    return new Response(out, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  } catch (err) {
    return e.json(500, {
      error: err && err.message ? String(err.message) : String(err),
    })
  }
})
