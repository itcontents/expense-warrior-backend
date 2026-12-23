async function listActiveCategories(pool) {
  const result = await pool.query(`
    SELECT category_id,
           parent_category_id,
           code,
           name,
           reason_required,
           attachment_required
      FROM expense_categories
     WHERE is_active = true
     ORDER BY COALESCE(parent_category_id, category_id),
              (parent_category_id IS NOT NULL),
              code,
              category_id
  `)
  return result.rows
}

async function listCategoriesWithAccountingMap(pool) {
  const result = await pool.query(`
    SELECT category_id,
           parent_category_id,
           code,
           name,
           is_active,
           itc_expense_category_code,
           updated_at
      FROM expense_categories
     ORDER BY COALESCE(parent_category_id, category_id),
              (parent_category_id IS NOT NULL),
              code,
              category_id
  `)
  return result.rows
}

const AUTO_ACCOUNTING_MAPS = Object.freeze({
  PHONE_INTERNET: 'utilities',
  OFFICE_SUPPLIES: 'consumables',
  MEALS_MEETINGS: 'meals_meetings',
  BANK_SERVICE_CHARGES: 'bank_service_charges',
})

function autoMapCodeForCategory({ code, parent_code }) {
  if (code === 'STOCK_PURCHASING' || parent_code === 'STOCK_PURCHASING') return null
  return AUTO_ACCOUNTING_MAPS[parent_code] || AUTO_ACCOUNTING_MAPS[code] || null
}

async function autoMapItcAccountingCategories(pool, { actorId, itcCategories }) {
  const availableCodes = new Set(itcCategories.map((category) => category.category_code))
  const requiredCodes = Object.values(AUTO_ACCOUNTING_MAPS)
  const missingCode = requiredCodes.find((code) => !availableCodes.has(code))
  if (missingCode) {
    const error = new Error('ITC_EXPENSE_CATEGORY_NOT_POSTABLE')
    error.code = 'ITC_EXPENSE_CATEGORY_NOT_POSTABLE'
    throw error
  }

  const client = await pool.connect()
  const mapped = []
  const skipped = []
  try {
    await client.query('BEGIN')
    const categories = await client.query(`
      SELECT category.category_id, category.code, category.parent_category_id,
             category.itc_expense_category_code, parent.code AS parent_code
        FROM expense_categories category
        LEFT JOIN expense_categories parent ON parent.category_id = category.parent_category_id
       WHERE category.is_active = true
       ORDER BY category.code, category.category_id
       FOR UPDATE OF category
    `)

    for (const category of categories.rows) {
      const targetCode = autoMapCodeForCategory(category)
      if (!targetCode) {
        skipped.push({ category_id: category.category_id, code: category.code, reason: 'NO_APPROVED_AUTO_MAP' })
        continue
      }
      if (category.itc_expense_category_code) {
        skipped.push({ category_id: category.category_id, code: category.code, reason: 'ALREADY_MAPPED' })
        continue
      }

      const updated = await client.query(`
        UPDATE expense_categories
           SET itc_expense_category_code = $2,
               updated_at = transaction_timestamp()
         WHERE category_id = $1
         RETURNING category_id, code, parent_category_id, itc_expense_category_code, updated_at
      `, [category.category_id, targetCode])
      const row = updated.rows[0]
      await client.query(`
        INSERT INTO audit_events (actor_customer_id, action, target_type, target_id, metadata)
        VALUES ($1, 'expense_category.accounting_map_changed', 'expense_category', $2, $3::jsonb)
      `, [actorId, category.category_id, JSON.stringify({
        category_code: category.code,
        previous_itc_expense_category_code: null,
        itc_expense_category_code: targetCode,
        source: 'approved_auto_map_v1',
      })])
      mapped.push(row)
    }
    await client.query('COMMIT')
    return { mapped, skipped }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function setItcAccountingMap(pool, { actorId, categoryId, itcExpenseCategoryCode }) {
  let client
  let stage = 'category_db_connect'
  try {
    client = await pool.connect()
    stage = 'transaction_begin'
    await client.query('BEGIN')
    stage = 'category_lock'
    const currentResult = await client.query(`
      SELECT category.category_id, category.code, category.parent_category_id,
             category.itc_expense_category_code, parent.code AS parent_code
        FROM expense_categories category
        LEFT JOIN expense_categories parent ON parent.category_id = category.parent_category_id
       WHERE category.category_id = $1
       FOR UPDATE OF category
    `, [categoryId])
    const current = currentResult.rows[0]
    if (!current) {
      await client.query('COMMIT')
      return null
    }
    if (current.code === 'STOCK_PURCHASING' || current.parent_code === 'STOCK_PURCHASING') {
      const error = new Error('INVENTORY_CATEGORY_REQUIRES_GRV')
      error.code = 'INVENTORY_CATEGORY_REQUIRES_GRV'
      error.statusCode = 422
      throw error
    }
    if (current.itc_expense_category_code === itcExpenseCategoryCode) {
      stage = 'transaction_commit'
      await client.query('COMMIT')
      return current
    }
    stage = 'category_update'
    const updatedResult = await client.query(`
      UPDATE expense_categories
         SET itc_expense_category_code = $2,
             updated_at = transaction_timestamp()
       WHERE category_id = $1
       RETURNING category_id, code, parent_category_id, itc_expense_category_code, updated_at
    `, [categoryId, itcExpenseCategoryCode])
    const updated = updatedResult.rows[0]
    stage = 'audit_insert'
    await client.query(`
      INSERT INTO audit_events (actor_customer_id, action, target_type, target_id, metadata)
      VALUES ($1, 'expense_category.accounting_map_changed', 'expense_category', $2, $3::jsonb)
    `, [actorId, categoryId, JSON.stringify({
      category_code: current.code,
      previous_itc_expense_category_code: current.itc_expense_category_code || null,
      itc_expense_category_code: itcExpenseCategoryCode,
    })])
    stage = 'transaction_commit'
    await client.query('COMMIT')
    return updated
  } catch (error) {
    if (error && typeof error === 'object') error.accountingMapStage = stage
    if (client) await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client?.release()
  }
}

module.exports = {
  listActiveCategories,
  listCategoriesWithAccountingMap,
  setItcAccountingMap,
  autoMapCodeForCategory,
  autoMapItcAccountingCategories,
}
