-- 0008 で足した列を、すでに保存してある検索結果について埋める（#33）。

-- 自然検索の件数：保存してある生の結果（raw）の items のうち、type が organic のものを数える。
-- 結果なし（DataForSEO の 40102）のときの raw はタスクそのもので items がないので 0 件になる
UPDATE "serp_result" SET "organic_count" = (
  SELECT count(*)
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof("serp_result"."raw" -> 'items') = 'array'
      THEN "serp_result"."raw" -> 'items' ELSE '[]'::jsonb END
  ) AS item
  WHERE item ->> 'type' = 'organic'
)
WHERE "status" = 'succeeded';
--> statement-breakpoint

-- 照合に使ったドメイン：どのドメインで照合したかは残っていない。順位が付いていて、その URL が今のドメインの
-- サイト（www・サブドメインを含む）のものなら、今のドメインで照合したとみなす。
-- それ以外（順位なし・ドメインを変えたもの）は null のまま「未計測」と出し、次の検索で照合し直す
UPDATE "serp_entity" AS e SET "matched_domain" = d.domain
FROM (
  SELECT e2.id, CASE WHEN e2.entity_type = 'brand' THEN b.domain ELSE c.domain END AS domain
  FROM "serp_entity" e2
  JOIN "serp_result" r ON r.id = e2.serp_result_id
  JOIN "prompt" p ON p.id = r.prompt_id
  JOIN "brand" b ON b.id = p.brand_id
  LEFT JOIN "competitor" c ON c.id = e2.competitor_id
  WHERE e2.organic_rank IS NOT NULL
) AS d
WHERE e.id = d.id
  AND d.domain IS NOT NULL
  AND (
    regexp_replace(lower(substring(e.organic_url from '^[a-zA-Z]+://([^/:?#]+)')), '^www\.', '') = d.domain
    OR lower(substring(e.organic_url from '^[a-zA-Z]+://([^/:?#]+)')) LIKE ('%.' || d.domain)
  );
