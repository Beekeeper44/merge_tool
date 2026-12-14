/*======================================================================
  DUPLICATE SETS — merge candidates (built from APP_PROD.ADMIN.SETS)
  One row per set; rows sharing GROUP_KEY are the same set entered more
  than once. Sets with no (non-archived) cards are left out.

  Two sets match (same sport) when:
    - they have the SAME SET ID code (admin.sets.set_id, e.g. "BB C 1992";
      case, spaces and punctuation ignored), or
    - neither has a code and their names match (case, punctuation and
      filler words — sport names, card, cards, trading — ignored)
  Only non-archived cards are counted, and a set needs at least one.
  So "2000 Pokemon" (GH) and "2000 Pokemon" (Neo Genesis) with different
  codes are NOT flagged; two "1992 Classic" rows both "BB C 1992" are.

  {{include_all}} (Text, optional): 'yes' lists every item, not just duplicates —
  used by the super-admin manual merge picker.
  Filters (all optional, Text):
    {{category}}      sport, partial (pokemon, one piece)
    {{set_contains}}  partial set name (classic)
    {{set_id}}        partial Set ID code (BB C)
    {{year}}          exact year (1992)
  ======================================================================*/
WITH sets_t AS (
  SELECT
    s.id          AS set_uuid,
    s.sport,
    s.brand,
    s.name        AS set_name,
    CASE WHEN s.end_year IS NOT NULL AND s.end_year <> s.year
         THEN s.year::text || '-' || RIGHT(s.end_year::text, 2)
         ELSE s.year::text END AS year,
    s.set_id      AS set_code,
    s.created_at  AS set_created_at,
    TRIM(REGEXP_REPLACE(LOWER(s.name), '[^a-z0-9]+', ' ')) AS norm_name
  FROM APP_PROD.ADMIN.SETS s
  WHERE NOT COALESCE(s._SNOWFLAKE_DELETED, FALSE)
    AND NULLIF(TRIM(s.name), '') IS NOT NULL
    [[AND REPLACE(LOWER(s.sport), '_', ' ') ILIKE '%' || REPLACE(LOWER({{category}}), '_', ' ') || '%']]
    [[AND s.name   ILIKE '%' || REPLACE(TRIM({{set_contains}}), ' ', '%') || '%']]
    [[AND s.set_id ILIKE '%' || REPLACE(TRIM({{set_id}}), ' ', '%') || '%']]
    [[AND s.year::text = {{year}}]]
),
set_note AS (       -- admin note per set (OBJECT_CONSTRUCT: no error if the column is missing)
  SELECT o:ID::string AS set_uuid, NULLIF(TRIM(COALESCE(o:NOTE, o:NOTES)::string), '') AS note
  FROM (SELECT OBJECT_CONSTRUCT(*) AS o FROM APP_PROD.ADMIN.SETS WHERE NOT COALESCE(_SNOWFLAKE_DELETED, FALSE))
  QUALIFY ROW_NUMBER() OVER (PARTITION BY o:ID::string ORDER BY o:_SNOWFLAKE_UPDATED_AT::string DESC NULLS LAST) = 1
),
cc AS (              -- cards per set
  SELECT
    c.set_id                    AS set_uuid,
    COUNT(*)                    AS card_count,
    MAX_BY(c.id, c.created_at)           AS sample_card_id,
    MAX_BY(c.order_id, c.created_at)     AS sample_order_id,
    MAX_BY(c.card_type_id, c.created_at) AS sample_card_type_id,
    MAX_BY(c.number, c.created_at)       AS sample_ac,
    MAX_BY(COALESCE(c.front_slab_picture_url, c.front_picture_url), c.created_at) AS sample_front,
    MAX_BY(COALESCE(c.back_slab_picture_url,  c.back_picture_url),  c.created_at) AS sample_back,
    MIN(c.label_set_name)       AS label_set_name,
    LISTAGG(DISTINCT c.status, ', ') WITHIN GROUP (ORDER BY c.status) AS card_statuses,
    CASE WHEN COUNT(*) <= 10 THEN LISTAGG(c.number::text, ', ') WITHIN GROUP (ORDER BY c.number) END AS all_8ac
  FROM APP_PROD.ADMIN.CARDS c
  WHERE NOT COALESCE(c._SNOWFLAKE_DELETED, FALSE)
    AND c.set_id IN (SELECT set_uuid FROM sets_t)
    AND COALESCE(c.status, '') <> 'archived'   -- never count archived cards
  GROUP BY c.set_id
),
tokens AS (
  SELECT t0.set_uuid, t.index AS idx, t.value::string AS tok
  FROM sets_t t0, LATERAL SPLIT_TO_TABLE(t0.norm_name, ' ') t
  WHERE t.value <> ''
    AND t.value::string NOT IN ('football', 'baseball', 'basketball', 'hockey', 'soccer',
                                'card', 'cards', 'trading')
),
name_keys AS (
  SELECT set_uuid, LISTAGG(tok, ' ') WITHIN GROUP (ORDER BY idx) AS name_key
  FROM tokens
  GROUP BY set_uuid
),
grp AS (
  SELECT
    t.*,
    COALESCE(cc.card_count, 0)            AS card_count,
    cc.sample_card_id,
    cc.sample_order_id,
    cc.sample_front,
    cc.sample_back,
    cc.sample_card_type_id,
    cc.sample_ac,
    cc.label_set_name,
    cc.card_statuses,
    cc.all_8ac,
    UPPER(TRIM(NVL(t.sport, '')))         AS k_sport,
    COALESCE(
      'CODE ' || NULLIF(REGEXP_REPLACE(UPPER(NVL(t.set_code, '')), '[^A-Z0-9]', ''), ''),
      'NAME ' || COALESCE(NULLIF(nk.name_key, ''), t.norm_name)
    )                                      AS match_key
  FROM sets_t t
  JOIN cc             ON cc.set_uuid = t.set_uuid   -- only sets with at least one non-archived card
  LEFT JOIN name_keys nk ON nk.set_uuid = t.set_uuid
),
dups AS (
  SELECT k_sport, match_key, COUNT(*) AS variants, SUM(card_count) AS group_cards
  FROM grp
  GROUP BY k_sport, match_key
  HAVING (COUNT(*) > 1 [[OR LOWER({{include_all}}) = 'yes']])   -- include_all = yes: list everything (manual merge picker)
)
SELECT
  'https://admin.arenaclub.com/orders/' || g.sample_order_id || '/cards/' || g.sample_card_id AS "CARD_URL",
  'https://admin.arenaclub.com/find-merge?set=' || g.set_uuid AS "FIND_MERGE_URL",   -- admin Find Merge page for this set
  g.set_code                       AS "SET_ID",
  g.sample_front                   AS "SAMPLE_FRONT_URL",
  g.sample_back                    AS "SAMPLE_BACK_URL",
  g.sport                          AS "CATEGORY",
  g.brand                          AS "BRAND",
  g.set_name                       AS "SET_NAME",
  g.year                           AS "YEAR",
  g.label_set_name                 AS "LABEL_SET_NAME",
  SPLIT_PART(g.set_code, ' ', 2)   AS "CODE",
  g.set_uuid                       AS "SET_UUID",
  sn.note                          AS "NOTE",
  g.card_count                     AS "CARD_COUNT",
  g.card_statuses                  AS "CARD_STATUSES",
  d.variants                       AS "VARIANTS",
  d.group_cards                    AS "GROUP_CARDS",
  g.match_key                      AS "MATCH_KEY",
  g.k_sport || '|' || g.match_key  AS "GROUP_KEY",
  g.set_created_at                 AS "SET_CREATED_AT",
  g.all_8ac                        AS "ALL_8AC",
  g.sample_ac                      AS "SAMPLE_8AC",
  g.sample_card_type_id            AS "SAMPLE_CARD_TYPE_ID"
FROM grp g
JOIN dups d ON d.k_sport = g.k_sport AND d.match_key = g.match_key
LEFT JOIN set_note sn ON sn.set_uuid = g.set_uuid
ORDER BY "GROUP_CARDS" DESC, "GROUP_KEY", "CARD_COUNT" DESC
LIMIT 1048575;
