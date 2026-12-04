(ns trexsql.webapi.hana-search
  "Vocabulary search for sources whose vocabulary lives in an attached HANA
   catalog: a HANA full-text search sent verbatim through
   trex_hana_catalog_query instead of being evaluated by DuckDB over the
   attached tables."
  (:require [trexsql.webapi :as webapi]
            [trexsql.core :as core]
            [trexsql.db :as db]
            [clojure.string :as str]
            [clojure.tools.logging :as log])
  (:import [org.ohdsi.vocabulary Concept]
           [java.sql Connection DriverManager ResultSet ResultSetMetaData Statement]))

(def ^:private trex-dialects #{"trexdb" "trexsql"})

(def ^:private default-fuzzy 0.8)

(defn max-rows
  "The row limit for a search's rows parameter: default 1000, at most 10000."
  [rows]
  (max 1 (try (min (Integer/parseInt (or rows "1000")) 10000)
              (catch Exception _ 1000))))

(defn parse-fuzzy
  "A HANA FUZZY threshold in (0, 1], or the default for a missing or invalid value."
  [s]
  (let [v (try (Double/parseDouble (str/trim (str s))) (catch Exception _ nil))]
    (if (and v (> v 0.0) (<= v 1.0)) v default-fuzzy)))

(defn fuzzy-env []
  (System/getenv "HANA_FTS_FUZZY"))

(defn- fuzzy-literal []
  (.toPlainString (BigDecimal/valueOf (double (parse-fuzzy (fuzzy-env))))))

(defn sql-literal [^String s]
  (str "'" (str/replace s "'" "''") "'"))

(defn- hana-identifier [^String s]
  (str "\"" (str/replace s "\"" "\"\"") "\""))

(defn- concept-id-literal [^String text]
  (when (re-matches #"[0-9]+" text)
    (try (str (Long/parseLong text)) (catch NumberFormatException _ nil))))

(def ^:private concept-columns
  (str "c.CONCEPT_ID, c.CONCEPT_NAME,"
       " COALESCE(c.STANDARD_CONCEPT,'N') AS STANDARD_CONCEPT,"
       " COALESCE(c.INVALID_REASON,'V') AS INVALID_REASON,"
       " c.CONCEPT_CODE, c.CONCEPT_CLASS_ID, c.DOMAIN_ID, c.VOCABULARY_ID,"
       " c.VALID_START_DATE, c.VALID_END_DATE"))

(def post-search-limit
  "Row cap for a POST search, which WebAPI itself answers without a limit."
  20000)

(defn- string-values [v]
  (->> (cond (string? v) [v]
             (or (sequential? v) (instance? java.util.Collection v)) (seq v)
             :else nil)
       (keep #(some-> % str str/trim not-empty))
       distinct
       seq))

(defn- in-list [column values]
  (str column " IN (" (str/join ", " (map sql-literal values)) ")"))

(defn- null-or-equal [column value null-marker]
  (if (= value null-marker)
    (str column " IS NULL")
    (str column " = " (sql-literal value))))

(defn concept-filters
  "HANA predicates on the concept alias c for a WebAPI ConceptSearch body, as
   WebAPI applies them: V for INVALID_REASON and N for STANDARD_CONCEPT mean NULL."
  [search]
  (let [field #(get search %)
        scalar #(some-> (field %) str str/trim not-empty)]
    (cond-> []
      (string-values (field "DOMAIN_ID"))
      (conj (in-list "c.DOMAIN_ID" (string-values (field "DOMAIN_ID"))))
      (string-values (field "VOCABULARY_ID"))
      (conj (in-list "c.VOCABULARY_ID" (string-values (field "VOCABULARY_ID"))))
      (string-values (field "CONCEPT_CLASS_ID"))
      (conj (in-list "c.CONCEPT_CLASS_ID" (string-values (field "CONCEPT_CLASS_ID"))))
      (scalar "INVALID_REASON")
      (conj (null-or-equal "c.INVALID_REASON" (scalar "INVALID_REASON") "V"))
      (scalar "STANDARD_CONCEPT")
      (conj (null-or-equal "c.STANDARD_CONCEPT" (scalar "STANDARD_CONCEPT") "N")))))

(defn- where-clause [filters]
  (when (seq filters)
    (str " WHERE " (str/join " AND " filters))))

(defn search-sql
  "HANA SQL ranking schema's concepts by full-text match of query against
   concept names and synonyms, best match first, keeping the concepts that
   satisfy every predicate in filters."
  ([schema query limit] (search-sql schema query limit []))
  ([schema query limit filters]
    (let [text (str/trim (or query ""))
          phrase (str/replace text "\"" "")
          table (fn [t] (str (hana-identifier schema) "." t))]
      (if (str/blank? phrase)
        (str "SELECT " concept-columns " FROM " (table "CONCEPT") " c"
             (where-clause filters)
             " ORDER BY c.CONCEPT_NAME ASC LIMIT " limit)
        (let [contains-arg (str (sql-literal (str "\"" phrase "\""))
                                ", FUZZY(" (fuzzy-literal)
                                ", 'similarCalculationMode=substringsearch')")
              id (concept-id-literal text)]
          (str "WITH ALL_MATCHES AS ("
               "SELECT CONCEPT_ID, SCORE() AS MATCH_SCORE FROM " (table "CONCEPT")
               " WHERE CONTAINS(*, " contains-arg ")"
               " UNION ALL "
               "SELECT CONCEPT_ID, SCORE() AS MATCH_SCORE FROM " (table "CONCEPT_SYNONYM")
               " WHERE CONTAINS(CONCEPT_SYNONYM_NAME, " contains-arg ")"
               (when id
                 (str " UNION ALL SELECT CONCEPT_ID, 1.0 AS MATCH_SCORE FROM " (table "CONCEPT")
                      " WHERE CONCEPT_ID = " id))
               "), MATCHED AS (SELECT CONCEPT_ID, MAX(MATCH_SCORE) AS SCORE FROM ALL_MATCHES GROUP BY CONCEPT_ID)"
               " SELECT " concept-columns
               " FROM " (table "CONCEPT") " c JOIN MATCHED m ON m.CONCEPT_ID = c.CONCEPT_ID"
               (where-clause filters)
               " ORDER BY m.SCORE DESC, c.CONCEPT_NAME ASC LIMIT " limit))))))

(defn pass-through-sql [catalog hana-sql]
  (str "SELECT * FROM trex_hana_catalog_query("
       (sql-literal catalog) ", " (sql-literal hana-sql) ")"))

(defn catalog-type-sql [catalog]
  (str "SELECT type FROM duckdb_databases() WHERE database_name = " (sql-literal catalog)))

(defn split-qualifier
  "[catalog schema] for a catalog-qualified table qualifier, else nil."
  [qualifier]
  (when qualifier
    (let [[catalog schema] (str/split qualifier #"\." 2)]
      (when-not (or (str/blank? catalog) (str/blank? schema))
        [catalog schema]))))

(defn source-info
  "Connection details and vocabulary qualifier of a WebAPI source, or nil."
  [source-key]
  (when-let [source (webapi/find-source-by-key source-key)]
    {:dialect (.getSourceDialect source)
     :url (.getSourceConnection source)
     :user (.getUsername source)
     :password (.getPassword source)
     :qualifier (webapi/get-vocab-schema source)}))

(defn open-connection ^Connection [{:keys [url user password]}]
  (if (and user password)
    (DriverManager/getConnection url user password)
    (DriverManager/getConnection url)))

(defn host-engine?
  "True when bao shares the host trex engine, whose sessions see every catalog
   attached there."
  []
  (= "true" (System/getProperty "trexsql.use.pool")))

(defn call-with-connection
  "Calls (f conn) with a connection that sees the source's attached catalogs: a
   session of the host engine when bao shares it, else the source's own JDBC
   connection. Routing a JDBC connection copies the trex server's whole catalog
   into it first, which can take minutes."
  [info f]
  (if (host-engine?)
    (db/with-request-session (core/get-database) f)
    (with-open [conn (open-connection info)]
      (f conn))))

(defn- jdbc-rows [^Connection conn ^String sql]
  (with-open [^Statement stmt (.createStatement conn)
              ^ResultSet rs (.executeQuery stmt sql)]
    (let [^ResultSetMetaData md (.getMetaData rs)
          labels (mapv #(str/lower-case (.getColumnLabel md (int %)))
                       (range 1 (inc (.getColumnCount md))))]
      (loop [rows []]
        (if (.next rs)
          (recur (conj rows (into {} (map-indexed (fn [i label] [label (.getObject rs (int (inc i)))])
                                                  labels))))
          rows)))))

(defn- engine-rows [session ^String sql]
  (mapv (fn [^java.util.Map row]
          (into {} (map (fn [[k v]] [(str/lower-case k) v])) row))
        (db/query session sql)))

(defn query-rows
  "Rows of sql as maps keyed by lower-cased column label, on a JDBC connection
   or a host engine session."
  [conn ^String sql]
  (if (instance? Connection conn)
    (jdbc-rows conn sql)
    (engine-rows conn sql)))

(defn- ->long [v]
  (cond (nil? v) nil
        (number? v) (long v)
        :else (Long/parseLong (str/trim (str v)))))

(defn- ->str [v]
  (some-> v str))

(defn- ->date ^java.util.Date [v]
  (cond (nil? v) nil
        (instance? java.time.LocalDate v) (java.sql.Date/valueOf ^java.time.LocalDate v)
        (instance? java.time.LocalDateTime v) (java.sql.Date/valueOf (.toLocalDate ^java.time.LocalDateTime v))
        (instance? java.sql.Timestamp v) (java.sql.Date/valueOf (.toLocalDate (.toLocalDateTime ^java.sql.Timestamp v)))
        (instance? java.util.Date v) v
        :else (when-let [^String day (re-find #"^\d{4}-\d{2}-\d{2}" (str/trim (str v)))]
                (java.sql.Date/valueOf day))))

(defn row->concept [row]
  (let [c (Concept.)]
    (set! (.conceptId c) (->long (get row "concept_id")))
    (set! (.conceptName c) (->str (get row "concept_name")))
    (set! (.standardConcept c) (->str (get row "standard_concept")))
    (set! (.invalidReason c) (->str (get row "invalid_reason")))
    (set! (.conceptCode c) (->str (get row "concept_code")))
    (set! (.conceptClassId c) (->str (get row "concept_class_id")))
    (set! (.domainId c) (->str (get row "domain_id")))
    (set! (.vocabularyId c) (->str (get row "vocabulary_id")))
    (set! (.validStartDate c) (->date (get row "valid_start_date")))
    (set! (.validEndDate c) (->date (get row "valid_end_date")))
    c))

(defn- hana-catalog? [conn catalog]
  (= "hana" (some-> (query-rows conn (catalog-type-sql catalog))
                    first (get "type") str str/lower-case)))

(defn- search-on-hana [conn source-key catalog schema query limit filters]
  (try
    (->> (query-rows conn (pass-through-sql catalog (search-sql schema query limit filters)))
         (mapv row->concept)
         (java.util.ArrayList.))
    (catch Exception e
      (log/warn e "HANA pass-through vocabulary search failed for source" source-key)
      nil)))

(defn- run-search [source-key query limit filters]
  (let [info (try (source-info source-key)
                  (catch Exception e
                    (log/debug e "Could not resolve source" source-key)
                    nil))
        [catalog schema] (split-qualifier (:qualifier info))]
    (if-not (and catalog
                 (contains? trex-dialects (some-> (:dialect info) str/lower-case)))
      ::not-hana
      (try
        (call-with-connection
         info
         (fn [conn]
           (if (hana-catalog? conn catalog)
             (search-on-hana conn source-key catalog schema query limit filters)
             ::not-hana)))
        (catch Exception e
          (log/warn e "Could not determine whether source" source-key "is a HANA source")
          ::not-hana)))))

(defn execute-search
  "Concepts matching query for a source whose vocabulary is in an attached HANA
   catalog, or nil when the HANA search fails. ::not-hana for any other source."
  [source-key query rows]
  (run-search source-key query (max-rows rows) []))

(defn concept-search
  "Concepts for a WebAPI ConceptSearch body (a map keyed by its JSON property
   names) on a source whose vocabulary is in an attached HANA catalog, ranked by
   HANA full-text search. nil for any other source or when the search fails."
  [source-key search]
  (let [result (run-search source-key (some-> (get search "QUERY") str) post-search-limit
                           (concept-filters search))]
    (when-not (= result ::not-hana)
      result)))
