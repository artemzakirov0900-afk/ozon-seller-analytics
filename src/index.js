
export default {
  async fetch(request, env) {
    const allowedOrigin = "https://artemzakirov0900-afk.github.io";
    const origin = request.headers.get("Origin");

    const corsHeaders = new Headers({
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Vary": "Origin"
    });

    if (origin === allowedOrigin) {
      corsHeaders.set("Access-Control-Allow-Origin", allowedOrigin);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    const response = await (async () => {
      const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        service: "ozon-seller-analytics",
        database: Boolean(env.DB)
      });
    }

if (url.pathname === "/api/profit/products") {
  try {
    const shopKey = env.OZON_CLIENT_ID;
    const period = url.searchParams.get("period") || "30";

    const today = new Date();
    const dateTo = today.toISOString().slice(0, 10);
    let dateFrom;

    if (period === "month") {
      dateFrom = dateTo.slice(0, 7) + "-01";
    } else {
      const days = Number(period);

      if (![7, 14, 30].includes(days)) {
        return Response.json({
          ok: false,
          error: "Invalid period"
        }, { status: 400 });
      }

      const start = new Date(today);
      start.setUTCDate(start.getUTCDate() - days + 1);
      dateFrom = start.toISOString().slice(0, 10);
    }

    // 1. Расходы ITEM и подтверждённые NON_ITEM по SKU
    const result = await env.DB.prepare(`
      WITH filtered_accruals AS MATERIALIZED (
  SELECT *
  FROM ozon_finance_accruals
  WHERE shop_key = ?
    AND report_date >= ?
    AND report_date <= ?
),

item_expenses AS (
          
        SELECT
          CAST(json_extract(i.value, '$.sku') AS TEXT) AS sku,
          ROUND(SUM(
            CAST(json_extract(fee.value, '$.accrued.amount') AS REAL)
          ), 2) AS item_expenses
        FROM filtered_accruals a,
             json_each(
               CASE
                 WHEN json_valid(a.item_fees_json)
                 THEN a.item_fees_json
                 ELSE '{"fees":[]}'
               END,
               '$.fees'
             ) i,
             json_each(i.value, '$.fees') fee
        WHERE a.shop_key = ?
          AND a.accrued_category = 'ITEM'
          AND a.report_date >= ?
          AND a.report_date <= ?
        GROUP BY sku
      ),

      posting_map AS (
        SELECT
          a.unit_number,
          COUNT(DISTINCT
            CAST(json_extract(p.value, '$.sku') AS TEXT)
          ) AS sku_count,
          MIN(
            CAST(json_extract(p.value, '$.sku') AS TEXT)
          ) AS sku
        FROM filtered_accruals a,
             json_each(
               CASE
                 WHEN json_valid(a.posting_json)
                 THEN a.posting_json
                 ELSE '{"products":[]}'
               END,
               '$.products'
             ) p
        WHERE a.shop_key = ?
          AND a.accrued_category = 'POSTING'
          AND a.report_date >= ?
          AND a.report_date <= ?
        GROUP BY a.unit_number
      ),

      linked_non_item AS (
        SELECT
          pm.sku,
          ROUND(SUM(n.total_amount), 2) AS linked_expenses
        FROM filtered_accruals n
        JOIN posting_map pm
          ON pm.unit_number = n.unit_number
         AND pm.sku_count = 1
        WHERE n.shop_key = ?
          AND n.accrued_category = 'NON_ITEM'
          AND n.report_date >= ?
          AND n.report_date <= ?
          AND CAST(
            json_extract(n.non_item_fee_json, '$.type_id')
            AS INTEGER
          ) IN (84, 93, 94)
                GROUP BY pm.sku
      ),

      missing_posting AS (
        SELECT
          CAST(json_extract(p.value, '$.sku') AS TEXT) AS sku,

          SUM(
  CASE
    WHEN COALESCE(
      CAST(json_extract(
        p.value, '$.commission.sale_price.amount'
      ) AS REAL), 0
    ) > 0
    THEN COALESCE(
      CAST(json_extract(p.value, '$.quantity') AS REAL), 1
    )

    WHEN COALESCE(
      CAST(json_extract(
        p.value, '$.commission.sale_price.amount'
      ) AS REAL), 0
    ) < 0
    THEN -COALESCE(
      CAST(json_extract(p.value, '$.quantity') AS REAL), 1
    )

    ELSE 0
  END
) AS units,

          SUM(COALESCE(
            CAST(json_extract(
              p.value, '$.commission.sale_price.amount'
            ) AS REAL), 0
          )) AS sale_price,

          SUM(COALESCE(
            CAST(json_extract(
              p.value, '$.commission.sale_commission.amount'
            ) AS REAL),
            CAST(json_extract(
              p.value, '$.commission.commission.amount'
            ) AS REAL),
            0
          )) AS commission,

          SUM(COALESCE(
            CAST(json_extract(
              p.value, '$.commission.bonus.amount'
            ) AS REAL), 0
          )) AS bonus,

          SUM(COALESCE(
            CAST(json_extract(
              p.value, '$.commission.coinvestment.amount'
            ) AS REAL), 0
          )) AS coinvestment,

          SUM(COALESCE(
            CAST(json_extract(
              p.value, '$.delivery.total_accrued.amount'
            ) AS REAL), 0
          )) AS delivery

        FROM filtered_accruals a,
             json_each(
               CASE
                 WHEN json_valid(a.posting_json)
                 THEN a.posting_json
                 ELSE '{"products":[]}'
               END,
               '$.products'
             ) p

        WHERE a.shop_key = ?
          AND a.accrued_category = 'POSTING'
          AND a.report_date >= ?
          AND a.report_date <= ?
          AND NOT EXISTS (
            SELECT 1
            FROM ozon_finance_details d
            WHERE d.shop_key = a.shop_key
              AND d.accrual_id = a.accrual_id
          )

        GROUP BY sku
      )

      SELECT
        f.sku,

        COALESCE(
          (
            SELECT MAX(p.name)
            FROM ozon_product_details p
            WHERE p.shop_key = f.shop_key
              AND p.sku = f.sku
          ),
          'Название не найдено'
        ) AS product_name,

        (
  SUM(
    CASE
      WHEN f.sale_price > 0 THEN f.quantity
      WHEN f.sale_price < 0 THEN -f.quantity
      ELSE 0
    END
  ) + COALESCE(mp.units, 0)
) AS units,

        ROUND(
  SUM(COALESCE(f.sale_price, 0)) +
  COALESCE(mp.sale_price, 0), 2
) AS sale_price,

        ROUND(
  SUM(COALESCE(f.sale_commission, 0)) +
  COALESCE(mp.commission, 0), 2
) AS commission,

        ROUND(
  SUM(COALESCE(f.bonus, 0)) +
  COALESCE(mp.bonus, 0), 2
) AS bonus,

        ROUND(
  SUM(COALESCE(f.coinvestment, 0)) +
  COALESCE(mp.coinvestment, 0), 2
) AS coinvestment,

        ROUND(
  SUM(COALESCE(f.delivery_total, 0)) +
  COALESCE(mp.delivery, 0), 2
) AS delivery,

                c.cost_price AS unit_cost,

        ROUND(
          SUM(
  CASE
    WHEN f.sale_price > 0 THEN f.quantity
    WHEN f.sale_price < 0 THEN -f.quantity
    ELSE 0
  END
)
        ) AS total_cost,

        ROUND(
          SUM(
            COALESCE(f.sale_price, 0) +
            COALESCE(f.sale_commission, 0) +
            COALESCE(f.bonus, 0) +
            COALESCE(f.coinvestment, 0) +
            COALESCE(f.delivery_total, 0)
          ) +
          COALESCE(mp.sale_price, 0) +
          COALESCE(mp.commission, 0) +
          COALESCE(mp.bonus, 0) +
          COALESCE(mp.coinvestment, 0) +
          COALESCE(mp.delivery, 0) -
          SUM(
  CASE
    WHEN f.sale_price > 0 THEN f.quantity
    WHEN f.sale_price < 0 THEN -f.quantity
    ELSE 0
  END
)
        ) AS result_after_cost,

        ROUND(COALESCE(ni.linked_expenses, 0), 2)
          AS linked_non_item_expenses,
ROUND(COALESCE(ie.item_expenses, 0), 2)
  AS item_expenses,
                ROUND(
          SUM(
            COALESCE(f.sale_price, 0) +
            COALESCE(f.sale_commission, 0) +
            COALESCE(f.bonus, 0) +
            COALESCE(f.coinvestment, 0) +
            COALESCE(f.delivery_total, 0)
          ) +
          COALESCE(mp.sale_price, 0) +
          COALESCE(mp.commission, 0) +
          COALESCE(mp.bonus, 0) +
          COALESCE(mp.coinvestment, 0) +
          COALESCE(mp.delivery, 0) -
                  SUM(
          CASE
            WHEN f.sale_price > 0 THEN f.quantity
            WHEN f.sale_price < 0 THEN -f.quantity
            ELSE 0
          END
        ) AS units,

        ROUND(
          SUM(COALESCE(f.sale_price, 0)) +
          COALESCE(mp.sale_price, 0), 2
        ) AS sale_price,

        ROUND(
          SUM(COALESCE(f.sale_commission, 0)) +
          COALESCE(mp.commission, 0), 2
        ) AS commission,

        ROUND(
          SUM(COALESCE(f.bonus, 0)) +
          COALESCE(mp.bonus, 0), 2
        ) AS bonus,

        ROUND(
          SUM(COALESCE(f.coinvestment, 0)) +
          COALESCE(mp.coinvestment, 0), 2
        ) AS coinvestment,

        ROUND(
          SUM(COALESCE(f.delivery_total, 0)) +
          COALESCE(mp.delivery, 0), 2
        ) AS delivery,

        c.cost_price AS unit_cost,

        ROUND(
          (
            SUM(
              CASE
                WHEN f.sale_price > 0 THEN f.quantity
                WHEN f.sale_price < 0 THEN -f.quantity
                ELSE 0
              END
            ) + COALESCE(mp.units, 0)
          ) * c.cost_price, 2
        ) AS total_cost,

        ROUND(
          SUM(
            COALESCE(f.sale_price, 0) +
            COALESCE(f.sale_commission, 0) +
            COALESCE(f.bonus, 0) +
            COALESCE(f.coinvestment, 0) +
            COALESCE(f.delivery_total, 0)
          ) +
          COALESCE(mp.sale_price, 0) +
          COALESCE(mp.commission, 0) +
          COALESCE(mp.bonus, 0) +
          COALESCE(mp.coinvestment, 0) +
          COALESCE(mp.delivery, 0) -
          (
            SUM(
              CASE
                WHEN f.sale_price > 0 THEN f.quantity
                WHEN f.sale_price < 0 THEN -f.quantity
                ELSE 0
              END
            ) + COALESCE(mp.units, 0)
          ) * c.cost_price,
          2
        ) AS result_after_cost,

        ROUND(COALESCE(ni.linked_expenses, 0), 2)
          AS linked_non_item_expenses,

        ROUND(COALESCE(ie.item_expenses, 0), 2)
          AS item_expenses,

        ROUND(
          SUM(
            COALESCE(f.sale_price, 0) +
            COALESCE(f.sale_commission, 0) +
            COALESCE(f.bonus, 0) +
            COALESCE(f.coinvestment, 0) +
            COALESCE(f.delivery_total, 0)
          ) +
          COALESCE(mp.sale_price, 0) +
          COALESCE(mp.commission, 0) +
          COALESCE(mp.bonus, 0) +
          COALESCE(mp.coinvestment, 0) +
          COALESCE(mp.delivery, 0) -
          (
            SUM(
              CASE
                WHEN f.sale_price > 0 THEN f.quantity
                WHEN f.sale_price < 0 THEN -f.quantity
                ELSE 0
              END
            ) + COALESCE(mp.units, 0)
          ) * c.cost_price +
          COALESCE(ie.item_expenses, 0) +
          COALESCE(ni.linked_expenses, 0),
          2
        ) AS result_after_allocated_expenses

      FROM ozon_finance_details f

      JOIN product_costs c
        ON c.shop_key = f.shop_key
       AND c.sku = f.sku

      LEFT JOIN item_expenses ie
        ON ie.sku = f.sku
      LEFT JOIN linked_non_item ni
        ON ni.sku = f.sku
            LEFT JOIN missing_posting mp
        ON mp.sku = f.sku

      WHERE f.shop_key = ?
        AND f.report_date >= ?
        AND f.report_date <= ?

            GROUP BY
        f.shop_key,
        f.sku,
        c.cost_price,
        ie.item_expenses,
        ni.linked_expenses,
        mp.units,
        mp.sale_price,
        mp.commission,
        mp.bonus,
        mp.coinvestment,
        mp.delivery

      ORDER BY f.sku
        `).bind(
  shopKey, dateFrom, dateTo,
  shopKey, dateFrom, dateTo,
  shopKey, dateFrom, dateTo,
  shopKey, dateFrom, dateTo,
  shopKey, dateFrom, dateTo,
  shopKey, dateFrom, dateTo
).all();    

    // 2. Общие расходы магазина по типам NON_ITEM
    const expenses = await env.DB.prepare(`
      WITH posting_map AS (
        SELECT
          a.unit_number,
          COUNT(DISTINCT
            CAST(json_extract(p.value, '$.sku') AS TEXT)
          ) AS sku_count,
          MIN(
            CAST(json_extract(p.value, '$.sku') AS TEXT)
          ) AS sku
        FROM ozon_finance_accruals a,
             json_each(
               CASE
                 WHEN json_valid(a.posting_json)
                 THEN a.posting_json
                 ELSE '{"products":[]}'
               END,
               '$.products'
             ) p
        WHERE a.shop_key = ?
          AND a.accrued_category = 'POSTING'
          AND a.report_date >= ?
          AND a.report_date <= ?
        GROUP BY a.unit_number
      ),

      linked_by_type AS (
        SELECT
          CAST(
            json_extract(n.non_item_fee_json, '$.type_id')
            AS INTEGER
          ) AS type_id,
          ROUND(SUM(n.total_amount), 2) AS allocated_amount
        FROM ozon_finance_accruals n
        JOIN posting_map pm
          ON pm.unit_number = n.unit_number
         AND pm.sku_count = 1
        WHERE n.shop_key = ?
          AND n.accrued_category = 'NON_ITEM'
          AND n.report_date >= ?
          AND n.report_date <= ?
          AND CAST(
            json_extract(n.non_item_fee_json, '$.type_id')
            AS INTEGER
          ) IN (84, 93, 94)
        GROUP BY type_id
      ),

      totals_by_type AS (
        SELECT
          CAST(
            json_extract(non_item_fee_json, '$.type_id')
            AS INTEGER
          ) AS type_id,
          COUNT(*) AS operations,
          ROUND(SUM(total_amount), 2) AS total_amount
        FROM ozon_finance_accruals
        WHERE shop_key = ?
          AND accrued_category = 'NON_ITEM'
          AND report_date >= ?
          AND report_date <= ?
        GROUP BY type_id
      )

      SELECT
        t.type_id,
        t.operations,
        t.total_amount,
        ROUND(COALESCE(l.allocated_amount, 0), 2)
          AS allocated_to_products,
        ROUND(
          t.total_amount - COALESCE(l.allocated_amount, 0),
          2
        ) AS store_overhead

      FROM totals_by_type t
      LEFT JOIN linked_by_type l
        ON l.type_id = t.type_id

      ORDER BY t.type_id
    `).bind(
  shopKey, dateFrom, dateTo,
  shopKey, dateFrom, dateTo,
  shopKey, dateFrom, dateTo
).all();

    // 3. Итоговые суммы
    const products = result.results || [];
    const storeExpenses = expenses.results || [];

    const productsResult = products.reduce(
      (sum, p) =>
        sum + Number(p.result_after_allocated_expenses || 0),
      0
    );

    const storeOverhead = storeExpenses.reduce(
      (sum, e) => sum + Number(e.store_overhead || 0),
      0
    );

    const overallResult = Math.round(
      (productsResult + storeOverhead) * 100
    ) / 100;

    return Response.json({
      ok: true,
      period: period,
      date_from: dateFrom,
      date_to: dateTo,

      count: products.length,
      products: products,

      products_result: Math.round(productsResult * 100) / 100,

      store_expenses: storeExpenses,

      store_overhead: Math.round(storeOverhead * 100) / 100,

      overall_result: overallResult
    });

  } catch (error) {
    return Response.json({
      ok: false,
      error: error.message
    }, { status: 500 });
  }
}


    if (url.pathname === "/api/db-check") {
      try {
        const result = await env.DB
          .prepare("SELECT 1 AS ok")
          .first();

        return Response.json({
          ok: result?.ok === 1,
          database: "connected"
        });
      } catch {
        return Response.json({
          ok: false,
          error: "Database connection failed"
        }, { status: 500 });
      }
    }

    if (url.pathname === "/api/ozon/check") {
      try {
        const response = await fetch(
          "https://api-seller.ozon.ru/v2/warehouse/list",
          {
            method: "POST",
            headers: {
              "Client-Id": env.OZON_CLIENT_ID,
              "Api-Key": env.OZON_API_KEY,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              limit: 100,
              cursor: ""
            })
          }
        );

        const data = await response.json();

        if (!response.ok) {
          return Response.json({
            ok: false,
            status: response.status
          }, { status: 502 });
        }

        return Response.json({
          ok: true,
          connected: true,
          warehouse_count: data.warehouses?.length || 0
        });
      } catch {
        return Response.json({
          ok: false,
          error: "Ozon connection failed"
        }, { status: 502 });
      }
    }

    if (url.pathname === "/api/ozon/products-sync") {
      if (!env.OZON_API_KEY || !env.OZON_CLIENT_ID || !env.DB) {
        return Response.json({
          ok: false,
          error: "Missing configuration"
        }, { status: 500 });
      }

      try {
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS ozon_products (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            shop_key TEXT NOT NULL,
            product_id TEXT NOT NULL,
            offer_id TEXT,
            archived INTEGER DEFAULT 0,
            has_fbo_stocks INTEGER DEFAULT 0,
            has_fbs_stocks INTEGER DEFAULT 0,
            synced_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(shop_key, product_id)
          )
        `).run();

        let lastId = "";
        let fetched = 0;
        let saved = 0;
        let pages = 0;

        for (let page = 0; page < 10; page++) {
          const response = await fetch(
            "https://api-seller.ozon.ru/v3/product/list",
            {
              method: "POST",
              headers: {
                "Client-Id": env.OZON_CLIENT_ID,
                "Api-Key": env.OZON_API_KEY,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                filter: { visibility: "ALL" },
                last_id: lastId,
                limit: 1000
              })
            }
          );

          const data = await response.json();

          if (!response.ok) {
            return Response.json({
              ok: false,
              error: "Ozon product request failed",
              status: response.status
            }, { status: 502 });
          }

          const result = data.result || {};
          const items = result.items || [];

          pages++;
          fetched += items.length;

          const statements = items.map(item =>
            env.DB.prepare(`
              INSERT INTO ozon_products
              (shop_key, product_id, offer_id, archived,
               has_fbo_stocks, has_fbs_stocks, synced_at)
              VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(shop_key, product_id)
              DO UPDATE SET
                offer_id = excluded.offer_id,
                archived = excluded.archived,
                has_fbo_stocks = excluded.has_fbo_stocks,
                has_fbs_stocks = excluded.has_fbs_stocks,
                synced_at = CURRENT_TIMESTAMP
            `).bind(
              env.OZON_CLIENT_ID,
              String(item.product_id),
              item.offer_id || "",
              Number(Boolean(item.archived)),
              Number(Boolean(item.has_fbo_stocks)),
              Number(Boolean(item.has_fbs_stocks))
            )
          );

          for (let i = 0; i < statements.length; i += 50) {
            const batch = statements.slice(i, i + 50);
            await env.DB.batch(batch);
            saved += batch.length;
          }

          const nextId = result.last_id || "";

          if (!items.length || !nextId || nextId === lastId) {
            break;
          }

          lastId = nextId;
        }

        return Response.json({
          ok: true,
          message: "Products synchronized",
          fetched_count: fetched,
          saved_count: saved,
          pages: pages
        });

      } catch {
        return Response.json({
          ok: false,
          error: "Product synchronization failed"
        }, { status: 500 });
      }
    }
    if (url.pathname === "/api/ozon/product-details-sync") {
      try {
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS ozon_product_details (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            shop_key TEXT NOT NULL,
            product_id TEXT NOT NULL,
            offer_id TEXT,
            name TEXT,
            price TEXT,
            old_price TEXT,
            currency_code TEXT,
            sku TEXT,
            synced_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(shop_key, product_id)
          )
        `).run();

        const products = await env.DB.prepare(`
          SELECT product_id
          FROM ozon_products
          WHERE shop_key = ?
        `).bind(env.OZON_CLIENT_ID).all();

        const productIds = (products.results || [])
          .map(p => Number(p.product_id))
          .filter(id => Number.isSafeInteger(id) && id > 0);

        if (!productIds.length) {
          return Response.json({
            ok: false,
            error: "No products found"
          });
        }

        const response = await fetch(
          "https://api-seller.ozon.ru/v3/product/info/list",
          {
            method: "POST",
            headers: {
              "Client-Id": env.OZON_CLIENT_ID,
              "Api-Key": env.OZON_API_KEY,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              product_id: productIds
            })
          }
        );

        const data = await response.json();

        if (!response.ok) {
          return Response.json({
            ok: false,
            error: "Ozon product details request failed",
            status: response.status
          }, { status: 502 });
        }

        const items = data.items || [];
        const statements = items.map(item =>
          env.DB.prepare(`
            INSERT INTO ozon_product_details
            (shop_key, product_id, offer_id, name, price,
             old_price, currency_code, sku, synced_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(shop_key, product_id)
            DO UPDATE SET
              offer_id = excluded.offer_id,
              name = excluded.name,
              price = excluded.price,
              old_price = excluded.old_price,
              currency_code = excluded.currency_code,
              sku = excluded.sku,
              synced_at = CURRENT_TIMESTAMP
          `).bind(
            env.OZON_CLIENT_ID,
            String(item.id),
            item.offer_id || "",
            item.name || "",
            item.price || "",
            item.old_price || "",
            item.currency_code || "RUB",
            String(item.sku || "")
          )
        );

        for (let i = 0; i < statements.length; i += 50) {
          await env.DB.batch(statements.slice(i, i + 50));
        }

        return Response.json({
          ok: true,
          fetched_count: items.length,
          saved_count: items.length
        });

      } catch {
        return Response.json({
          ok: false,
          error: "Product details synchronization failed"
        }, { status: 500 });
      }
    }
       if (url.pathname === "/api/ozon/stocks-sync") {
      try {
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS ozon_product_stocks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            shop_key TEXT NOT NULL,
            product_id TEXT NOT NULL,
            offer_id TEXT,
            warehouse_name TEXT,
            warehouse_type TEXT,
            present INTEGER DEFAULT 0,
            reserved INTEGER DEFAULT 0,
            synced_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(shop_key, product_id, warehouse_name, warehouse_type)
          )
        `).run();

        const products = await env.DB.prepare(`
          SELECT product_id, offer_id
          FROM ozon_products
          WHERE shop_key = ?
        `).bind(env.OZON_CLIENT_ID).all();

        const productIds = (products.results || [])
          .map(p => Number(p.product_id))
          .filter(id => Number.isSafeInteger(id) && id > 0);

        if (!productIds.length) {
          return Response.json({
            ok: false,
            error: "No products found"
          });
        }

        
const statements = [];
const items = [];
let cursor = "";

do {
  const response = await fetch(
    "https://api-seller.ozon.ru/v4/product/info/stocks",
    {
      method: "POST",
      headers: {
        "Client-Id": env.OZON_CLIENT_ID,
        "Api-Key": env.OZON_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        cursor,
        filter: {
          product_id: productIds,
          visibility: "ALL"
        },
        limit: 1000
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    return Response.json({
      ok: false,
      error: "Ozon stocks request failed",
      status: response.status
    }, { status: 502 });
  }

  items.push(...(data.items || []));
  cursor = data.cursor || "";

} while (cursor);


        

        for (const item of items) {
  const stocks = item.stocks || [];

  const totals = {
    FBO: { present: 0, reserved: 0 },
    FBS: { present: 0, reserved: 0 }
  };

  for (const stock of stocks) {
    const type = String(stock.type || "").toUpperCase();

if (!["FBO", "FBS"].includes(type)) continue;

    totals[type].present += Number(stock.present || 0);
    totals[type].reserved += Number(stock.reserved || 0);
  }

  for (const type of ["FBO", "FBS"]) {
    statements.push(
      env.DB.prepare(`
        INSERT INTO ozon_product_stocks
        (shop_key, product_id, offer_id, warehouse_name,
         warehouse_type, present, reserved, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(shop_key, product_id, warehouse_name, warehouse_type)
        DO UPDATE SET
          offer_id = excluded.offer_id,
          present = excluded.present,
          reserved = excluded.reserved,
          synced_at = CURRENT_TIMESTAMP
      `).bind(
        env.OZON_CLIENT_ID,
        String(item.product_id || item.id || ""),
        item.offer_id || "",
        type,
        type,
        totals[type].present,
        totals[type].reserved
      )
    );
  }
}
        if (!items.length || !statements.length) {
          return Response.json({
            ok: false,
            error: "Ozon returned no stock items. Existing stocks preserved."
          }, { status: 502 });
        }
        for (let i = 0; i < statements.length; i += 50) {
          await env.DB.batch(statements.slice(i, i + 50));
        }
        await env.DB.prepare(`
          DELETE FROM ozon_product_stocks
          WHERE shop_key = ?
            AND (
              COALESCE(warehouse_name, '') NOT IN ('FBO', 'FBS')
              OR COALESCE(warehouse_type, '') NOT IN ('FBO', 'FBS')
            )
        `).bind(env.OZON_CLIENT_ID).run();
        return Response.json({
          ok: true,
          products_received: items.length,
          stock_rows_saved: statements.length
        });

      } catch (error) {
  console.error("Stocks synchronization failed:", error);

  return Response.json({
    ok: false,
    error: "Stocks synchronization failed",
    details: String(error?.message || error)
  }, { status: 500 });
}
    }
      
    if (url.pathname === "/api/ozon/stocks") {
      try {
        const result = await env.DB.prepare(`
  SELECT
    s.product_id,
    MAX(s.offer_id) AS offer_id,
    MAX(d.name) AS name,

    SUM(CASE WHEN s.warehouse_type = 'FBO'
      THEN s.present ELSE 0 END) AS fbo_present,

    SUM(CASE WHEN s.warehouse_type = 'FBO'
      THEN s.reserved ELSE 0 END) AS fbo_reserved,

    SUM(CASE WHEN s.warehouse_type = 'FBS'
      THEN s.present ELSE 0 END) AS fbs_present,

    SUM(CASE WHEN s.warehouse_type = 'FBS'
      THEN s.reserved ELSE 0 END) AS fbs_reserved,

    MAX(s.synced_at) AS synced_at

  FROM ozon_product_stocks s

  LEFT JOIN ozon_product_details d
    ON d.shop_key = s.shop_key
    AND d.product_id = s.product_id

  WHERE s.shop_key = ?
  GROUP BY s.product_id
  ORDER BY s.product_id
`).bind(env.OZON_CLIENT_ID).all();

        const products = (result.results || []).map(item => {
          const fboPresent = Number(item.fbo_present || 0);
          const fboReserved = Number(item.fbo_reserved || 0);
          const fbsPresent = Number(item.fbs_present || 0);
          const fbsReserved = Number(item.fbs_reserved || 0);

          return {
            product_id: item.product_id,
            offer_id: item.offer_id,
name: item.name || "Название не указано",
           
            fbo: {
              present: fboPresent,
              reserved: fboReserved,
              free: fboPresent - fboReserved
            },

            fbs: {
              present: fbsPresent,
              reserved: fbsReserved,
              free: fbsPresent - fbsReserved
            },

            synced_at: item.synced_at
          };
        });

        const totals = products.reduce((sum, item) => {
          sum.fbo.present += item.fbo.present;
          sum.fbo.reserved += item.fbo.reserved;
          sum.fbo.free += item.fbo.free;

          sum.fbs.present += item.fbs.present;
          sum.fbs.reserved += item.fbs.reserved;
          sum.fbs.free += item.fbs.free;

          return sum;
        }, {
          fbo: { present: 0, reserved: 0, free: 0 },
          fbs: { present: 0, reserved: 0, free: 0 }
        });

        return Response.json({
          ok: true,
          products_count: products.length,
          totals,
          products
        });

      } catch (error) {
        console.error("Stocks loading failed:", error);

        return Response.json({
          ok: false,
          error: "Stocks loading failed",
          details: String(error?.message || error)
        }, { status: 500 });
      }
    }

        if (url.pathname === "/api/ozon/sales-sync") {
      try {
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS ozon_sales_analytics (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            shop_key TEXT NOT NULL,
            report_date TEXT NOT NULL,
            sku TEXT NOT NULL,
            sku_name TEXT,
            revenue REAL DEFAULT 0,
            ordered_units REAL DEFAULT 0,
            synced_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(shop_key, report_date, sku)
          )
        `).run();

        const today = new Date();
        const dateTo = today.toISOString().slice(0, 10);
        const start = new Date(today);
        start.setUTCDate(start.getUTCDate() - 14);
        const dateFrom = start.toISOString().slice(0, 10);

        const response = await fetch(
          "https://api-seller.ozon.ru/v1/analytics/data",
          {
            method: "POST",
            headers: {
              "Client-Id": env.OZON_CLIENT_ID,
              "Api-Key": env.OZON_API_KEY,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              date_from: dateFrom,
              date_to: dateTo,
              metrics: ["revenue", "ordered_units"],
              dimension: ["day", "sku"],
              filters: [],
              limit: 1000,
              offset: 0
            })
          }
        );

        const data = await response.json();

        if (!response.ok) {
          return Response.json({
            ok: false,
            error: "Ozon sales request failed",
            status: response.status
          }, { status: 502 });
        }

        const items = data.result?.data || [];
        const statements = [];

        for (const item of items) {
          const dimensions = item.dimensions || [];
          const metrics = item.metrics || [];
          const reportDate = dimensions[0]?.id || "";
          const sku = String(dimensions[1]?.id || "");
          const skuName = dimensions[1]?.name || "";

          if (!reportDate || !sku) continue;

          statements.push(
            env.DB.prepare(`
              INSERT INTO ozon_sales_analytics
              (shop_key, report_date, sku, sku_name,
               revenue, ordered_units, synced_at)
              VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(shop_key, report_date, sku)
              DO UPDATE SET
                sku_name = excluded.sku_name,
                revenue = excluded.revenue,
                ordered_units = excluded.ordered_units,
                synced_at = CURRENT_TIMESTAMP
            `).bind(
              env.OZON_CLIENT_ID,
              reportDate,
              sku,
              skuName,
              Number(metrics[0] || 0),
              Number(metrics[1] || 0)
            )
          );
        }

        for (let i = 0; i < statements.length; i += 50) {
          await env.DB.batch(statements.slice(i, i + 50));
        }

        return Response.json({
          ok: true,
          date_from: dateFrom,
          date_to: dateTo,
          rows_received: items.length,
          rows_saved: statements.length
        });

      } catch {
        return Response.json({
          ok: false,
          error: "Sales synchronization failed"
        }, { status: 500 });
      }
    }
      
if (url.pathname === "/api/traffic/report") {
  const period = url.searchParams.get("period") || "30";

  const reports = {
    "7": {
      dateFrom: "2026-12-04",
      dateTo: "2026-12-10",
      revenue: 96343,
      impressions: 65722,
      searchImpressions: 18917,
      cardViews: 1756,
      searchCart: 29,
      cardCart: 196,
      carts: 225,
      orders: 44,
      delivered: 31,
      purchased: 42
    },
    "30": {
      dateFrom: "2026-11-11",
      dateTo: "2026-12-10",
      revenue: 418442,
      impressions: 366288,
      searchImpressions: 81887,
      cardViews: 8842,
      searchCart: 160,
      cardCart: 1167,
      carts: 1327,
      orders: 204,
      delivered: 162,
      purchased: 172
    },
    "month": {
      dateFrom: "2026-12-01",
      dateTo: "2026-12-10",
      revenue: 123642,
      impressions: 100739,
      searchImpressions: 26435,
      cardViews: 2540,
      searchCart: 54,
      cardCart: 288,
      carts: 342,
      orders: 60,
      delivered: 45,
      purchased: 58
    }
  };

  const report = reports[period];

  if (!report) {
    return Response.json(
      { error: "Invalid period" },
      { status: 400 }
    );
  }

  return Response.json({
    success: true,
    period,
    products: [
      { sku: "2194220199", name: "Дарсонваль" },
      { sku: "2197321113", name: "Флоссеры" },
      { sku: "4416694043", name: "Насадка" }
    ],
    ...report,
    conversionViewOrder:
      report.impressions
        ? +(report.orders / report.impressions * 100).toFixed(2)
        : 0,
    conversionSearchCart:
      report.searchImpressions
        ? +(report.searchCart / report.searchImpressions * 100).toFixed(2)
        : 0,
    conversionCardCart:
      report.cardViews
        ? +(report.cardCart / report.cardViews * 100).toFixed(2)
        : 0,
    conversionCartOrder:
      report.carts
        ? +(report.orders / report.carts * 100).toFixed(2)
        : 0
  });
}

       if (url.pathname === "/api/ozon/finance-check") {
      try {
        const financeDate = "2026-11-30";

        const response = await fetch(
          "https://api-seller.ozon.ru/v1/finance/accrual/by-day",
          {
            method: "POST",
            headers: {
              "Client-Id": env.OZON_CLIENT_ID,
              "Api-Key": env.OZON_API_KEY,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              date: financeDate,
              last_id: ""
            })
          }
        );

        const data = await response.json();

        if (!response.ok) {
          return Response.json({
            ok: false,
            status: response.status,
            error: "Ozon finance request failed"
          }, { status: 502 });
        }

        const accruals = data.accruals || [];

        return Response.json({
          ok: true,
          date: financeDate,
          response_fields: Object.keys(data),
          accruals_count: accruals.length,
          first_accrual_fields: accruals.length
            ? Object.keys(accruals[0])
            : [],
          next_page_available: Boolean(data.last_id)
        });

      } catch {
        return Response.json({
          ok: false,
          error: "Finance check failed"
        }, { status: 500 });
      }
    }
       





if (url.pathname === "/api/ozon/finance-sync") {
  try {
    const requestedDate = url.searchParams.get("date");
    const requestedStart = url.searchParams.get("start_date");
    const lastId = url.searchParams.get("last_id") || "";

    const endDate = requestedDate
      ? new Date(requestedDate + "T00:00:00.000Z")
      : new Date();

    if (!requestedDate) {
      endDate.setUTCHours(0, 0, 0, 0);
      endDate.setUTCDate(endDate.getUTCDate() - 1);
    }

    if (Number.isNaN(endDate.getTime()) ||
        (requestedDate && endDate.toISOString().slice(0, 10) !== requestedDate)) {
      return Response.json({ ok: false, error: "Invalid date" }, { status: 400 });
    }

    const financeDate = endDate.toISOString().slice(0, 10);

    const startDate = requestedStart
      ? new Date(requestedStart + "T00:00:00.000Z")
      : new Date(endDate);

    if (!requestedStart) startDate.setUTCDate(startDate.getUTCDate() - 59);

    if (Number.isNaN(startDate.getTime()) ||
        (requestedStart && startDate.toISOString().slice(0, 10) !== requestedStart) ||
        startDate > endDate) {
      return Response.json({ ok: false, error: "Invalid start date" }, { status: 400 });
    }

    const startDateString = startDate.toISOString().slice(0, 10);

    const response = await fetch(
      "https://api-seller.ozon.ru/v1/finance/accrual/by-day",
      {
        method: "POST",
        headers: {
          "Client-Id": env.OZON_CLIENT_ID,
          "Api-Key": env.OZON_API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ date: financeDate, last_id: lastId })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return Response.json({
        ok: false,
        date: financeDate,
        status: response.status,
        error: data
      }, { status: 502 });
    }

    const accruals = data.accruals || [];

    const statements = accruals.map(item =>
      env.DB.prepare(`
        INSERT INTO ozon_finance_accruals
        (shop_key, accrual_id, report_date, total_amount,
         accrued_category, unit_number, posting_json,
         item_fees_json, non_item_fee_json,
         container_fees_json, raw_json, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(shop_key, accrual_id)
        DO UPDATE SET
          report_date = excluded.report_date,
          total_amount = excluded.total_amount,
          accrued_category = excluded.accrued_category,
          unit_number = excluded.unit_number,
          posting_json = excluded.posting_json,
          item_fees_json = excluded.item_fees_json,
          non_item_fee_json = excluded.non_item_fee_json,
          container_fees_json = excluded.container_fees_json,
          raw_json = excluded.raw_json,
          synced_at = CURRENT_TIMESTAMP
      `).bind(
        env.OZON_CLIENT_ID,
        String(item.accrual_id || ""),
        item.date || financeDate,
        Number(item.total_amount?.amount || 0),
        item.accrued_category || "",
        String(item.unit_number || ""),
        JSON.stringify(item.posting || null),
        JSON.stringify(item.item_fees || null),
        JSON.stringify(item.non_item_fee || null),
        JSON.stringify(item.container_fees || null),
        JSON.stringify(item)
      )
    );

    if (statements.length) await env.DB.batch(statements);

    const nextId = data.last_id || "";
    const nextUrl = new URL(request.url);
    nextUrl.searchParams.set("start_date", startDateString);

    if (nextId && nextId !== lastId && accruals.length) {
      nextUrl.searchParams.set("date", financeDate);
      nextUrl.searchParams.set("last_id", nextId);
    } else {
      const previousDate = new Date(endDate);
      previousDate.setUTCDate(previousDate.getUTCDate() - 1);

      if (previousDate >= startDate) {
        nextUrl.searchParams.set("date", previousDate.toISOString().slice(0, 10));
        nextUrl.searchParams.delete("last_id");
      } else {
        return Response.json({
          ok: true,
          date: financeDate,
          saved_count: statements.length,
          history_complete: true,
          next_url: null
        });
      }
    }

    return Response.json({
      ok: true,
      date: financeDate,
      saved_count: statements.length,
      next_url: nextUrl.toString()
    });
  } catch (error) {
    return Response.json({
      ok: false,
      error: error.message || "Finance synchronization failed"
    }, { status: 500 });
  }
}

if (url.pathname === "/api/ozon/finance-types-sync") {
  try {
    const response = await fetch(
      "https://api-seller.ozon.ru/v1/finance/accrual/types",
      {
        method: "POST",
        headers: {
          "Client-Id": env.OZON_CLIENT_ID,
          "Api-Key": env.OZON_API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({})
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return Response.json({
        ok: false,
        status: response.status,
        error: data
      }, { status: 502 });
    }

    const types = data.accrual_types || [];

    const statements = types.map(item =>
      env.DB.prepare(`
        INSERT INTO finance_accrual_types
        (type_id, name, description, updated_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(type_id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          updated_at = CURRENT_TIMESTAMP
      `).bind(item.id, item.name, item.description || null)
    );

    if (statements.length) await env.DB.batch(statements);

    return Response.json({
      ok: true,
      received: types.length,
      saved: statements.length
    });
  } catch (error) {
    return Response.json({
      ok: false,
      error: "Finance types sync failed"
    }, { status: 500 });
  }
}

        
if (url.pathname === "/api/ozon/finance-details-sync") {
  try {
    const shopKey = env.OZON_CLIENT_ID;

    const result = await env.DB.prepare(`
      SELECT accrual_id, report_date, posting_json
      FROM ozon_finance_accruals
      WHERE shop_key = ?
        AND accrued_category = 'POSTING'
        AND posting_json IS NOT NULL
    `).bind(shopKey).all();

    const statements = [];

    let saved = 0;
    let skippedNoSku = 0;
    let invalidPostings = 0;

    for (const row of result.results || []) {
      let posting;

      try {
        posting = JSON.parse(row.posting_json);
      } catch {
        invalidPostings++;
        continue;
      }

      const products = Array.isArray(posting.products)
        ? posting.products
        : [];

      for (const product of products) {
        const sku = String(product.sku || "").trim();

        if (!sku) {
          skippedNoSku++;
          continue;
        }

        const services = product.delivery?.services || [];

        let logistics = 0;
        let lastMile = 0;
        let otherDelivery = 0;

        for (const service of services) {
          const typeId = Number(service.type_id);
          const amount = Number(service.accrued?.amount || 0);

          if (typeId === 32) {
            logistics += amount;
          } else if (typeId === 29) {
            lastMile += amount;
          } else {
            otherDelivery += amount;
          }
        }

        const commission = product.commission || {};

        const deliveryTotal = Number(
          product.delivery?.total_accrued?.amount || 0
        );

        statements.push(
          env.DB.prepare(`
            INSERT INTO ozon_finance_details (
              shop_key,
              accrual_id,
              report_date,
              sku,
              quantity,
              delivery_schema,
              sale_price,
              sale_commission,
              coinvestment,
              bonus,
              delivery_total,
              logistics,
              last_mile,
              other_delivery,
              raw_product_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(shop_key, accrual_id, sku)
            DO UPDATE SET
              report_date = excluded.report_date,
              quantity = excluded.quantity,
              delivery_schema = excluded.delivery_schema,
              sale_price = excluded.sale_price,
              sale_commission = excluded.sale_commission,
              coinvestment = excluded.coinvestment,
              bonus = excluded.bonus,
              delivery_total = excluded.delivery_total,
              logistics = excluded.logistics,
              last_mile = excluded.last_mile,
              other_delivery = excluded.other_delivery,
              raw_product_json = excluded.raw_product_json,
              synced_at = CURRENT_TIMESTAMP
          `).bind(
            shopKey,
            String(row.accrual_id),
            row.report_date,
            sku,
            Number(product.quantity || 0),
            posting.delivery_schema || "",
            Number(commission.sale_price?.amount || 0),
            Number(
  commission.sale_commission?.amount ??
  commission.commission?.amount ??
  0
),
            Number(commission.coinvestment?.amount || 0),
            Number(commission.bonus?.amount || 0),
            deliveryTotal,
            logistics,
            lastMile,
            otherDelivery,
            JSON.stringify(product)
          )
        );
      }
    }

    for (let i = 0; i < statements.length; i += 50) {
      const batch = statements.slice(i, i + 50);
      await env.DB.batch(batch);
      saved += batch.length;
    }

    return Response.json({
      ok: true,
      records_found: (result.results || []).length,
      details_saved: saved,
      skipped_no_sku: skippedNoSku,
      invalid_postings: invalidPostings
    });

  } catch (error) {
    return Response.json({
      ok: false,
      error: error.message
    }, { status: 500 });
  }
}

    

if (url.pathname === "/api/ozon/profit-summary") {
  try {
    const { results } = await env.DB.prepare(`
      SELECT
        report_date,
        units,
        products_count,
        sale_revenue,
        direct_profit,
        expense_operations,
        common_expenses,
        net_profit
      FROM v_ozon_profit_summary_daily
      WHERE shop_key = ?
        AND report_date >= date('now', '-89 days')
        AND report_date <= date('now')
      ORDER BY report_date DESC
      LIMIT 90
    `).bind("2939702").all();

    return Response.json({
      success: true,
      data: results
    });
  } catch (error) {
    return Response.json({
      success: false,
      error: error.message,
      stack: error.stack
    }, { status: 500 });
  }
}

    
    if (url.pathname === "/api/ozon/performance-check") {
      try {
        const clientId = env.OZON_PERFORMANCE_CLIENT_ID;
const clientSecret = env.OZON_PERFORMANCE_CLIENT_SECRET;

        if (!clientId || !clientSecret) {
          return Response.json({
            ok: false,
            error: "Performance credentials are missing"
          }, { status: 500 });
        }

        const response = await fetch(
          "https://api-performance.ozon.ru/api/client/token",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Accept": "application/json"
            },
            body: JSON.stringify({
              client_id: clientId,
              client_secret: clientSecret,
              grant_type: "client_credentials"
            })
          }
        );

        const data = await response.json();

        if (!response.ok) {
          return Response.json({
            ok: false,
            status: response.status,
            error: data.error || data.message || "Authorization failed"
          }, { status: 502 });
        }

        return Response.json({
          ok: true,
          authenticated: Boolean(data.access_token),
          expires_in: data.expires_in,
          token_type: data.token_type
        });

      } catch (error) {
        return Response.json({
          ok: false,
          error: error.message
        }, { status: 500 });
      }
    }

    if (url.pathname === "/api/ozon/performance-campaigns") {
      try {
        const clientId = env.OZON_PERFORMANCE_CLIENT_ID;
        const clientSecret = env.OZON_PERFORMANCE_CLIENT_SECRET;

        if (!clientId || !clientSecret) {
          return Response.json({
            ok: false,
            error: "Performance credentials are missing"
          }, { status: 500 });
        }

        const tokenResponse = await fetch(
          "https://api-performance.ozon.ru/api/client/token",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Accept": "application/json"
            },
            body: JSON.stringify({
              client_id: clientId,
              client_secret: clientSecret,
              grant_type: "client_credentials"
            })
          }
        );

        const tokenData = await tokenResponse.json();

        if (!tokenResponse.ok) {
          return Response.json({
            ok: false,
            error: "Performance authorization failed",
            status: tokenResponse.status
          }, { status: 502 });
        }

        const campaignsResponse = await fetch(
          "https://api-performance.ozon.ru/api/client/campaign",
          {
            method: "GET",
            headers: {
              "Authorization": `Bearer ${tokenData.access_token}`,
              "Accept": "application/json"
            }
          }
        );

        const campaignsData = await campaignsResponse.json();

        if (!campaignsResponse.ok) {
          return Response.json({
            ok: false,
            status: campaignsResponse.status,
            error: campaignsData.message || "Campaign request failed"
          }, { status: 502 });
        }

        return Response.json({
          ok: true,
          count: (campaignsData.list || []).length,
          campaigns: campaignsData.list || []
        });

      } catch (error) {
        return Response.json({
          ok: false,
          error: error.message
        }, { status: 500 });
      }
    }




if (url.pathname === "/api/ozon/performance-campaign-stats") {
  try {
    const campaignIds = url.searchParams.get("campaign_ids")
      ? url.searchParams.get("campaign_ids").split(",").map(id => id.trim())
      : ["43187401", "16406386", "32519492", "28016692"];

        const period = url.searchParams.get("period") || "7";

    const dateTo = url.searchParams.get("dateTo")
      || new Date().toISOString().slice(0, 10);

    let dateFrom;

    if (period === "month") {
      const date = new Date(dateTo + "T00:00:00Z");
      dateFrom = new Date(Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        1
      )).toISOString().slice(0, 10);
    } else {
      const periodDays = [7, 30].includes(Number(period))
        ? Number(period)
        : 7;

      const startDate = new Date(dateTo + "T00:00:00Z");
      startDate.setUTCDate(startDate.getUTCDate() - (periodDays - 1));
      dateFrom = startDate.toISOString().slice(0, 10);
    }

    const periodDays = period === "month"
      ? Math.ceil(
          (new Date(dateTo + "T00:00:00Z") -
           new Date(dateFrom + "T00:00:00Z")) / 86400000
        ) + 1
      : Number(period) || 7;

    const skuMap = {
  "43187401": "2197321113",
  "16406386": "2194220199",
  "32519492": "2194220199",
  "28016692": "4416694043"
};
      
    const shopKey = "2939702";

    const tokenResponse = await fetch(
      "https://api-performance.ozon.ru/api/client/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        body: JSON.stringify({
          client_id: env.OZON_PERFORMANCE_CLIENT_ID,
          client_secret: env.OZON_PERFORMANCE_CLIENT_SECRET,
          grant_type: "client_credentials"
        })
      }
    );

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok) {
      return Response.json({
        ok: false,
        error: "Performance authorization failed"
      }, { status: 502 });
    }

    const params = new URLSearchParams();

    campaignIds.forEach(id => {
      params.append("campaignIds", id);
    });

    params.append("dateFrom", dateFrom);
    params.append("dateTo", dateTo);

    const response = await fetch(
      `https://api-performance.ozon.ru/api/client/statistics/campaign/product/json?${params.toString()}`,
      {
        headers: {
          "Authorization": `Bearer ${tokenData.access_token}`,
          "Accept": "application/json"
        }
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return Response.json({
        ok: false,
        status: response.status,
        error: data.message || "Campaign statistics request failed",
        details: data
      }, { status: 502 });
    }

    const rows = data.rows || [];
    const saved = [];

    const toNumber = value => {
      if (value === null || value === undefined || value === "") {
        return 0;
      }
      return Number(String(value).replace(/\s/g, "").replace(",", ".")) || 0;
    };

    for (const row of rows) {
      const campaignId = String(row.id);

      if (!campaignIds.includes(campaignId)) {
        continue;
      }

      const sku = skuMap[campaignId] || null;

      await env.DB.prepare(`
              INSERT INTO ozon_performance_stats (
        shop_key,
        campaign_id,
        sku,
        campaign_title,
        report_date,
        status,
        placement,
        weekly_budget,
        money_spent,
        views,
        clicks,
        ctr,
        click_price,
        orders,
        orders_money,
        drr,
        to_cart,
        strategy,
        period_days
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shop_key, campaign_id, report_date, period_days)
      DO UPDATE SET
        sku = excluded.sku,
        campaign_title = excluded.campaign_title,
        status = excluded.status,
        placement = excluded.placement,
        weekly_budget = excluded.weekly_budget,
        money_spent = excluded.money_spent,
        views = excluded.views,
        clicks = excluded.clicks,
        ctr = excluded.ctr,
        click_price = excluded.click_price,
        orders = excluded.orders,
        orders_money = excluded.orders_money,
        drr = excluded.drr,
        to_cart = excluded.to_cart,
        strategy = excluded.strategy,
        created_at = CURRENT_TIMESTAMP
    `).bind(
        shopKey,
        campaignId,
        sku,
        row.title || "",
        dateTo,
        row.status || "",
        row.placement || "",
        toNumber(row.weeklyBudget),
        toNumber(row.moneySpent),
        Math.round(toNumber(row.views)),
        Math.round(toNumber(row.clicks)),
        toNumber(row.ctr),
        toNumber(row.clickPrice),
        Math.round(toNumber(row.orders)),
        toNumber(row.ordersMoney),
        toNumber(row.drr),
        Math.round(toNumber(row.toCart)),
        row.strategy || "",
periodDays
      ).run();

      saved.push({
        campaign_id: campaignId,
        sku,
        title: row.title
      });
    }

    return Response.json({
      ok: true,
      date_from: dateFrom,
      date_to: dateTo,
      received_count: rows.length,
      saved_count: saved.length,
      saved,
      data
    });

  } catch (error) {
    return Response.json({
      ok: false,
      error: error.message
    }, { status: 500 });
  }
}
    

if (url.pathname === "/api/ozon/performance-daily-sync") {
  try {
    const campaignIds = [
      "43187401",
      "16406386",
      "32519492",
      "28016692"
    ];

    const dateTo = url.searchParams.get("dateTo")
      || new Date().toISOString().slice(0, 10);

    const dateFrom = url.searchParams.get("dateFrom")
      || (() => {
        const date = new Date(dateTo + "T00:00:00Z");
        date.setUTCDate(date.getUTCDate() - 29);
        return date.toISOString().slice(0, 10);
      })();

    const tokenResponse = await fetch(
      "https://api-performance.ozon.ru/api/client/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        body: JSON.stringify({
          client_id: env.OZON_PERFORMANCE_CLIENT_ID,
          client_secret: env.OZON_PERFORMANCE_CLIENT_SECRET,
          grant_type: "client_credentials"
        })
      }
    );

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok || !tokenData.access_token) {
      return Response.json({
        ok: false,
        error: "Authorization failed",
        details: tokenData
      }, { status: 502 });
    }

    const params = new URLSearchParams();

    campaignIds.forEach(id => {
      params.append("campaignIds", id);
    });

    params.append("dateFrom", dateFrom);
    params.append("dateTo", dateTo);

    const response = await fetch(
      `https://api-performance.ozon.ru/api/client/statistics/daily/json?${params.toString()}`,
      {
        headers: {
          "Authorization": `Bearer ${tokenData.access_token}`,
          "Accept": "application/json"
        }
      }
    );

    const raw = await response.text();

    if (!response.ok) {
      return Response.json({
        ok: false,
        status: response.status,
        error: raw
      }, { status: 502 });
    }

    const data = JSON.parse(raw);
    const rows = data.rows || [];
console.log("PERFORMANCE ROW SAMPLE:", JSON.stringify(rows[0] || {}));
    const skuMap = {
      "43187401": "2197321113",
      "16406386": "2194220199",
      "32519492": "2194220199",
      "28016692": "4416694043"
    };

    const parseMoney = value => {
      if (typeof value === "number") return value;
      return Number(
        String(value || "0")
          .replace(/\s/g, "")
          .replace(",", ".")
      ) || 0;
    };

    let savedCount = 0;

    for (const row of rows) {
      const views = Number(row.views || 0);
      const clicks = Number(row.clicks || 0);
      const toCart = Number(row.toCart || 0);
      const moneySpent = parseMoney(row.moneySpent);
      const orders = Number(row.orders || 0);
      const ordersMoney = parseMoney(row.ordersMoney);

      const ctr = views > 0 ? clicks / views : 0;
      const drr = ordersMoney > 0
        ? moneySpent / ordersMoney * 100
        : 0;

      await env.DB.prepare(`
        INSERT INTO ozon_performance_daily (
          shop_key,
          campaign_id,
          sku,
          campaign_title,
          report_date,
          money_spent,
          views,
                    clicks,
          to_cart,
          ctr,
          orders,
          orders_money,
          drr
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shop_key, campaign_id, report_date)
        DO UPDATE SET
          sku = excluded.sku,
          campaign_title = excluded.campaign_title,
          money_spent = excluded.money_spent,
          views = excluded.views,
                    clicks = excluded.clicks,
          to_cart = excluded.to_cart,
          ctr = excluded.ctr,
          orders = excluded.orders,
          orders_money = excluded.orders_money,
          drr = excluded.drr
      `).bind(
        "2939702",
        String(row.id),
        skuMap[String(row.id)] || null,
        row.title || "",
        row.date,
        moneySpent,
        views,
                clicks,
        toCart,
        ctr,
        orders,
        ordersMoney,
        drr
      ).run();

      savedCount++;
    }

    return Response.json({
      ok: true,
      date_from: dateFrom,
      date_to: dateTo,
      received_count: rows.length,
      saved_count: savedCount,
sample: rows[0] || null
    });

  } catch (error) {
    return Response.json({
      ok: false,
      error: error.message
    }, { status: 500 });
  }
}

    
if (url.pathname === "/api/ozon/performance-campaign-objects") {
  try {
    const campaignId = url.searchParams.get("campaign_id");

    if (!campaignId) {
      return Response.json({
        ok: false,
        error: "campaign_id is required"
      }, { status: 400 });
    }

    const tokenResponse = await fetch(
      "https://api-performance.ozon.ru/api/client/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        body: JSON.stringify({
          client_id: env.OZON_PERFORMANCE_CLIENT_ID,
          client_secret: env.OZON_PERFORMANCE_CLIENT_SECRET,
          grant_type: "client_credentials"
        })
      }
    );

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok) {
      return Response.json({
        ok: false,
        error: "Performance authorization failed"
      }, { status: 502 });
    }

    const response = await fetch(
      `https://api-performance.ozon.ru/api/client/campaign/${campaignId}/objects`,
      {
        headers: {
          "Authorization": `Bearer ${tokenData.access_token}`,
          "Accept": "application/json"
        }
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return Response.json({
        ok: false,
        status: response.status,
        error: data.message || "Campaign objects request failed"
      }, { status: 502 });
    }

    return Response.json({
      ok: true,
      campaign_id: campaignId,
      data
    });

  } catch (error) {
    return Response.json({
      ok: false,
      error: error.message
    }, { status: 500 });
  }
}

if (url.pathname === "/api/ozon/performance-daily-stats") {
  try {
    const shopKey = "2939702";
    const period = url.searchParams.get("period") || "30";

    const dateTo = url.searchParams.get("dateTo")
      || new Date().toISOString().slice(0, 10);

    let dateFrom;

    if (url.searchParams.get("dateFrom")) {
      dateFrom = url.searchParams.get("dateFrom");
    } else if (period === "month") {
      const date = new Date(dateTo + "T00:00:00Z");
      dateFrom = new Date(Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        1
      )).toISOString().slice(0, 10);
    } else {
      const days = [7, 30].includes(Number(period))
        ? Number(period)
        : 30;

      const date = new Date(dateTo + "T00:00:00Z");
      date.setUTCDate(date.getUTCDate() - (days - 1));
      dateFrom = date.toISOString().slice(0, 10);
    }

    const result = await env.DB.prepare(`
      SELECT
        report_date,
        SUM(money_spent) AS money_spent,
        SUM(views) AS views,
        SUM(clicks) AS clicks,
        SUM(orders) AS orders,
        SUM(orders_money) AS orders_money,
        SUM(to_cart) AS to_cart
      FROM ozon_performance_daily
      WHERE shop_key = ?
        AND report_date >= ?
        AND report_date <= ?
      GROUP BY report_date
      ORDER BY report_date ASC
    `).bind(shopKey, dateFrom, dateTo).all();

    const daily = (result.results || []).map(row => {
      const views = Number(row.views || 0);
      const clicks = Number(row.clicks || 0);
      const moneySpent = Number(row.money_spent || 0);
      const ordersMoney = Number(row.orders_money || 0);

      return {
        ...row,
        ctr: views > 0 ? clicks / views : 0,
        drr: ordersMoney > 0
          ? moneySpent / ordersMoney * 100
          : 0
      };
    });

    return Response.json({
      ok: true,
      period,
      date_from: dateFrom,
      date_to: dateTo,
      count: daily.length,
      daily
    });

  } catch (error) {
    return Response.json({
      ok: false,
      error: error.message
    }, { status: 500 });
  }
}

    
if (url.pathname === "/api/ozon/performance-stats") {
  try {
    const shopKey = "2939702";
    const period = url.searchParams.get("period") || "7";

    const periodDays = period === "month"
      ? Math.ceil(
          (new Date().setHours(0, 0, 0, 0) -
           new Date(new Date().getFullYear(), new Date().getMonth(), 1)) / 86400000
        ) + 1
      : [7, 30].includes(Number(period))
        ? Number(period)
        : 7;

    

const result = await env.DB.prepare(`
  WITH daily AS (
    SELECT
      campaign_id,
      MAX(sku) AS sku,
      MAX(campaign_title) AS campaign_title,
      MAX(report_date) AS report_date,
      MAX(status) AS status,
      MAX(placement) AS placement,
      SUM(money_spent) AS money_spent,
      SUM(views) AS views,
      SUM(clicks) AS clicks,
      SUM(orders) AS orders,
      SUM(orders_money) AS orders_money,
      MAX(strategy) AS strategy
    FROM ozon_performance_daily
    WHERE shop_key = ?
      AND report_date >= date('now', '-' || (? - 1) || ' days')
      AND report_date <= date('now')
    GROUP BY campaign_id
  ),
  cart AS (
    SELECT campaign_id, to_cart
    FROM (
      SELECT
        campaign_id,
        to_cart,
        ROW_NUMBER() OVER (
          PARTITION BY campaign_id
          ORDER BY report_date DESC
        ) AS rn
      FROM ozon_performance_stats
      WHERE shop_key = ?
        AND period_days = ?
        AND report_date <= date('now')
    )
    WHERE rn = 1
  )
  SELECT
    daily.campaign_id,
    daily.sku,
    daily.campaign_title,
    daily.report_date,
    daily.status,
    daily.placement,
    0 AS weekly_budget,
    daily.money_spent,
    daily.views,
    daily.clicks,
    CASE
      WHEN daily.views > 0
      THEN 1.0 * daily.clicks / daily.views
      ELSE 0
    END AS ctr,
    CASE
      WHEN daily.clicks > 0
      THEN daily.money_spent / daily.clicks
      ELSE 0
    END AS click_price,
    daily.orders,
    daily.orders_money,
    CASE
      WHEN daily.orders_money > 0
      THEN daily.money_spent / daily.orders_money * 100
      ELSE 0
    END AS drr,
    COALESCE(cart.to_cart, 0) AS to_cart,
    daily.strategy,
    ? AS period_days
  FROM daily
  LEFT JOIN cart ON cart.campaign_id = daily.campaign_id
  ORDER BY daily.money_spent DESC
`).bind(shopKey, periodDays, shopKey, periodDays, periodDays).all();





const rows = result.results || [];
    const totals = rows.reduce((sum, row) => {
      sum.money_spent += Number(row.money_spent || 0);
      sum.views += Number(row.views || 0);
      sum.clicks += Number(row.clicks || 0);
      sum.orders += Number(row.orders || 0);
      sum.orders_money += Number(row.orders_money || 0);
      sum.to_cart += Number(row.to_cart || 0);
      return sum;
    }, {
      money_spent: 0,
      views: 0,
      clicks: 0,
      orders: 0,
      orders_money: 0,
      to_cart: 0
    });

    totals.ctr = totals.views
      ? totals.clicks / totals.views
      : 0;

    totals.drr = totals.orders_money
      ? totals.money_spent / totals.orders_money * 100
      : 0;

    return Response.json({
      ok: true,
      period,
      period_days: periodDays,
      count: rows.length,
      totals,
      campaigns: rows
    });

  } catch (error) {
    return Response.json({
      ok: false,
      error: error.message
    }, { status: 500 });
  }
}

      
if (url.pathname === "/api/ozon/product-queries-test") {
  try {
    const period = url.searchParams.get("period") || "30";

    if (!["7", "30", "month"].includes(period)) {
      return Response.json({
        success: false,
        error: "Invalid period"
      }, { status: 400 });
    }

    const dateTo = new Date(
      Date.now() - 3 * 24 * 60 * 60 * 1000
    );

    const dateFrom = new Date(dateTo);

    if (period === "month") {
      dateFrom.setUTCDate(1);
      dateFrom.setUTCHours(0, 0, 0, 0);
    } else {
      dateFrom.setUTCDate(
        dateFrom.getUTCDate() - Number(period) + 1
      );
    }

    const response = await fetch(
      "https://api-seller.ozon.ru/v1/analytics/product-queries/details",
      {
        method: "POST",
        headers: {
          "Client-Id": env.OZON_CLIENT_ID,
          "Api-Key": env.OZON_API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          date_from: dateFrom.toISOString(),
          date_to: dateTo.toISOString(),
          page: 0,
          page_size: 100,
          limit_by_sku: 15,
          skus: [
            "2194220199",
            "2197321113",
            "4416694043"
          ],
          sort_by: "BY_SEARCHES",
          sort_dir: "DESCENDING"
        })
      }
    );

    const data = await response.json();

    return Response.json({
      success: response.ok,
      ozon_status: response.status,
      data
    });

  } catch (error) {
    return Response.json({
      success: false,
      error: error.message
    }, { status: 500 });
  }
}
      
            return env.ASSETS.fetch(request);
      })();

      const headers = new Headers(response.headers);

      if (origin === allowedOrigin) {
        headers.set("Access-Control-Allow-Origin", allowedOrigin);
      }

      headers.set("Vary", "Origin");

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
      });
  },

  async scheduled(controller, env, ctx) {    
    const campaignIds = [
      "43187401",
      "16406386",
      "32519492",
      "28016692"
    ];

    const skuMap = {
      "43187401": "2197321113",
      "16406386": "2194220199",
      "32519492": "2194220199",
      "28016692": "4416694043"
    };

    const shopKey = "2939702";
    const periodDays = 30;

    const dateTo = new Date(
      controller.scheduledTime
    ).toISOString().slice(0, 10);

    const startDate = new Date(dateTo + "T00:00:00Z");
    startDate.setUTCDate(
      startDate.getUTCDate() - 29
    );

    const dateFrom = startDate.toISOString().slice(0, 10);

    if (!env.OZON_PERFORMANCE_CLIENT_ID ||
        !env.OZON_PERFORMANCE_CLIENT_SECRET ||
        !env.DB) {
      throw new Error("Missing configuration");
    }

    const tokenResponse = await fetch(
      "https://api-performance.ozon.ru/api/client/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        body: JSON.stringify({
          client_id: env.OZON_PERFORMANCE_CLIENT_ID,
          client_secret: env.OZON_PERFORMANCE_CLIENT_SECRET,
          grant_type: "client_credentials"
        })
      }
    );

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok) {
      throw new Error("Performance authorization failed");
    }

    const params = new URLSearchParams();

    campaignIds.forEach(id => {
      params.append("campaignIds", id);
    });

    params.append("dateFrom", dateFrom);
    params.append("dateTo", dateTo);

    const response = await fetch(
      `https://api-performance.ozon.ru/api/client/statistics/campaign/product/json?${params.toString()}`,
      {
        headers: {
          "Authorization": `Bearer ${tokenData.access_token}`,
          "Accept": "application/json"
        }
      }
    );

    const data = await response.json();

    if (!response.ok) {
      throw new Error("Campaign statistics request failed");
    }

    const rows = data.rows || [];
    let saved = 0;

    const toNumber = value => {
      if (value === null || value === undefined || value === "") {
        return 0;
      }
      return Number(String(value).replace(/\s/g, "").replace(",", ".")) || 0;
    };

    for (const row of rows) {
      const campaignId = String(row.id);

      if (!campaignIds.includes(campaignId)) continue;

      await env.DB.prepare(`
        INSERT INTO ozon_performance_stats (
          shop_key,
          campaign_id,
          sku,
          campaign_title,
          report_date,
          status,
          placement,
          weekly_budget,
          money_spent,
          views,
          clicks,
          ctr,
          click_price,
          orders,
          orders_money,
          drr,
          to_cart,
          strategy,
          period_days
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shop_key, campaign_id, report_date, period_days)
        DO UPDATE SET
          sku = excluded.sku,
          campaign_title = excluded.campaign_title,
          status = excluded.status,
          placement = excluded.placement,
          weekly_budget = excluded.weekly_budget,
          money_spent = excluded.money_spent,
          views = excluded.views,
          clicks = excluded.clicks,
          ctr = excluded.ctr,
          click_price = excluded.click_price,
          orders = excluded.orders,
          orders_money = excluded.orders_money,
          drr = excluded.drr,
          to_cart = excluded.to_cart,
          strategy = excluded.strategy,
          created_at = CURRENT_TIMESTAMP
      `).bind(
        shopKey,
        campaignId,
        skuMap[campaignId] || null,
        row.title || "",
        dateTo,
        row.status || "",
        row.placement || "",
        toNumber(row.weeklyBudget),
        toNumber(row.moneySpent),
        Math.round(toNumber(row.views)),
        Math.round(toNumber(row.clicks)),
        toNumber(row.ctr),
        toNumber(row.clickPrice),
        Math.round(toNumber(row.orders)),
        toNumber(row.ordersMoney),
        toNumber(row.drr),
        Math.round(toNumber(row.toCart)),
        row.strategy || "",
        periodDays
      ).run();

      saved++;
    }

    const dailyResponse = await fetch(
      `https://api-performance.ozon.ru/api/client/statistics/daily/json?${params.toString()}`,
      {
        headers: {
          "Authorization": `Bearer ${tokenData.access_token}`,
          "Accept": "application/json"
        }
      }
    );

    const dailyData = await dailyResponse.json();

    if (!dailyResponse.ok) {
      throw new Error("Daily statistics request failed");
    }

    const dailyRows = dailyData.rows || [];
    console.log("DAILY ROW SAMPLE:", JSON.stringify(dailyRows[0] || {}));
    let dailySaved = 0;

    for (const row of dailyRows) {
      const campaignId = String(row.id);
      if (!campaignIds.includes(campaignId)) continue;

      const views = Math.round(toNumber(row.views));
      const clicks = Math.round(toNumber(row.clicks));
      const moneySpent = toNumber(row.moneySpent);
      const orders = Math.round(toNumber(row.orders));
      const ordersMoney = toNumber(row.ordersMoney);

      const ctr = views > 0 ? clicks / views : 0;
      const drr = ordersMoney > 0
        ? moneySpent / ordersMoney * 100
        : 0;

      await env.DB.prepare(`
        INSERT INTO ozon_performance_daily (
          shop_key,
          campaign_id,
          sku,
          campaign_title,
          report_date,
          money_spent,
          views,
          clicks,
          ctr,
          orders,
          orders_money,
          drr
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shop_key, campaign_id, report_date)
        DO UPDATE SET
          sku = excluded.sku,
          campaign_title = excluded.campaign_title,
          money_spent = excluded.money_spent,
          views = excluded.views,
          clicks = excluded.clicks,
          ctr = excluded.ctr,
          orders = excluded.orders,
          orders_money = excluded.orders_money,
          drr = excluded.drr
      `).bind(
        shopKey,
        campaignId,
        skuMap[campaignId] || null,
        row.title || "",
        row.date,
        moneySpent,
        views,
        clicks,
        ctr,
        orders,
        ordersMoney,
        drr
      ).run();

      dailySaved++;
    }

    console.log("Daily advertising Cron completed:", {
      received: dailyRows.length,
      saved: dailySaved
    });

    console.log("Advertising Cron completed:", {
      dateFrom,
      dateTo,
      received: rows.length,
      saved
    });
  }
};
