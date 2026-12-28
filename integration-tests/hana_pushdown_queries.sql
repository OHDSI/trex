-- Reads of the seeded HANA tables (fixtures/hana_pushdown_seed.sql) that the HANA pushdown must
-- push down: test_hana_pushdown.py runs each with TREX_HANA_PUSHDOWN=off and strict and compares.
-- Each query follows a `-- name: <id>` line; `ordered` after the id means its ORDER BY fixes the
-- row order (otherwise rows are compared as a multiset). Only constructs the translator verifies
-- (sqlrender-rs fixtures/duckdb_to_hana/probes.jsonl, "agrees"), and only three-part names.

-- name: select-star ordered
SELECT * FROM h.TREX_TEST_PD.nums ORDER BY id NULLS LAST;

-- name: select-columns-alias-decimal ordered
SELECT n.id, n.d AS amount FROM h.TREX_TEST_PD.nums AS n ORDER BY n.id NULLS LAST;

-- name: select-date-timestamp-text ordered
SELECT id, d, ts FROM h.TREX_TEST_PD.events ORDER BY id NULLS LAST;

-- name: decimal-as-double ordered
SELECT id, x FROM h.TREX_TEST_PD.decs ORDER BY id NULLS LAST;

-- name: old-dates ordered
SELECT id, d FROM h.TREX_TEST_PD.old_dates ORDER BY id NULLS LAST;

-- name: empty-result
SELECT * FROM h.TREX_TEST_PD.empty_t;

-- name: empty-result-where
SELECT id, i FROM h.TREX_TEST_PD.nums WHERE i = 999;

-- name: where-int-eq ordered
SELECT id FROM h.TREX_TEST_PD.nums WHERE i = 7 ORDER BY id NULLS LAST;

-- name: where-and-or-not ordered
SELECT id FROM h.TREX_TEST_PD.nums WHERE NOT (i = 7) OR b IS NULL ORDER BY id NULLS LAST;

-- name: where-in-is-not-null
SELECT id, b FROM h.TREX_TEST_PD.nums WHERE i IN (2, 7) AND b IS NOT NULL;

-- name: where-double-vs-decimal-col
SELECT id FROM h.TREX_TEST_PD.nums WHERE f > d;

-- name: str-eq-literal
SELECT id FROM h.TREX_TEST_PD.texts WHERE s = 'apple';

-- name: str-col-vs-col
SELECT id FROM h.TREX_TEST_PD.texts WHERE s = s2 OR s2 IS NULL OR s IS NULL;

-- name: str-col-eq-col
SELECT id FROM h.TREX_TEST_PD.texts WHERE s = s2;

-- name: like-percent ordered
SELECT id, s FROM h.TREX_TEST_PD.texts WHERE s LIKE '%e%' ORDER BY id NULLS LAST;

-- name: identifier-case
SELECT id, val FROM h.TREX_TEST_PD.mixed WHERE val = 'a';

-- name: cast-int-to-varchar ordered
SELECT id, CAST(i AS VARCHAR) AS i_text FROM h.TREX_TEST_PD.nums ORDER BY id NULLS LAST;

-- name: cast-date-to-varchar ordered
SELECT id, CAST(CAST(d AS DATE) AS VARCHAR) AS d_text FROM h.TREX_TEST_PD.events ORDER BY id NULLS LAST;

-- name: division-as-double ordered
SELECT id, i / 2 AS half FROM h.TREX_TEST_PD.nums ORDER BY id NULLS LAST;

-- name: aggregates
SELECT count(*), count(i), count(DISTINCT i), sum(i), avg(i), min(i), max(i), sum(b) FROM h.TREX_TEST_PD.nums;

-- name: min-max-int-of-texts
SELECT min(id), max(id) FROM h.TREX_TEST_PD.texts;

-- name: min-max-date-timestamp
SELECT min(d), max(ts) FROM h.TREX_TEST_PD.events;

-- name: group-by-having ordered
SELECT gender_concept_id, count(*) AS n, sum(year_of_birth) AS years FROM h.TREX_TEST_PD.persons GROUP BY gender_concept_id HAVING count(*) >= 1 ORDER BY gender_concept_id NULLS LAST;

-- name: with-query ordered
WITH x AS (SELECT id, i FROM h.TREX_TEST_PD.nums WHERE i IS NOT NULL) SELECT * FROM x WHERE i = 7 ORDER BY id NULLS LAST;

-- name: inner-join ordered
SELECT p.name, e.id FROM h.TREX_TEST_PD.persons AS p INNER JOIN h.TREX_TEST_PD.events AS e ON p.person_id = e.person_id ORDER BY e.id NULLS LAST;

-- name: left-join ordered
SELECT p.person_id, e.id, e.d FROM h.TREX_TEST_PD.persons AS p LEFT JOIN h.TREX_TEST_PD.events AS e ON p.person_id = e.person_id ORDER BY p.person_id NULLS LAST, e.id NULLS LAST;

-- name: exists ordered
SELECT p.person_id FROM h.TREX_TEST_PD.persons AS p WHERE EXISTS (SELECT e.id FROM h.TREX_TEST_PD.events AS e WHERE e.person_id = p.person_id) ORDER BY p.person_id NULLS LAST;

-- name: in-subquery
SELECT person_id FROM h.TREX_TEST_PD.persons WHERE person_id IN (SELECT person_id FROM h.TREX_TEST_PD.events);

-- name: cdm-join-aggregate ordered
SELECT p.gender_concept_id, count(*) AS condition_count, count(DISTINCT p.person_id) AS person_count, min(co.condition_start_date) AS first_condition, avg(p.year_of_birth) AS mean_birth_year FROM h.TREX_TEST_PD_CDM.person AS p INNER JOIN h.TREX_TEST_PD_CDM.observation_period AS op ON op.person_id = p.person_id INNER JOIN h.TREX_TEST_PD_CDM.condition_occurrence AS co ON co.person_id = p.person_id WHERE co.condition_start_date >= op.observation_period_start_date AND co.condition_start_date <= op.observation_period_end_date GROUP BY p.gender_concept_id HAVING count(*) > 0 ORDER BY p.gender_concept_id NULLS LAST;

-- name: cdm-left-join-count ordered
SELECT p.person_id, count(co.condition_occurrence_id) AS conditions FROM h.TREX_TEST_PD_CDM.person AS p LEFT JOIN h.TREX_TEST_PD_CDM.condition_occurrence AS co ON co.person_id = p.person_id GROUP BY p.person_id ORDER BY p.person_id NULLS LAST;

-- name: cdm-in-subquery ordered
SELECT p.person_id, p.year_of_birth FROM h.TREX_TEST_PD_CDM.person AS p WHERE p.person_id IN (SELECT co.person_id FROM h.TREX_TEST_PD_CDM.condition_occurrence AS co WHERE co.condition_concept_id = 201826) ORDER BY p.person_id NULLS LAST;

-- condition_occurrence_id is unique in the fixture (hana_pushdown_seed.sql), so ordering by it alone is total: in the
-- running sum's window and in the final ORDER BY.
-- name: cdm-window-partition ordered
SELECT co.condition_occurrence_id, co.person_id, count(*) OVER (PARTITION BY co.person_id) AS conditions, rank() OVER (PARTITION BY co.person_id ORDER BY co.condition_start_date) AS condition_rank, sum(co.condition_concept_id) OVER (PARTITION BY co.person_id ORDER BY co.condition_occurrence_id) AS running_concepts FROM h.TREX_TEST_PD_CDM.condition_occurrence AS co ORDER BY co.condition_occurrence_id NULLS LAST;

-- name: cdm-subquery-in-from ordered
SELECT g.gender_concept_id, g.persons FROM (SELECT p.gender_concept_id, count(*) AS persons FROM h.TREX_TEST_PD_CDM.person AS p GROUP BY p.gender_concept_id) AS g WHERE g.persons >= 1 ORDER BY g.gender_concept_id NULLS LAST;

-- name: cdm-limit-total-order ordered
SELECT co.condition_occurrence_id, co.person_id, co.condition_start_date FROM h.TREX_TEST_PD_CDM.condition_occurrence AS co ORDER BY co.condition_occurrence_id DESC, co.person_id, co.condition_start_date LIMIT 3;

-- name: order-by-null-key-desc ordered
SELECT person_id, year_of_birth FROM h.TREX_TEST_PD.persons ORDER BY year_of_birth DESC, person_id;

-- name: order-by-null-key-asc ordered
SELECT person_id, year_of_birth FROM h.TREX_TEST_PD.persons ORDER BY year_of_birth, person_id;
