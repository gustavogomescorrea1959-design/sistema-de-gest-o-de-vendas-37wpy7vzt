migrate(
  (app) => {
    const productSales = new Collection({
      name: 'product_sales',
      type: 'base',
      listRule: "@request.auth.id != ''",
      viewRule: "@request.auth.id != ''",
      createRule: "@request.auth.id != ''",
      updateRule: "@request.auth.id != ''",
      deleteRule: "@request.auth.id != ''",
      fields: [
        { name: 'date', type: 'text', required: true },
        { name: 'product', type: 'text', required: true },
        {
          name: 'category',
          type: 'select',
          required: true,
          values: ['Refeições', 'Lanches', 'Congelados', 'Bebidas', 'Sobremesas', 'Sem categoria'],
          maxSelect: 1,
        },
        {
          name: 'channel',
          type: 'select',
          required: true,
          values: [
            'Loja / Restaurante',
            'Central de Pedidos',
            'iFood',
            'Cardápio Web',
            '99Food',
            'WhatsApp',
            'Telefone',
            'Desconhecido',
          ],
          maxSelect: 1,
        },
        { name: 'quantity', type: 'number', required: false, min: 0 },
        { name: 'value', type: 'number', required: false, min: 0 },
        { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
        { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
      ],
      indexes: [
        'CREATE UNIQUE INDEX idx_product_sales_date_product_channel ON product_sales (date, product, channel)',
        'CREATE INDEX idx_product_sales_date ON product_sales (date)',
      ],
    })
    app.save(productSales)
  },
  (app) => {
    app.delete(app.findCollectionByNameOrId('product_sales'))
  },
)
