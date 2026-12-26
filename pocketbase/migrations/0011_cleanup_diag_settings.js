// Remove registros de diagnóstico e flags de backfill one-shot antigos da
// collection `settings` (rodadas anteriores). Idempotente: em um banco vazio
// não encontra nada e não faz nada.
migrate(
  (app) => {
    const KEYS = [
      'diag_group_done',
      'diag_result_group',
      'diag_group2_done',
      'diag_paths',
      'diag_paths_done',
      'diag_saipos_structure_done',
      'diag_catalog_lock',
      'diag_catalog_done',
      'backfill_nov2026_v2_done',
      'backfill_nov2026_v2_lock',
    ]
    for (const key of KEYS) {
      try {
        const rec = app.findFirstRecordByData('settings', 'key', key)
        app.delete(rec)
      } catch (_) {}
    }
  },
  (app) => {
    // down: sem reversão (dados de diagnóstico descartados de propósito).
  },
)
