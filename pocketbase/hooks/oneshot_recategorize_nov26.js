// CRON ONE-SHOT TEMPORÁRIO — reprocessa novembro/2026 de product_sales e ZERA
// 'Sem categoria' usando o mapeamento do banco (product_category_map), com
// matching por nome: exato, por prefixo ("Buffet" casa "Buffet - FIDELIDADE
// 50% DESCONTO") e por palavra-chave ("Buffet Só Frango" → Refeições,
// "Kit Sopas (10 itens)" → Congelados, "Monte sua refeição - Segunda" → Refeições).
// Remove-se após a confirmação no banco.
onCronAdd('oneshot-recat-nov26', '* * * * *', (e) => {
  const FLAG = 'oneshot_recategorize_nov26'
  if ($os.getenv('SAIPOSS_ONESHOT_NOV26') === 'off') return
  let done = false
  try {
    done = $app.findCollectionByName('_superusers') ? true : false
  } catch (_) {
    done = false
  }
  try {
    const flagRecs = $app.findRecordsByFilter('settings', 'key = "' + FLAG + '"', '', 1, 0)
    if (flagRecs.length > 0 && flagRecs[0].getString('value') === 'done') {
      $app.logger().info('[One-shot nov/26] flag done — nada a fazer')
      return
    }
  } catch (err) {
    $app.logger().warn('[One-shot nov/26] settings read: ' + String(err))
    return
  }
  const lock = FLAG + '_lock'
  try {
    const lockRecs = $app.findRecordsByFilter('settings', 'key = "' + lock + '"', '', 1, 0)
    if (lockRecs.length > 0) {
      $app.logger().info('[One-shot nov/26] lock presente — sair')
      return
    }
  } catch (err) {
    $app.logger().warn('[One-shot nov/26] settings lock read: ' + String(err))
  }

  const catMap = {}
  function normKey(s) {
    return String(s || '')
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
  }
  try {
    const mapRecs = $app.findRecordsByFilter('product_category_map', '', '', 500, 0)
    for (const m of mapRecs) {
      const gk = normKey(m.getString('grupo_saipos'))
      const cv = String(m.getString('categoria') || '').trim()
      if (gk && cv) catMap[gk] = cv
    }
  } catch (mapErr) {
    $app
      .logger()
      .warn('[One-shot nov/26] falha ao carregar product_category_map: ' + String(mapErr))
    return
  }
  if (Object.keys(catMap).length === 0) {
    $app.logger().warn('[One-shot nov/26] product_category_map vazio — sair')
    return
  }
  // Palavra-chave → grupo do mapa (ex.: "buffet" → "Buffet", "kit" → "Kits")
  const keywords = [
    { kw: 'buffet', group: 'Buffet' },
    { kw: 'kit', group: 'Kits' },
    { kw: 'monte sua refeicao', group: 'Monte sua refeição' },
    { kw: 'monte sua refeição', group: 'Monte sua refeição' },
    { kw: 'cardapio de natal', group: 'Cardápio de Natal' },
  ]
  const VALID = {
    Refeições: 1,
    Lanches: 1,
    Congelados: 1,
    Bebidas: 1,
    Sobremesas: 1,
    'Sem categoria': 1,
  }
  function resolveCategory(product) {
    const nk = normKey(product)
    if (catMap[nk]) return catMap[nk]
    // prefixo: mapa key é prefixo do nome do produto
    for (const key in catMap) {
      if (nk.indexOf(key) === 0) return catMap[key]
    }
    // palavra-chave → grupo do mapa
    for (const k of keywords) {
      if (nk.indexOf(k.kw) >= 0 && catMap[normKey(k.group)]) return catMap[normKey(k.group)]
    }
    return ''
  }

  let totalScanned = 0
  let totalUpdated = 0
  const stillNoCategory = {}
  const PAGE = 500
  let offset = 0
  while (true) {
    let recs = []
    try {
      recs = $app.findRecordsByFilter(
        'product_sales',
        "date >= '2026-11-01' && date <= '2026-11-30' && category = 'Sem categoria'",
        '',
        PAGE,
        offset,
      )
    } catch (qErr) {
      $app.logger().warn('[One-shot nov/26] query falhou em offset ' + offset + ': ' + String(qErr))
      break
    }
    if (recs.length === 0) break
    for (const r of recs) {
      totalScanned++
      const prod = r.getString('product')
      const cat = resolveCategory(prod)
      if (cat && VALID[cat]) {
        r.set('category', cat)
        r.set('category_name', cat)
        $app.save(r)
        totalUpdated++
      } else {
        const key = prod || '(vazio)'
        stillNoCategory[key] = (stillNoCategory[key] || 0) + 1
      }
    }
    if (recs.length < PAGE) break
    offset += PAGE
  }

  // Segunda passada: reprocessa TUDO de novembro (não só 'Sem categoria'),
  // para pegar registros com categoria errada (ex.: 'Ultra-Congelado').
  let rescanUpdated = 0
  offset = 0
  while (true) {
    let recs2 = []
    try {
      recs2 = $app.findRecordsByFilter(
        'product_sales',
        "date >= '2026-11-01' && date <= '2026-11-30' && category != 'Refeições' && category != 'Lanches' && category != 'Congelados' && category != 'Bebidas' && category != 'Sobremesas' && category != 'Sem categoria'",
        '',
        PAGE,
        offset,
      )
    } catch (qErr) {
      $app
        .logger()
        .warn('[One-shot nov/26] segunda passada falhou em offset ' + offset + ': ' + String(qErr))
      break
    }
    if (recs2.length === 0) break
    for (const r of recs2) {
      const prod = r.getString('product')
      const cat = resolveCategory(prod)
      if (cat && VALID[cat]) {
        r.set('category', cat)
        r.set('category_name', cat)
        $app.save(r)
        rescanUpdated++
      }
    }
    if (recs2.length < PAGE) break
    offset += PAGE
  }

  $app
    .logger()
    .info(
      '[One-shot nov/26] concluído: scanned=' +
        totalScanned +
        ', updated=' +
        totalUpdated +
        ', rescanUpdated=' +
        rescanUpdated,
    )
  if (Object.keys(stillNoCategory).length > 0) {
    $app.logger().warn('[One-shot nov/26] ainda sem categoria: ' + JSON.stringify(stillNoCategory))
  } else {
    $app.logger().info('[One-shot nov/26] novembro/2026 ZERADO — nenhum registro sem categoria')
  }

  try {
    const flagRecs2 = $app.findRecordsByFilter('settings', 'key = "' + FLAG + '"', '', 1, 0)
    if (flagRecs2.length > 0) {
      flagRecs2[0].set('value', 'done')
      $app.save(flagRecs2[0])
      $app.logger().info('[One-shot nov/26] flag done gravada')
    }
  } catch (flagErr) {
    $app.logger().warn('[One-shot nov/26] settings write: ' + String(flagErr))
  }
})
