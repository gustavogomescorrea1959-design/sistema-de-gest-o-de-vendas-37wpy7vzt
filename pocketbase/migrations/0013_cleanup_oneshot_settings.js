// Remove as flags de controle do cron one-shot de reprocessamento (job já
// removido do projeto). Idempotente: só apaga se existir.
migrate(
  (app) => {
    const keys = ['recat_oneshot_done', 'recat_oneshot_lock']
    for (const k of keys) {
      try {
        const rec = app.findFirstRecordByData('settings', 'key', k)
        if (rec) app.delete(rec)
      } catch (_) {}
    }
  },
  (app) => {
    // down: sem reversão (flags de job temporário já concluído).
  },
)
