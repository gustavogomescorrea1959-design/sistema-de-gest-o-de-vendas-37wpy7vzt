// Cria a collection product_category_map (categoria -> grupo Saipos) e
// adiciona o campo source_category em product_sales.
//
// product_category_map guarda o mapeamento importado da planilha XLSX do
// admin: cada grupo/produto como classificado no Saipos ("Todos os Produtos")
// aponta para a categoria do usuário. O app lê o mapeamento em runtime —
// nenhum valor é embutido no código.
//
// source_category em product_sales guarda o nome ORIGINAL do grupo/categoria
// informado pela Saipos para o item vendido (coluna "grupo" do relatório).
// Recategorizações retroativas usam esse campo para reclassificar.
migrate(
  (app) => {
    // 1. Nova collection product_category_map
    if (!app.hasTable('product_category_map')) {
      const map = new Collection({
        name: 'product_category_map',
        type: 'base',
        listRule: "@request.auth.id != ''",
        viewRule: "@request.auth.id != ''",
        createRule: "@request.auth.id != ''",
        updateRule: "@request.auth.id != ''",
        deleteRule: "@request.auth.id != ''",
        fields: [
          { name: 'categoria', type: 'text', required: true },
          { name: 'grupo_saipos', type: 'text', required: true },
          { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
          { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
        ],
        indexes: [
          'CREATE UNIQUE INDEX idx_product_category_map_grupo ON product_category_map (grupo_saipos)',
        ],
      })
      app.save(map)
    }

    // 2. Campo source_category em product_sales (texto livre — vem da Saipos)
    const ps = app.findCollectionByNameOrId('product_sales')
    if (!ps.fields.getByName('source_category')) {
      ps.fields.add(new TextField({ name: 'source_category', required: false }))
      app.save(ps)
    }
  },
  (app) => {
    const ps = app.findCollectionByNameOrId('product_sales')
    if (ps.fields.getByName('source_category')) {
      ps.fields.removeByName('source_category')
      app.save(ps)
    }
    if (app.hasTable('product_category_map')) {
      app.delete(app.findCollectionByNameOrId('product_category_map'))
    }
  },
)
