
export default {
  async fetch(request, env) {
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
        const period = url.searchParams.get("period") || "30";

        const today = new Date();
        const dateTo = today.toISOString().slice(0, 10);
        let dateFrom;

        if (period === "month") {
          dateFrom = dateTo.slice(0, 7) + "-01";
        } else {
          const days = Number(period);

          if (![7, 30].includes(days)) {
            return Response.json({
              ok: false,
              error: "Invalid period"
            }, { status: 400 });
          }

          const start = new Date(today);
          start.setUTCDate(start.getUTCDate() - days + 1);
          dateFrom = start.toISOString().slice(0, 10);
        }

        const result = await env.DB.prepare(`
          SELECT
            f.sku,
            COALESCE(
  (SELECT MAX(p.name)
   FROM ozon_product_details p
   WHERE p.shop_key = f.shop_key
     AND p.sku = f.sku),
  'Название не найдено'
) AS product_name,
            SUM(f.quantity) AS units,
            ROUND(SUM(COALESCE(f.sale_price, 0)), 2) AS sale_price,
            ROUND(SUM(COALESCE(f.sale_commission, 0)), 2) AS commission,
            ROUND(SUM(COALESCE(f.bonus, 0)), 2) AS bonus,
            ROUND(SUM(COALESCE(f.coinvestment, 0)), 2) AS coinvestment,
            ROUND(SUM(COALESCE(f.delivery_total, 0)), 2) AS delivery,
            c.cost_price AS unit_cost,
            ROUND(SUM(f.quantity) * c.cost_price, 2) AS total_cost,
            ROUND(
              SUM(
                COALESCE(f.sale_price, 0) +
                COALESCE(f.sale_commission, 0) +
                COALESCE(f.bonus, 0) +
                COALESCE(f.coinvestment, 0) +
                COALESCE(f.delivery_total, 0)
              ) - SUM(f.quantity) * c.cost_price,
              2
            ) AS result_after_cost
          FROM ozon_finance_details f
          JOIN product_costs c
            ON c.shop_key = f.shop_key
            AND c.sku = f.sku
          WHERE f.report_date >= ?
            AND f.report_date <= ?
          GROUP BY f.shop_key, f.sku, c.cost_price
          ORDER BY f.sku
        `).bind(dateFrom, dateTo).all();

        return Response.json({
          ok: true,
          period: period,
          date_from: dateFrom,
          date_to: dateTo,
          count: result.results.length,
          products: result.results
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

        const items = data.items || data.result?.items || [];
        const statements = [];

        for (const item of items) {
          const stocks = item.stocks || [];

          for (const stock of stocks) {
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
                stock.warehouse_name || stock.warehouse_id || "Не указан",
                stock.type || stock.warehouse_type || "Не указан",
                Number(stock.present || 0),
                Number(stock.reserved || 0)
              )
            );
          }
        }

        for (let i = 0; i < statements.length; i += 50) {
          await env.DB.batch(statements.slice(i, i + 50));
        }

        return Response.json({
          ok: true,
          products_received: items.length,
          stock_rows_saved: statements.length
        });

      } catch {
        return Response.json({
          ok: false,
          error: "Stocks synchronization failed"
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
        startDate.setUTCDate(startDate.getUTCDate() - 14);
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

const endDate = requestedDate
  ? new Date(requestedDate + "T00:00:00.000Z")
  : new Date();

if (!requestedDate) {
  endDate.setUTCHours(0, 0, 0, 0);
  endDate.setUTCDate(endDate.getUTCDate() - 1);
}

if (
  Number.isNaN(endDate.getTime()) ||
  (requestedDate &&
   endDate.toISOString().slice(0, 10) !== requestedDate)
) {
  return Response.json({
    ok: false,
    error: "Invalid date"
  }, { status: 400 });
}

const startDate = new Date(endDate);

    let saved = 0;
    let totalPages = 0;
    let datesProcessed = 0;
    const statements = [];

    for (
      let day = new Date(startDate);
      day <= endDate;
      day.setUTCDate(day.getUTCDate() + 1)
    ) {
      const financeDate = day.toISOString().slice(0, 10);
      let lastId = "";
      let pages = 0;

      do {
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
              last_id: lastId
            })
          }
        );

        const data = await response.json();
return Response.json({
  ok: true,
  test: "OZON_RESPONSE_RECEIVED",
  status: response.status
});
        if (!response.ok) {
          return Response.json({
            ok: false,
            date: financeDate,
            status: response.status,
            error: data,
            saved_count: saved
          }, { status: 502 });
        }

        const accruals = data.accruals || [];
return Response.json({
  ok: true,
  test: "Ozon fetch successful",
  date,
  accruals_count: accruals.length,
  has_next_page: Boolean(data.last_id)
});
        for (const item of accruals) {
          statements.push(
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
        }

        pages++;
        totalPages++;

        const nextId = data.last_id || "";
if (url.pathname === "/api/ozon/finance-sync") {
  try {
    const requestedDate = url.searchParams.get("date");
    const requestedStart = url.searchParams.get("start_date");

    const endDate = requestedDate
      ? new Date(requestedDate + "T00:00:00.000Z")
      : new Date();

    if (!requestedDate) {
      endDate.setUTCHours(0, 0, 0, 0);
      endDate.setUTCDate(endDate.getUTCDate() - 1);
    }

    const financeDate = endDate.toISOString().slice(0, 10);

    const startDate = requestedStart
      ? new Date(requestedStart + "T00:00:00.000Z")
      : new Date(endDate);

    if (!requestedStart) {
      startDate.setUTCDate(startDate.getUTCDate() - 59);
    }

    const startDateString = startDate.toISOString().slice(0, 10);

    if (
      Number.isNaN(endDate.getTime()) ||
      Number.isNaN(startDate.getTime()) ||
      financeDate !== (requestedDate || financeDate) ||
      startDateString !== (requestedStart || startDateString) ||
      startDate > endDate
    ) {
      return Response.json({
        ok: false,
        error: "Invalid date"
      }, { status: 400 });
    }

    const lastId = url.searchParams.get("last_id") || "";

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
          last_id: lastId
        })
      }
    );
if (url.pathname === "/api/ozon/finance-sync") {
  try {
    const requestedDate = url.searchParams.get("date");
    const requestedStart = url.searchParams.get("start_date");

    const endDate = requestedDate
      ? new Date(requestedDate + "T00:00:00.000Z")
      : new Date();

    if (!requestedDate) {
      endDate.setUTCHours(0, 0, 0, 0);
      endDate.setUTCDate(endDate.getUTCDate() - 1);
    }

    if (Number.isNaN(endDate.getTime())) {
      return Response.json({ ok: false, error: "Invalid date" }, { status: 400 });
    }

    const financeDate = endDate.toISOString().slice(0, 10);

    if (requestedDate && financeDate !== requestedDate) {
      return Response.json({ ok: false, error: "Invalid date" }, { status: 400 });
    }

    const startDate = requestedStart
      ? new Date(requestedStart + "T00:00:00.000Z")
      : new Date(endDate);

    if (!requestedStart) {
      startDate.setUTCDate(startDate.getUTCDate() - 59);
    }

    if (Number.isNaN(startDate.getTime()) || startDate > endDate) {
      return Response.json({ ok: false, error: "Invalid start date" }, { status: 400 });
    }

    const startDateString = startDate.toISOString().slice(0, 10);
    const lastId = url.searchParams.get("last_id") || "";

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
          last_id: lastId
        })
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
return Response.json({
  ok: true,
  stage: "after_ozon_fetch",
  date,
  accruals_count: accruals.length,
  last_id: data.last_id || null
});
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

    let saved = 0;

for (let i = 0; i < statements.length; i += 10) {
  const batch = statements.slice(i, i + 10);
  await env.DB.batch(batch);
  saved += batch.length;
}
 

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
          saved_count: saved,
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
          "https://api-seller.ozon.ru/v1/finance/accrual/types",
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

    if (Number.isNaN(endDate.getTime())) {
      return Response.json({ ok: false, error: "Invalid date" }, { status: 400 });
    }

    const financeDate = endDate.toISOString().slice(0, 10);

    const startDate = requestedStart
      ? new Date(requestedStart + "T00:00:00.000Z")
      : new Date(endDate);

    if (!requestedStart) {
      startDate.setUTCDate(startDate.getUTCDate() - 59);
    }

    if (Number.isNaN(startDate.getTime()) || startDate > endDate) {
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
        body: JSON.stringify({
          date: financeDate,
          last_id: lastId
        })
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

    if (statements.length) {
      await env.DB.batch(statements);
    }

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

    if (Number.isNaN(endDate.getTime())) {
      return Response.json({ ok: false, error: "Invalid date" }, { status: 400 });
    }

    const financeDate = endDate.toISOString().slice(0, 10);

    const startDate = requestedStart
      ? new Date(requestedStart + "T00:00:00.000Z")
      : new Date(endDate);

    if (!requestedStart) startDate.setUTCDate(startDate.getUTCDate() - 59);

    if (Number.isNaN(startDate.getTime()) || startDate > endDate) {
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

        let saved = 0;

        for (const row of result.results || []) {
          const posting = JSON.parse(row.posting_json);
          const products = posting.products || [];

          for (const product of products) {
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

            await env.DB.prepare(`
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
              String(product.sku || ""),
              Number(product.quantity || 0),
              posting.delivery_schema || "",
              Number(commission.sale_price?.amount || 0),
              Number(commission.sale_commission?.amount || 0),
              Number(commission.coinvestment?.amount || 0),
              Number(commission.bonus?.amount || 0),
              deliveryTotal,
              logistics,
              lastMile,
              otherDelivery,
              JSON.stringify(product)
            ).run();

            saved++;
          }
        }

        return Response.json({
          ok: true,
          records_found: (result.results || []).length,
          details_saved: saved
        });
      } catch (error) {
        return Response.json({
          ok: false,
          error: error.message
        }, { status: 500 });
      }
    }
    if (url.pathname === "/api/ozon/profit-summary") {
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
    ORDER BY report_date DESC
    LIMIT 90
  `).all();

  return Response.json({
    success: true,
    data: results
  });
}
    return env.ASSETS.fetch(request);
  }
};
