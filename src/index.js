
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

    return env.ASSETS.fetch(request);
  }
};
