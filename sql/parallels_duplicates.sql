/*======================================================================
  DUPLICATE PARALLELS — built from APP_PROD.ADMIN.PARALLELS (the same
  records admin's Find Merge Parallel page shows). Snowflake APP_PROD.

  ONE ROW PER PARALLEL RECORD. A parallel belongs to a SET + INSERT
  (setId + subSetId) and is shared by every player card in that insert,
  so the same PARALLEL_ID is never a duplicate of itself.

  Duplicate = 2+ DIFFERENT parallel records in the SAME set + insert with
    - the same NAME  (only case, extra spaces and punctuation ignored:
                      "Purple Shock" = "purple shock", but "Gold" <> "Golds")
    - the same TOTAL ("Gold /10" = "Gold /10"; "/10" <> "/25" <> no total)
  Parallels already merged into another (merger set) are left out.
  Parallels with 0 cards are included (easy merges). Archived cards are not counted.
  Pokemon / TCG attributes (edition, rarity, full art) come from the cards
  on each parallel and are shown so the app can block mismatches.

  {{include_all}} (Text, optional): 'yes' lists every parallel, not just duplicates
  (super-admin manual merge picker).
  {{insert_id}} (Text, optional): partial Insert ID code (e.g. MEGen, OBFen).
  Filters (all optional, Text):
    {{category}}          sport, partial (football, pokemon)
    {{sets}}              exact set names, comma-separated
    {{set_contains}}      partial set name (optic)
    {{set_id}}            partial Set ID code (FB PDOP 2020)
    {{insert_contains}}   partial insert name (rated rookie)
    {{player_name}}       only parallels used by this player's cards
    {{parallel_contains}} partial parallel name (pink)
  ======================================================================*/
WITH sets_t AS (     -- admin sets: name, sport, Set ID code — one row per set
  SELECT id AS set_uuid, name AS set_name, sport, set_id AS set_code
  FROM APP_PROD.ADMIN.SETS
  WHERE NOT COALESCE(_SNOWFLAKE_DELETED, FALSE)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY _SNOWFLAKE_UPDATED_AT DESC NULLS LAST) = 1
),
ins_info AS (        -- admin inserts: name + Insert ID code (e.g. "MEGen") — one row per insert
  SELECT o:ID::string AS subset_id,
         o:NAME::string AS insert_name,
         COALESCE(o:SUBSET_ID, o:INSERT_ID, o:CODE)::string AS insert_code
  FROM (SELECT OBJECT_CONSTRUCT(*) AS o FROM APP_PROD.ADMIN.SUBSETS
        WHERE NOT COALESCE(_SNOWFLAKE_DELETED, FALSE))
  QUALIFY ROW_NUMBER() OVER (PARTITION BY o:ID::string ORDER BY o:_SNOWFLAKE_UPDATED_AT::string DESC NULLS LAST) = 1
),
par_t AS (           -- admin parallels — one row per parallel, merged-away ones removed
  SELECT
    o:ID::string                                   AS parallel_id,
    o:SET_ID::string                               AS set_uuid,
    COALESCE(o:SUB_SET_ID, o:SUBSET_ID)::string    AS subset_id,
    o:NAME::string                                 AS parallel_name,
    o:LABEL_NAME::string                           AS parallel_label_name,
    TRY_TO_NUMBER(o:TOTAL::string)                 AS parallel_total,
    o:HOLO::string                                 AS holo,
    NULLIF(TRIM(COALESCE(o:NOTE, o:NOTES)::string), '') AS note,   -- admin note
    o:FRONT_PICTURE_URL::string                    AS par_front,
    o:BACK_PICTURE_URL::string                     AS par_back,
    o:IS_VERIFIED::boolean                         AS verified,
    o:IS_USER_CREATED::boolean                     AS user_created,
    TRY_TO_TIMESTAMP(o:CREATED_AT::string)         AS parallel_created_at
  FROM (SELECT o FROM (SELECT OBJECT_CONSTRUCT(*) AS o FROM APP_PROD.ADMIN.PARALLELS
                       WHERE NOT COALESCE(_SNOWFLAKE_DELETED, FALSE))
        QUALIFY ROW_NUMBER() OVER (PARTITION BY o:ID::string ORDER BY o:_SNOWFLAKE_UPDATED_AT::string DESC NULLS LAST) = 1)
  WHERE o:MERGER_ID IS NULL                                   -- already merged into another parallel
    AND LOWER(COALESCE(o:STATUS::string, '')) <> 'archived'   -- merged away in admin (duplicate is archived)
),
cards_agg AS (       -- cards on each parallel (non-archived)
  SELECT
    c.parallel_id,
    COUNT(*)                                       AS card_count,
    COUNT(DISTINCT c.card_type_id)                 AS card_types_using,
    MAX_BY(c.id, c.created_at)                     AS sample_card_id,
    MAX_BY(c.order_id, c.created_at)               AS sample_order_id,
    MAX_BY(c.card_type_id, c.created_at)           AS card_type_id,
    MAX_BY(c.player_name, c.created_at)            AS player_name,
    MAX_BY(c.number, c.created_at)                 AS sample_ac,
    MAX_BY(COALESCE(c.front_slab_picture_url, c.front_picture_url), c.created_at) AS card_front,
    MAX_BY(COALESCE(c.back_slab_picture_url,  c.back_picture_url),  c.created_at) AS card_back,
    MIN(c.label_set_name)                          AS label_set_name,
    MIN(c.edition)                                 AS edition,
    MIN(c.rarity)                                  AS rarity,
    BOOLOR_AGG(COALESCE(c.is_full_art, FALSE))     AS full_art,
    BOOLOR_AGG(CONCAT_WS(' ', c.edition, c.holo, c.rarity, c."INSERT", c.parallel_name) ILIKE '%shadowless%') AS shadowless,
    LISTAGG(DISTINCT c.status, ', ') WITHIN GROUP (ORDER BY c.status) AS card_statuses,
    CASE WHEN COUNT(*) <= 10 THEN LISTAGG(c.number::text, ', ') WITHIN GROUP (ORDER BY c.number) END AS all_8ac
  FROM APP_PROD.ADMIN.CARDS c
  WHERE NOT COALESCE(c._SNOWFLAKE_DELETED, FALSE)
    AND COALESCE(c.status, '') <> 'archived'
    AND c.parallel_id IN (SELECT parallel_id FROM par_t)
  GROUP BY c.parallel_id
),
pars AS (
  SELECT
    p.*,
    s.set_name, s.sport, s.set_code,
    ii.insert_name, ii.insert_code,
    COALESCE(ca.card_count, 0)                     AS card_count,
    COALESCE(ca.card_types_using, 0)               AS card_types_using,
    ca.sample_card_id, ca.sample_order_id, ca.card_type_id, ca.player_name, ca.sample_ac,
    COALESCE(ca.card_front, p.par_front)           AS sample_front,   -- a real card photo first, the parallel's own photo as backup
    COALESCE(ca.card_back,  p.par_back)            AS sample_back,
    ca.label_set_name, ca.edition, ca.rarity, ca.full_art, ca.shadowless, ca.card_statuses, ca.all_8ac,
    p.set_uuid || '|' || NVL(p.subset_id, 'no-insert') AS scope_id,
    TRIM(REGEXP_REPLACE(LOWER(NVL(p.parallel_name, '')), '[^a-z0-9]+', ' '))
      || ' /' || NVL(p.parallel_total::text, 'none') AS match_key   -- exact name + exact total
  FROM par_t p
  LEFT JOIN sets_t    s  ON s.set_uuid = p.set_uuid
  LEFT JOIN ins_info  ii ON ii.subset_id = p.subset_id
  LEFT JOIN cards_agg ca ON ca.parallel_id = p.parallel_id
  WHERE 1 = 1
    [[AND REPLACE(LOWER(s.sport), '_', ' ') ILIKE '%' || REPLACE(LOWER({{category}}), '_', ' ') || '%']]
    [[AND LOWER(TRIM(s.set_name)) IN (
          SELECT LOWER(TRIM(x.value)) FROM TABLE(SPLIT_TO_TABLE({{sets}}, ',')) x)]]
    [[AND LOWER(s.set_name)    ILIKE '%' || REPLACE(TRIM(LOWER({{set_contains}})), ' ', '%')    || '%']]
    [[AND s.set_code           ILIKE '%' || REPLACE(TRIM({{set_id}}), ' ', '%') || '%']]
    [[AND LOWER(ii.insert_name) ILIKE '%' || REPLACE(TRIM(LOWER({{insert_contains}})), ' ', '%') || '%']]
    [[AND ii.insert_code ILIKE '%' || {{insert_id}} || '%']]   -- Insert ID code (e.g. MEGen)
    [[AND p.parallel_id IN (SELECT parallel_id FROM APP_PROD.ADMIN.CARDS
                            WHERE NOT COALESCE(_SNOWFLAKE_DELETED, FALSE)
                              AND LOWER(player_name) ILIKE '%' || REPLACE(TRIM(LOWER({{player_name}})), ' ', '%') || '%')]]
),
dups AS (
  SELECT scope_id, match_key, COUNT(DISTINCT parallel_id) AS variants, SUM(card_count) AS group_cards
  FROM pars
  GROUP BY scope_id, match_key
  HAVING (COUNT(DISTINCT parallel_id) > 1 [[OR LOWER({{include_all}}) = 'yes']])   -- include_all = yes: list everything
    [[AND MAX(CASE WHEN LOWER(parallel_name) ILIKE '%' || REPLACE(TRIM(LOWER({{parallel_contains}})), ' ', '%') || '%' THEN 1 ELSE 0 END) = 1]]
)
SELECT
  CASE WHEN p.sample_card_id IS NOT NULL THEN
    'https://admin.arenaclub.com/orders/' || p.sample_order_id || '/cards/' || p.sample_card_id END AS "CARD_URL",
  'https://admin.arenaclub.com/find-merge?parallel=' || p.parallel_id AS "FIND_MERGE_URL",   -- admin Find Merge Parallel page
  p.set_code                                AS "SET_ID",
  p.sample_front                            AS "SAMPLE_FRONT_URL",
  p.sample_back                             AS "SAMPLE_BACK_URL",
  p.par_front                               AS "PAR_FRONT_URL",     -- backup image if the card photo won't load
  p.par_back                                AS "PAR_BACK_URL",
  p.sport                                   AS "CATEGORY",
  p.set_name                                AS "SET_NAME",
  p.label_set_name                          AS "LABEL_SET_NAME",
  p.set_uuid                                AS "SET_UUID",
  p.insert_name                             AS "INSERT_NAME",
  p.insert_code                             AS "INSERT_ID",
  p.subset_id                               AS "INSERT_UUID",
  p.player_name                             AS "PLAYER_NAME",
  p.parallel_name                           AS "PARALLEL_NAME",
  p.note                                    AS "NOTE",
  p.parallel_label_name                     AS "PARALLEL_LABEL_NAME",
  p.parallel_total                          AS "PARALLEL_TOTAL",
  p.edition                                 AS "EDITION",
  p.shadowless                              AS "SHADOWLESS",
  p.full_art                                AS "FULL_ART",
  p.rarity                                  AS "RARITY",
  p.holo                                    AS "HOLO",
  p.verified                                AS "VERIFIED",
  p.user_created                            AS "USER_CREATED",
  p.parallel_created_at                     AS "PARALLEL_CREATED_AT",
  p.parallel_id                             AS "PARALLEL_ID",
  p.card_count                              AS "CARD_COUNT",
  p.card_types_using                        AS "CARD_TYPES_USING",
  p.card_statuses                           AS "CARD_STATUSES",
  d.variants                                AS "VARIANTS",
  d.group_cards                             AS "GROUP_CARDS",
  p.match_key                               AS "MATCH_KEY",
  p.scope_id || '|' || p.match_key          AS "GROUP_KEY",
  p.card_type_id                            AS "CARD_TYPE_ID",
  p.sample_card_id                          AS "CARD_ID",
  p.all_8ac                                 AS "ALL_8AC",
  p.sample_ac                               AS "SAMPLE_8AC"
FROM pars p
JOIN dups d ON d.scope_id = p.scope_id AND d.match_key = p.match_key
ORDER BY "GROUP_CARDS" DESC, "GROUP_KEY", "CARD_COUNT" DESC, "PARALLEL_CREATED_AT"
LIMIT 1048575;
