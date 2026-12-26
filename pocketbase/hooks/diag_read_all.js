// ===========================================================================
// DIAGNÓSTICO TEMPORÁRIO 4 — REMOVE-SE depois da investigação.
// Rota GET pública que concatena settings diag_paths + diag_result_group
// (resultados dos diagnósticos 1 e 2) num único texto legível.
// ===========================================================================
routerAdd('GET', '/backend/v1/diag-read-all', (e) => {
  try {
    let out = ''
    const keys = ['diag_paths', 'diag_result_group', 'diag3_done']
    for (const k of keys) {
      let rec = null
      try {
        rec = $app.findFirstRecordByData('settings', 'key', k)
      } catch (_) {
        rec = null
      }
      out += '\n\n########## ' + k + ' ##########\n'
      out += rec ? String(rec.getString('value') || '') : '(não encontrado)'
    }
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
