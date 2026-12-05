(ns trexsql.sample
  "Patient-sampled caches. A sampled cache keeps every row of a fixed subset of
   patients (person_id % 1000 < k), so Circe runs on it unchanged and its counts
   scale back up by 1/rate. Buckets nest: a 1% cache holds the same patients as
   the first tenth of a 10% one."
  (:require [trexsql.db :as db]
            [clojure.string :as str]
            [clojure.tools.logging :as log]))

(def buckets 1000)

;; OMOP CDM tables keyed by person_id. Everything else (vocabulary, cost,
;; note_nlp, cdm_source, ...) is copied whole.
(def person-tables
  #{"person" "observation_period" "visit_occurrence" "visit_detail"
    "condition_occurrence" "drug_exposure" "procedure_occurrence"
    "device_exposure" "measurement" "observation" "death" "note" "specimen"
    "payer_plan_period" "drug_era" "dose_era" "condition_era" "episode"})

(def info-table "_trex_cache_info")

(defn sample-buckets
  "Buckets kept for `rate`, or nil when the cache is not sampled."
  [rate]
  (when (and (number? rate) (< (double rate) 1.0))
    (long (Math/round (* (double rate) buckets)))))

(defn effective-rate
  "The rate actually applied: `rate` rounded to whole buckets; 1.0 unsampled."
  [rate]
  (if-let [k (sample-buckets rate)]
    (/ (double k) buckets)
    1.0))

(defn validate-rate
  "nil if `rate` is absent or usable, else an error message."
  [rate]
  (cond
    (nil? rate) nil
    (not (number? rate)) (str "sample-rate must be a number, got: " (pr-str rate))
    (not (< 0.0 (double rate) 1.000001)) (str "sample-rate must be in (0, 1], got: " rate)
    (and (< (double rate) 1.0) (< (sample-buckets rate) 1))
    (str "sample-rate must be at least " (/ 1.0 buckets) ", got: " rate)
    :else nil))

(defn- person-table? [table-name]
  (contains? person-tables (str/lower-case (str table-name))))

(defn predicate
  "SQL condition selecting the sampled patients of `table-name`, or nil when
   the table is copied whole. Unquoted person_id so it resolves on engines
   that upper-case identifiers. Oracle and Netezza have no % operator."
  ([table-name rate] (predicate table-name rate nil))
  ([table-name rate dialect]
   (when-let [k (sample-buckets rate)]
     (when (person-table? table-name)
       (if (contains? #{"oracle" "netezza"} (str/lower-case (str dialect)))
         (format "MOD(person_id, %d) < %d" buckets k)
         (format "person_id %% %d < %d" buckets k))))))

(defn- ->double
  "db/query can hand numbers back as strings."
  [v]
  (cond (number? v) (double v)
        (and (string? v) (not (str/blank? v))) (Double/parseDouble v)
        :else nil))

(defn- info-target [cache-alias]
  (str (db/escape-identifier cache-alias "cache-alias") ".main." info-table))

(defn read-rate
  "Sample rate stored in an attached cache; 1.0 for a full or older cache."
  [db cache-alias]
  (try
    (let [row (first (db/query db (format "SELECT sample_rate FROM %s" (info-target cache-alias))))
          v (->double (get row "sample_rate"))]
      (or v 1.0))
    (catch Exception _ 1.0)))

(defn- cache-tables
  "[schema table] of every user table in the attached cache, info table aside."
  [db cache-alias]
  (->> (db/query-with-params
        db
        "SELECT table_schema, table_name FROM information_schema.tables WHERE table_catalog = ? AND table_type = 'BASE TABLE'"
        [cache-alias])
       (map (fn [r] [(get r "table_schema") (get r "table_name")]))
       (remove (fn [[_ t]] (= t info-table)))))

(defn prepare-cache!
  "Record `rate` in the attached cache before any copy. When the cache already
   holds tables built at another rate they are dropped, because the JDBC path
   resumes by skipping tables that exist and would otherwise mix the two."
  [db cache-alias rate]
  (let [rate (effective-rate rate)
        previous (read-rate db cache-alias)]
    (when (not= rate previous)
      (doseq [[schema table] (cache-tables db cache-alias)]
        (log/info (format "Dropping %s.%s.%s built at sample rate %s (now %s)"
                          cache-alias schema table previous rate))
        (db/execute! db (format "DROP TABLE IF EXISTS %s.%s.%s"
                                (db/escape-identifier cache-alias "cache-alias")
                                (db/escape-identifier schema "schema")
                                (db/escape-identifier table "table")))))
    (db/execute! db (format "CREATE OR REPLACE TABLE %s AS SELECT CAST(%s AS DOUBLE) AS sample_rate"
                            (info-target cache-alias) rate))
    rate))

(defn estimate
  "Scale a count taken on a sample back to the full population, with a 95%
   range (normal approximation; rule of three when nothing was seen)."
  [sample-count rate]
  (let [c (or (->double sample-count) 0.0)
        p (double rate)]
    (if (>= p 1.0)
      {:estimate (long c) :low (long c) :high (long c)}
      (let [est (/ c p)
            half (/ (* 1.96 (Math/sqrt (* c (- 1.0 p)))) p)]
        {:estimate (Math/round est)
         :low (Math/round (max 0.0 (- est half)))
         :high (if (zero? c)
                 (long (Math/ceil (/ 3.0 p)))
                 (Math/round (+ est half)))}))))

(defn scale
  "Point estimate of a sampled count."
  [sample-count rate]
  (:estimate (estimate sample-count rate)))

(defn proportion
  "Share `x` of `n` with a 95% Wilson range. A sample of patients is a random
   draw from each attrition step, so the share is binomial in the sample."
  [x n]
  (let [x (or (->double x) 0.0)
        n (or (->double n) 0.0)]
    (when (pos? n)
      (let [z 1.96
            f (/ x n)
            z2n (/ (* z z) n)
            denom (+ 1.0 z2n)
            centre (/ (+ f (/ z2n 2.0)) denom)
            half (/ (* z (Math/sqrt (+ (/ (* f (- 1.0 f)) n) (/ z2n (* 4.0 n)))))
                    denom)
            r4 #(/ (Math/round (* % 10000.0)) 10000.0)]
        {:fraction (r4 f)
         :low (r4 (max 0.0 (- centre half)))
         :high (r4 (min 1.0 (+ centre half)))}))))

(defn attrition-steps
  "Per inclusion rule: the patients left (scaled to the full population) and
   the share kept from the step before, starting from the entry count. Ranges
   only when the counts come from a sample."
  [entry-count cumulative rate]
  (let [sampled? (< rate 1.0)]
    (mapv (fn [prev x]
            (let [{:keys [estimate low high]} (estimate x rate)
                  share (proportion x prev)]
              (cond-> {:cumulativeCount estimate
                       :retainedFraction (:fraction share)}
                sampled? (assoc :cumulativeCountRange [low high]
                                :retainedFractionRange (when share [(:low share) (:high share)])))))
          (cons entry-count cumulative)
          cumulative)))
