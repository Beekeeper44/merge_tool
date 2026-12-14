/*======================================================================
  DUPLICATE PLAYERS (card types = the player card) — merge candidates
  Snowflake APP_PROD. One row per card type VARIANT (card_type_id); rows
  sharing GROUP_KEY are the same player card entered more than once.

  Two card types match when, in the same set, they have the same:
    - PLAYER  first AND last name (whole name; case, extra spaces and dots
              ignored: "A.J. Brown" = "AJ Brown", "Chipper  Jones" = "Chipper Jones";
              suffixes count: "Ken Griffey Jr." <> "Ken Griffey Sr.")
    - INSERT  (case, spaces and punctuation ignored; blank = "base")
    - CARD #  EXACT (set_number, e.g. 125 / US189 / SV110; only case and a
              leading # are ignored: "#125" = "125", but "125a" <> "125").
              Card types with no card # are never matched.
  Pokemon / TCG: 1st Edition, Shadowless, Full Art and Rarity (e.g. Secret Rare)
  must also match — "Charizard #4 1st Edition" <> "Charizard #4 Unlimited".
  Parallels are not part of a card type, so they are not compared here
  (see the parallels query).
  Built from admin.cards, so only card types with at least one card show.

  {{include_all}} (Text, optional): 'yes' lists every item, not just duplicates —
  used by the super-admin manual merge picker.
  {{insert_id}} (Text, optional): partial Insert ID code (e.g. MEGen, OBFen).
  Filters (all optional, Text):
    {{category}}      sport, partial (Football)
    {{sets}}          exact set names, comma-separated
    {{set_contains}}  partial set name (prizm)
    {{player_name}}   partial player name
    {{set_id}}        partial Set ID code (FB PP 2026)
    {{insert_contains}} partial insert name
  ======================================================================*/
WITH set_info AS (   -- admin sets table: Set ID code (e.g. "BB C 1992") — one row per set
  SELECT id AS set_id, set_id AS set_code
  FROM APP_PROD.ADMIN.SETS
  WHERE NOT COALESCE(_SNOWFLAKE_DELETED, FALSE)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY _SNOWFLAKE_UPDATED_AT DESC NULLS LAST) = 1
),
ins_info AS (       -- admin inserts table: Insert ID code (e.g. "MEGen")
  SELECT o:ID::string AS subset_id,
         COALESCE(o:SUBSET_ID, o:INSERT_ID, o:CODE)::string AS insert_code
  FROM (SELECT OBJECT_CONSTRUCT(*) AS o FROM APP_PROD.ADMIN.SUBSETS
        WHERE NOT COALESCE(_SNOWFLAKE_DELETED, FALSE))
  QUALIFY ROW_NUMBER() OVER (PARTITION BY o:ID::string ORDER BY o:_SNOWFLAKE_UPDATED_AT::string DESC NULLS LAST) = 1   -- one row per insert
),
base AS (
  SELECT
    c.id, c.number, c.order_id, c.created_at, c.status, c.card_type_id,
    c.front_slab_picture_url, c.back_slab_picture_url, c.front_picture_url, c.back_picture_url,
    c.sport, c.set_id, c.set_name, c.label_set_name, c.subset_id, c."INSERT" AS insert_name,
    c.player_name, c.set_number::text AS set_number,
    c.edition, c.rarity, c.holo, c.is_full_art
  FROM APP_PROD.ADMIN.CARDS c
  WHERE NOT COALESCE(c._SNOWFLAKE_DELETED, FALSE)
    AND c.card_type_id IS NOT NULL
    AND COALESCE(c.status, '') <> 'archived'   -- never count archived cards
    AND NULLIF(TRIM(c.player_name), '') IS NOT NULL
    AND NULLIF(LTRIM(TRIM(c.set_number::text), '#'), '') IS NOT NULL   -- card # required
    [[AND LOWER(c.sport) ILIKE '%' || LOWER({{category}}) || '%']]
    [[AND LOWER(TRIM(c.set_name)) IN (
          SELECT LOWER(TRIM(s.value)) FROM TABLE(SPLIT_TO_TABLE({{sets}}, ',')) s)]]
    [[AND LOWER(c.set_name)    ILIKE '%' || REPLACE(TRIM(LOWER({{set_contains}})), ' ', '%') || '%']]
    [[AND LOWER(c.player_name) ILIKE '%' || REPLACE(TRIM(LOWER({{player_name}})), ' ', '%')  || '%']]
    [[AND c.set_id IN (SELECT id FROM APP_PROD.ADMIN.SETS WHERE set_id ILIKE '%' || REPLACE(TRIM({{set_id}}), ' ', '%') || '%')]]
    [[AND c.subset_id IN (SELECT o:ID::string FROM (SELECT OBJECT_CONSTRUCT(*) AS o FROM APP_PROD.ADMIN.SUBSETS)
                          WHERE COALESCE(o:SUBSET_ID, o:INSERT_ID, o:CODE)::string ILIKE '%' || {{insert_id}} || '%')]]   -- Insert ID code (e.g. MEGen)
    [[AND LOWER(c."INSERT") ILIKE '%' || REPLACE(TRIM(LOWER({{insert_contains}})), ' ', '%') || '%']]
),
ct AS (              -- one row per card_type_id
  SELECT
    card_type_id,
    MIN(sport)        AS sport,
    MIN(set_name)     AS set_name,
    MIN(set_id)       AS set_id,
    MIN(label_set_name) AS label_set_name,
    MIN(subset_id)    AS subset_id,
    MIN(insert_name)  AS insert_name,
    MIN(player_name)  AS player_name,
    MIN(set_number)   AS set_number,
    MIN(edition)                                   AS edition,
    MIN(rarity)                                    AS rarity,
    MIN(holo)                                      AS holo,
    BOOLOR_AGG(COALESCE(is_full_art, FALSE))       AS full_art,
    BOOLOR_AGG(CONCAT_WS(' ', edition, holo, rarity, insert_name) ILIKE '%shadowless%') AS shadowless,
    COUNT(*)          AS card_count,
    MAX_BY(id, created_at)       AS sample_card_id,
    MAX_BY(order_id, created_at) AS sample_order_id,
    MAX_BY(COALESCE(front_slab_picture_url, front_picture_url), created_at) AS sample_front,
    MAX_BY(COALESCE(back_slab_picture_url,  back_picture_url),  created_at) AS sample_back,
    MAX_BY(number, created_at)   AS sample_ac,
    LISTAGG(DISTINCT status, ', ') WITHIN GROUP (ORDER BY status) AS card_statuses,
    CASE WHEN COUNT(*) <= 10 THEN LISTAGG(number::text, ', ') WITHIN GROUP (ORDER BY number) END AS all_8ac,
    UPPER(TRIM(NVL(MIN(set_name), '')))                                        AS k_set,
    TRIM(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(NVL(MIN(player_name), '')), '[.\']', ''), '[^a-z0-9]+', ' ')) AS k_player,   -- first + last name
    COALESCE(NULLIF(REGEXP_REPLACE(LOWER(NVL(MIN(insert_name), '')), '[^a-z0-9]', ''), ''), 'base') AS k_insert,
    UPPER(TRIM(LTRIM(TRIM(NVL(MIN(set_number), '')), '#')))                       AS k_num        -- exact card #
  FROM base
  GROUP BY card_type_id
),
grp AS (
  SELECT *, k_player || ' · ' || k_insert || ' · #' || k_num
    || ' · ' || LOWER(NVL(edition, '')) || IFF(shadowless, ' shadowless', '') || IFF(full_art, ' full art', '') || ' ' || LOWER(NVL(rarity, '')) AS match_key   -- TCG attributes must match too
  FROM ct
),
ct_note AS (        -- admin note per player / card type (e.g. "Charizard ex")
  SELECT o:ID::string AS card_type_id, NULLIF(TRIM(COALESCE(o:NOTE, o:NOTES)::string), '') AS note
  FROM (SELECT OBJECT_CONSTRUCT(*) AS o FROM APP_PROD.ADMIN.CARD_TYPES WHERE NOT COALESCE(_SNOWFLAKE_DELETED, FALSE)
                  AND id IN (SELECT card_type_id FROM grp))   -- only the card types listed
  QUALIFY ROW_NUMBER() OVER (PARTITION BY o:ID::string ORDER BY o:_SNOWFLAKE_UPDATED_AT::string DESC NULLS LAST) = 1
),
dups AS (
  SELECT k_set, match_key, COUNT(*) AS variants, SUM(card_count) AS group_cards
  FROM grp
  GROUP BY k_set, match_key
  HAVING (COUNT(*) > 1 [[OR LOWER({{include_all}}) = 'yes']])   -- include_all = yes: list everything (manual merge picker)
)
SELECT
  'https://admin.arenaclub.com/orders/' || g.sample_order_id || '/cards/' || g.sample_card_id AS "CARD_URL",
  'https://admin.arenaclub.com/find-merge?cardType=' || g.card_type_id AS "FIND_MERGE_URL",   -- admin Find Merge page for this player
  si.set_code                     AS "SET_ID",
  g.sample_front AS "SAMPLE_FRONT_URL",
  g.sample_back  AS "SAMPLE_BACK_URL",
  g.sport                         AS "CATEGORY",
  g.set_name                      AS "SET_NAME",
  g.label_set_name                          AS "LABEL_SET_NAME",
  g.set_id                        AS "SET_UUID",
  g.insert_name                   AS "INSERT_NAME",
  ii.insert_code AS "INSERT_ID",
  g.subset_id   AS "INSERT_UUID",
  cn.note       AS "NOTE",
  g.player_name                   AS "PLAYER_NAME",
  g.set_number                    AS "SET_NUMBER",
  g.edition    AS "EDITION",
  g.shadowless AS "SHADOWLESS",
  g.full_art   AS "FULL_ART",
  g.rarity     AS "RARITY",
  g.holo       AS "HOLO",
  g.card_type_id                  AS "CARD_TYPE_ID",
  g.card_count                    AS "CARD_COUNT",
  g.card_statuses AS "CARD_STATUSES",
  d.variants                      AS "VARIANTS",
  d.group_cards                   AS "GROUP_CARDS",
  g.match_key                     AS "MATCH_KEY",
  g.k_set || '|' || g.match_key   AS "GROUP_KEY",
  g.all_8ac AS "ALL_8AC",
  g.sample_ac                     AS "SAMPLE_8AC"
FROM grp g
JOIN dups d ON d.k_set = g.k_set AND d.match_key = g.match_key
LEFT JOIN set_info si ON si.set_id = g.set_id
LEFT JOIN ins_info ii ON ii.subset_id = g.subset_id
LEFT JOIN ct_note cn ON cn.card_type_id = g.card_type_id
ORDER BY "GROUP_CARDS" DESC, "GROUP_KEY", "CARD_COUNT" DESC
LIMIT 1048575;
