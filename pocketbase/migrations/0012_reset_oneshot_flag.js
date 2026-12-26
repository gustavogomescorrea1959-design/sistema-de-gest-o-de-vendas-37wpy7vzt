// Limpa as flags do one-shot de reprocessamento (nova rodada): a flag done é
// zerada para permitir uma nova execução e o lock fica '0'. Idempotente.
migrate(
  (app) => {
    const done = app.findFirstRecordByData('settings', 'key', 'recat_oneshot_done')
    if (done) {
      done.set('value', '0')
      app.save(done)
    }
    const lock = app.findFirstRecordByData('settings', 'key', 'recat_oneshot_lock')
    if (lock) {
      lock.set('value', '0')
      app.save(lock)
    }
  },
  (app) => {
    // down: sem reversão (flags de controle de job temporário).
  },
)
