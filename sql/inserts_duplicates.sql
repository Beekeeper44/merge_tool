/*======================================================================
  DUPLICATE INSERTS (subsets) within a set — merge candidates
  Snowflake APP_PROD. One row per insert VARIANT; rows sharing GROUP_KEY
  are the same insert entered more than once in the same set.

  How two inserts are matched (MATCH_KEY):
    1. lowercase, punctuation -> spaces
    2. abbreviations expanded: sig/sigs/signature -> signatures,
       auto/autos/autograph -> autographs, mem/memo -> memorabilia
    3. trailing plural "s" dropped (legends = legend)
    4. any word that is also in the SET NAME is removed
       e.g. set "2025 Panini Absolute":
            "Legends Sig."          -> "legend signature"
            "Absolute Legends Sig." -> "legend signature"   => same group
  Built from admin.cards, so only inserts with at least one card show.

  {{include_all}} (Text, optional): 'yes' lists every item, not just duplicates —
  used by the super-admin manual merge picker.
  {{insert_id}} (Text, optional): partial Insert ID code (e.g. MEGen, OBFen).
  Filters (all optional, Text unless noted):
    {{category}}        sport, partial (Football)
    {{sets}}            exact set names, comma-separated
    {{set_contains}}    partial set name (absolute)
    {{set_id}}          partial Set ID code (FB PA 2025)
    {{insert_contains}} partial insert name (legends)
  ======================================================================*/
WITH set_info AS (   -- admin sets table: Set ID code (e.g. "BB C 1992") — one row per set
  SELECT id AS set_id, set_id AS set_code
  FROM APP_PROD.ADMIN.SETS
  WHERE NOT COALESCE(_SNOWFLAKE_DELETED, FALSE)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY _SNOWFLAKE_UPDATED_AT DESC NULLS LAST) = 1
),
ins_info AS (       -- admin inserts table: Insert ID code (e.g. "MEGen")
  SELECT o:ID::string AS subset_id,
         COALESCE(o:SUBSET_ID, o:INSERT_ID, o:CODE)::string AS insert_code,
         NULLIF(TRIM(COALESCE(o:NOTE, o:NOTES)::string), '') AS note   -- admin note
  FROM (SELECT OBJECT_CONSTRUCT(*) AS o FROM APP_PROD.ADMIN.SUBSETS
        WHERE NOT COALESCE(_SNOWFLAKE_DELETED, FALSE))
  QUALIFY ROW_NUMBER() OVER (PARTITION BY o:ID::string ORDER BY o:_SNOWFLAKE_UPDATED_AT::string DESC NULLS LAST) = 1   -- one row per insert
),
base AS (
  SELECT
    c.id,
    c.number,
    c.front_slab_picture_url, c.back_slab_picture_url, c.front_picture_url, c.back_picture_url,
    c.order_id,
    c.created_at,
    c.status,
    c.card_type_id,
    c.sport,
    c.set_id,
    c.set_name,
    c.label_set_name,
    c.subset_id,
    c."INSERT" AS insert_name
  FROM APP_PROD.ADMIN.CARDS c
  WHERE NOT COALESCE(c._SNOWFLAKE_DELETED, FALSE)
    AND c.subset_id IS NOT NULL
    AND COALESCE(c.status, '') <> 'archived'   -- never count archived cards
    AND NULLIF(TRIM(c.set_name), '') IS NOT NULL
    [[AND LOWER(c.sport) ILIKE '%' || LOWER({{category}}) || '%']]
    [[AND LOWER(TRIM(c.set_name)) IN (
          SELECT LOWER(TRIM(s.value)) FROM TABLE(SPLIT_TO_TABLE({{sets}}, ',')) s)]]
    [[AND LOWER(c.set_name) ILIKE '%' || REPLACE(TRIM(LOWER({{set_contains}})), ' ', '%') || '%']]
    [[AND c.set_id IN (SELECT id FROM APP_PROD.ADMIN.SETS WHERE set_id ILIKE '%' || REPLACE(TRIM({{set_id}}), ' ', '%') || '%')]]
    [[AND c.subset_id IN (SELECT o:ID::string FROM (SELECT OBJECT_CONSTRUCT(*) AS o FROM APP_PROD.ADMIN.SUBSETS)
                          WHERE COALESCE(o:SUBSET_ID, o:INSERT_ID, o:CODE)::string ILIKE '%' || {{insert_id}} || '%')]]   -- Insert ID code (e.g. MEGen)
),
subs AS (            -- one row per set + insert (subset_id)
  SELECT
    UPPER(TRIM(set_name))   AS k_set,
    subset_id,
    MIN(sport)              AS sport,
    MIN(set_name)           AS set_name,
    MIN(set_id)             AS set_id,
    MIN(label_set_name)     AS label_set_name,
    MIN(insert_name)        AS insert_name,
    TRIM(REGEXP_REPLACE(LOWER(NVL(MIN(insert_name), '')), '[^a-z0-9]+', ' ')) AS norm_name,
    COUNT(*)                AS card_count,
    MAX_BY(id, created_at)       AS sample_card_id,
    MAX_BY(order_id, created_at) AS sample_order_id,
    MAX_BY(card_type_id, created_at) AS sample_card_type_id,
    MAX_BY(COALESCE(front_slab_picture_url, front_picture_url), created_at) AS sample_front,
    MAX_BY(COALESCE(back_slab_picture_url,  back_picture_url),  created_at) AS sample_back,
    MAX_BY(number, created_at)   AS sample_ac,
    LISTAGG(DISTINCT status, ', ') WITHIN GROUP (ORDER BY status) AS card_statuses,
    CASE WHEN COUNT(*) <= 10 THEN LISTAGG(number::text, ', ') WITHIN GROUP (ORDER BY number) END AS all_8ac
  FROM base
  GROUP BY UPPER(TRIM(set_name)), subset_id
),
set_tokens AS (
  SELECT DISTINCT s.k_set, t.value::string AS tok
  FROM (SELECT DISTINCT k_set FROM subs) s,
       LATERAL SPLIT_TO_TABLE(TRIM(REGEXP_REPLACE(LOWER(s.k_set), '[^a-z0-9]+', ' ')), ' ') t
  WHERE t.value <> ''
),
ins_tokens AS (
  SELECT
    s.k_set,
    s.subset_id,
    t.index AS idx,
    REGEXP_REPLACE(
      CASE t.value::string
        WHEN 'sig'       THEN 'signatures'
        WHEN 'sigs'      THEN 'signatures'
        WHEN 'signature' THEN 'signatures'
        WHEN 'auto'      THEN 'autographs'
        WHEN 'autos'     THEN 'autographs'
        WHEN 'autograph' THEN 'autographs'
        WHEN 'mem'       THEN 'memorabilia'
        WHEN 'memo'      THEN 'memorabilia'
        ELSE t.value::string
      END, 's$', '') AS tok
  FROM subs s,
       LATERAL SPLIT_TO_TABLE(s.norm_name, ' ') t
  WHERE t.value <> ''
),
keys AS (
  SELECT it.k_set, it.subset_id,
         LISTAGG(it.tok, ' ') WITHIN GROUP (ORDER BY it.idx) AS match_key
  FROM ins_tokens it
  LEFT JOIN set_tokens st
         ON st.k_set = it.k_set
        AND REGEXP_REPLACE(st.tok, 's$', '') = it.tok
  WHERE st.tok IS NULL
  GROUP BY it.k_set, it.subset_id
),
grp AS (
  SELECT s.*,
         COALESCE(NULLIF(k.match_key, ''), s.norm_name)
           || ' #' || NVL(UPPER(REGEXP_REPLACE(ii0.insert_code, '[^A-Za-z0-9]', '')), 'NOCODE') AS match_key   -- name + Insert ID must both match
  FROM subs s
  LEFT JOIN ins_info ii0 ON ii0.subset_id = s.subset_id
  LEFT JOIN keys k ON k.k_set = s.k_set AND k.subset_id = s.subset_id
),
dups AS (
  SELECT k_set, match_key, COUNT(*) AS variants, SUM(card_count) AS group_cards
  FROM grp
  GROUP BY k_set, match_key
  HAVING (COUNT(*) > 1 [[OR LOWER({{include_all}}) = 'yes']])   -- include_all = yes: list everything (manual merge picker)
    [[AND MAX(CASE WHEN LOWER(insert_name) ILIKE '%' || REPLACE(TRIM(LOWER({{insert_contains}})), ' ', '%') || '%' THEN 1 ELSE 0 END) = 1]]
)
SELECT
  'https://admin.arenaclub.com/orders/' || g.sample_order_id || '/cards/' || g.sample_card_id AS "CARD_URL",
  'https://admin.arenaclub.com/find-merge?subset=' || g.subset_id AS "FIND_MERGE_URL",   -- admin Find Merge page for this insert
  si.set_code                               AS "SET_ID",
  g.sample_front AS "SAMPLE_FRONT_URL",
  g.sample_back  AS "SAMPLE_BACK_URL",
  g.sport                                   AS "CATEGORY",
  g.set_name                                AS "SET_NAME",
  g.label_set_name                          AS "LABEL_SET_NAME",
  g.set_id                                  AS "SET_UUID",
  g.insert_name                             AS "INSERT_NAME",
  ii.insert_code AS "INSERT_ID",
  g.subset_id   AS "INSERT_UUID",
  ii.note       AS "NOTE",
  g.card_count                              AS "CARD_COUNT",
  g.card_statuses AS "CARD_STATUSES",
  d.variants                                AS "VARIANTS",
  d.group_cards                             AS "GROUP_CARDS",
  g.match_key                               AS "MATCH_KEY",
  g.k_set || '|' || g.match_key             AS "GROUP_KEY",
  g.all_8ac AS "ALL_8AC",
  g.sample_ac                               AS "SAMPLE_8AC",
  g.sample_card_type_id                     AS "SAMPLE_CARD_TYPE_ID"
FROM grp g
JOIN dups d ON d.k_set = g.k_set AND d.match_key = g.match_key
LEFT JOIN set_info si ON si.set_id = g.set_id
LEFT JOIN ins_info ii ON ii.subset_id = g.subset_id
ORDER BY "GROUP_CARDS" DESC, "GROUP_KEY", "CARD_COUNT" DESC
LIMIT 1048575;
