(ns trexsql.webapi.hana-search-test
  (:require [clojure.java.io :as io]
            [clojure.test :refer [deftest is testing]]
            [trexsql.core :as core]
            [trexsql.db :as db]
            [trexsql.vocab :as vocab]
            [trexsql.webapi.hana-search :as hana-search])
  (:import [java.nio.file Files]
           [java.nio.file.attribute FileAttribute]
           [java.util ArrayList HashMap]
           [org.ohdsi.vocabulary Concept SearchProvider SearchProviderConfig]
           [org.springframework.beans.factory ObjectProvider]
           [org.springframework.core.env Environment]
           [org.trex.webapi CacheFirstSearchProvider TrexSQLSearchProvider]))

(def ^:private hana-source
  {:dialect "trexdb"
   :url "jdbc:trexdb://localhost"
   :qualifier "demo_hana__srcdb.CDM_DEMOHANA_1"})

(def ^:private hana-row
  {"concept_id" 4329847 "concept_name" "Myocardial infarction"
   "standard_concept" "S" "invalid_reason" "V" "concept_code" "22298006"
   "concept_class_id" "Clinical Finding" "domain_id" "Condition" "vocabulary_id" "SNOMED"
   "valid_start_date" (java.time.LocalDate/of 2002 1 31) "valid_end_date" (java.time.LocalDate/of 2099 12 31)})

(def ^:private hana-source-key "demo_hana")

(def ^:private fake-connection
  (reify java.sql.Connection
    (close [_])))

(defn- names [result]
  (mapv #(.conceptName ^Concept %) result))

(defn- env-with-cache-path [path]
  (reify Environment
    (^String getProperty [_ ^String _key ^String _default] path)))

(defn- database-provider []
  (let [c (Concept.)]
    (set! (.conceptName c) "from-database")
    (reify SearchProvider
      (supports [_ _] true)
      (getPriority [_] Integer/MAX_VALUE)
      (executeSearch [_ _ _ _] (ArrayList. [c])))))

(defn- cache-dir
  "A cache directory, holding a cache file for demo_hana when with-cache? is true."
  [with-cache?]
  (let [dir (.toFile (Files/createTempDirectory "trex-cache" (make-array FileAttribute 0)))]
    (when with-cache?
      (spit (io/file dir "demo_hana.db") ""))
    (str dir)))

(defn- search-chain
  "Runs a search through the provider chain WebAPI uses for the source demo_hana."
  [cache-path query rows]
  (let [cache (TrexSQLSearchProvider. (env-with-cache-path cache-path))
        all (atom [])
        p (CacheFirstSearchProvider. cache (reify ObjectProvider
                                             (stream [_] (.stream ^java.util.Collection @all))))]
    (reset! all [p (database-provider)])
    (vec (.executeSearch p (SearchProviderConfig. "demo_hana" "v5") query rows))))

(defn- fake-query-rows
  "Answers the catalog-type check with catalog-type and any other query with
   search-rows (or its result when it is a function), recording each SQL text."
  [catalog-type sqls search-rows]
  (fn [_conn sql]
    (swap! sqls conj sql)
    (if (.startsWith ^String sql "SELECT type FROM duckdb_databases()")
      [{"type" catalog-type}]
      (if (fn? search-rows) (search-rows) search-rows))))

(defmacro ^:private with-source [source query-rows & body]
  `(with-redefs [hana-search/source-info (constantly ~source)
                 hana-search/open-connection (constantly fake-connection)
                 hana-search/query-rows ~query-rows
                 hana-search/fuzzy-env (constantly nil)]
     ~@body))

(def ^:private columns
  (str "c.CONCEPT_ID, c.CONCEPT_NAME, COALESCE(c.STANDARD_CONCEPT,'N') AS STANDARD_CONCEPT,"
       " COALESCE(c.INVALID_REASON,'V') AS INVALID_REASON, c.CONCEPT_CODE,"
       " c.CONCEPT_CLASS_ID, c.DOMAIN_ID, c.VOCABULARY_ID, c.VALID_START_DATE, c.VALID_END_DATE"))

(deftest search-sql
  (with-redefs [hana-search/fuzzy-env (constantly nil)]
    (testing "a multi-word query is one phrase with its quotes removed and escaped"
      (is (= (str "WITH ALL_MATCHES AS ("
                  "SELECT CONCEPT_ID, SCORE() AS MATCH_SCORE FROM \"CDM\".CONCEPT"
                  " WHERE CONTAINS(*, '\"o''brien x heart\"', FUZZY(0.8, 'similarCalculationMode=substringsearch'))"
                  " UNION ALL "
                  "SELECT CONCEPT_ID, SCORE() AS MATCH_SCORE FROM \"CDM\".CONCEPT_SYNONYM"
                  " WHERE CONTAINS(CONCEPT_SYNONYM_NAME, '\"o''brien x heart\"', FUZZY(0.8, 'similarCalculationMode=substringsearch'))"
                  "), MATCHED AS (SELECT CONCEPT_ID, MAX(MATCH_SCORE) AS SCORE FROM ALL_MATCHES GROUP BY CONCEPT_ID)"
                  " SELECT " columns
                  " FROM \"CDM\".CONCEPT c JOIN MATCHED m ON m.CONCEPT_ID = c.CONCEPT_ID"
                  " ORDER BY m.SCORE DESC, c.CONCEPT_NAME ASC LIMIT 25")
             (hana-search/search-sql "CDM" "  o'brien \"x\" heart " 25))))

    (testing "a digits-only query also matches CONCEPT_ID"
      (is (re-find #" UNION ALL SELECT CONCEPT_ID, 1\.0 AS MATCH_SCORE FROM \"CDM\"\.CONCEPT WHERE CONCEPT_ID = 4329847\)"
                   (hana-search/search-sql "CDM" "4329847" 10))))

    (testing "other queries do not match CONCEPT_ID"
      (is (not (re-find #"1\.0 AS MATCH_SCORE" (hana-search/search-sql "CDM" "4329847a" 10))))
      (is (not (re-find #"1\.0 AS MATCH_SCORE" (hana-search/search-sql "CDM" "99999999999999999999" 10)))))

    (testing "a blank query lists concepts by name without a text search"
      (let [expected (str "SELECT " columns " FROM \"CDM\".CONCEPT c ORDER BY c.CONCEPT_NAME ASC LIMIT 10")]
        (is (= expected (hana-search/search-sql "CDM" "" 10)))
        (is (= expected (hana-search/search-sql "CDM" "  " 10)))
        (is (= expected (hana-search/search-sql "CDM" "\"\"" 10)))
        (is (= expected (hana-search/search-sql "CDM" nil 10)))))

    (testing "the schema is a quoted HANA identifier"
      (is (re-find #"FROM \"we\"\"ird\"\.CONCEPT_SYNONYM" (hana-search/search-sql "we\"ird" "x" 10)))))

  (testing "HANA_FTS_FUZZY sets the fuzzy threshold"
    (with-redefs [hana-search/fuzzy-env (constantly "0.65")]
      (is (re-find #"FUZZY\(0\.65, " (hana-search/search-sql "CDM" "x" 10))))
    (with-redefs [hana-search/fuzzy-env (constantly "1")]
      (is (re-find #"FUZZY\(1\.0, " (hana-search/search-sql "CDM" "x" 10))))
    (with-redefs [hana-search/fuzzy-env (constantly "1.5")]
      (is (re-find #"FUZZY\(0\.8, " (hana-search/search-sql "CDM" "x" 10))))
    (with-redefs [hana-search/fuzzy-env (constantly "fuzzy")]
      (is (re-find #"FUZZY\(0\.8, " (hana-search/search-sql "CDM" "x" 10)))))

  (testing "fuzzy thresholds outside (0, 1] fall back to the default"
    (is (= 0.8 (hana-search/parse-fuzzy nil)))
    (is (= 0.8 (hana-search/parse-fuzzy "")))
    (is (= 0.8 (hana-search/parse-fuzzy "0")))
    (is (= 0.8 (hana-search/parse-fuzzy "-0.5")))
    (is (= 0.8 (hana-search/parse-fuzzy "NaN")))
    (is (= 0.5 (hana-search/parse-fuzzy " 0.5 "))))

  (testing "the HANA SQL is passed as a single string literal"
    (is (= "SELECT * FROM trex_hana_catalog_query('c''at', 'SELECT ''x''')"
           (hana-search/pass-through-sql "c'at" "SELECT 'x'"))))

  (testing "rows are parsed like the cache search: default 1000, capped at 10000"
    (is (= 1000 (hana-search/max-rows nil)))
    (is (= 1000 (hana-search/max-rows "abc")))
    (is (= 10000 (hana-search/max-rows "50000")))
    (is (= 7 (hana-search/max-rows "7")))))

(deftest hana-source-is-searched-on-hana
  (doseq [with-cache? [false true]]
    (testing (str "with a cache file: " with-cache?)
      (let [sqls (atom [])]
        (with-source hana-source (fake-query-rows "hana" sqls [hana-row])
          (with-redefs [vocab/search-vocab (fn [& _] (throw (AssertionError. "cache searched")))]
            (let [[c :as result] (search-chain (cache-dir with-cache?) "o'brien heart" "20")]
              (is (= 1 (count result)))
              (is (= 4329847 (.conceptId ^Concept c)))
              (is (= "Myocardial infarction" (.conceptName ^Concept c)))
              (is (= "S" (.standardConcept ^Concept c)))
              (is (= "V" (.invalidReason ^Concept c)))
              (is (= "22298006" (.conceptCode ^Concept c)))
              (is (= "Clinical Finding" (.conceptClassId ^Concept c)))
              (is (= "Condition" (.domainId ^Concept c)))
              (is (= "SNOMED" (.vocabularyId ^Concept c)))
              (is (= (java.sql.Date/valueOf "2002-01-31") (.validStartDate ^Concept c)))
              (is (= (java.sql.Date/valueOf "2099-12-31") (.validEndDate ^Concept c))))
            (is (= ["SELECT type FROM duckdb_databases() WHERE database_name = 'demo_hana__srcdb'"
                    (hana-search/pass-through-sql
                     "demo_hana__srcdb"
                     (hana-search/search-sql "CDM_DEMOHANA_1" "o'brien heart" 20))]
                   @sqls))))))))

(deftest host-engine-session-is-used-when-bao-shares-the-engine
  (let [sqls (atom [])
        session (Object.)
        engine-row (doto (HashMap.)
                     (.put "CONCEPT_ID" "4329847")
                     (.put "CONCEPT_NAME" "Myocardial infarction")
                     (.put "VALID_START_DATE" "2002-01-31")
                     (.put "VALID_END_DATE" "2099-12-31"))
        previous (System/getProperty "trexsql.use.pool")]
    (System/setProperty "trexsql.use.pool" "true")
    (try
      (with-redefs [hana-search/source-info (constantly hana-source)
                    hana-search/open-connection (fn [& _] (throw (AssertionError. "JDBC connection opened")))
                    hana-search/fuzzy-env (constantly nil)
                    core/get-database (constantly :host)
                    db/with-request-session (fn [host f]
                                              (is (= :host host))
                                              (f session))
                    db/query (fn [conn sql]
                               (is (identical? session conn))
                               (swap! sqls conj sql)
                               (if (.startsWith ^String sql "SELECT type FROM duckdb_databases()")
                                 (ArrayList. [(doto (HashMap.) (.put "type" "hana"))])
                                 (ArrayList. [engine-row])))]
        (let [[c :as result] (vec (hana-search/concept-search hana-source-key {"QUERY" "infarction"}))]
          (is (= 1 (count result)))
          (is (= 4329847 (.conceptId ^Concept c)))
          (is (= "Myocardial infarction" (.conceptName ^Concept c)))
          (is (= (java.sql.Date/valueOf "2002-01-31") (.validStartDate ^Concept c)))
          (is (= 2 (count @sqls)))))
      (finally
        (if previous
          (System/setProperty "trexsql.use.pool" previous)
          (System/clearProperty "trexsql.use.pool"))))))

(deftest hana-search-with-no-hits-does-not-fall-through
  (with-source hana-source (fake-query-rows "hana" (atom []) [])
    (is (= [] (search-chain (cache-dir false) "nothing" "10")))))

(deftest other-sources-use-the-cache-or-fall-through
  (let [cache-row (doto (HashMap.) (.put "concept_name" "from-cache") (.put "concept_id" "1"))]
    (with-redefs [core/get-database (constantly :db)
                  vocab/search-vocab (fn [& _] [cache-row])]
      (testing "a catalog that is not a HANA attach"
        (let [sqls (atom [])]
          (with-source hana-source (fake-query-rows "postgres" sqls [hana-row])
            (is (= ["from-cache"] (names (search-chain (cache-dir true) "aspirin" "10"))))
            (is (= ["from-database"] (names (search-chain (cache-dir false) "aspirin" "10"))))
            (is (every? #(.startsWith ^String % "SELECT type") @sqls)))))

      (doseq [[label source] [["a qualifier without a catalog part" (assoc hana-source :qualifier "cdm")]
                              ["a source not served by trex" (assoc hana-source :dialect "sql server")]
                              ["an unknown source" nil]]]
        (testing label
          (let [called (atom false)]
            (with-source source (fn [& _] (reset! called true) nil)
              (is (= ["from-cache"] (names (search-chain (cache-dir true) "aspirin" "10"))))
              (is (= ["from-database"] (names (search-chain (cache-dir false) "aspirin" "10"))))
              (is (false? @called))))))

      (testing "a source whose catalog type cannot be read"
        (with-source hana-source (fn [& _] (throw (java.sql.SQLException. "connection refused")))
          (is (= ["from-cache"] (names (search-chain (cache-dir true) "aspirin" "10")))))))))

(deftest pass-through-failure-falls-through
  (with-source hana-source
    (fake-query-rows "hana" (atom [])
                     #(throw (java.sql.SQLException.
                              "Catalog Error: Table Function with name trex_hana_catalog_query does not exist")))
    (with-redefs [vocab/search-vocab (fn [& _] (throw (AssertionError. "cache searched")))]
      (is (= ["from-database"] (names (search-chain (cache-dir true) "aspirin" "10")))))))

(deftest concept-filters
  (testing "a ConceptSearch body becomes the predicates WebAPI applies"
    (is (= ["c.DOMAIN_ID IN ('Condition', 'Drug')"
            "c.VOCABULARY_ID IN ('O''B')"
            "c.CONCEPT_CLASS_ID IN ('Clinical Finding')"
            "c.INVALID_REASON IS NULL"
            "c.STANDARD_CONCEPT = 'S'"]
           (hana-search/concept-filters
            {"QUERY" "x"
             "DOMAIN_ID" (java.util.ArrayList. ["Condition" " Drug " "Condition" ""])
             "VOCABULARY_ID" ["O'B"]
             "CONCEPT_CLASS_ID" "Clinical Finding"
             "INVALID_REASON" "V"
             "STANDARD_CONCEPT" "S"}))))
  (testing "N and other reasons"
    (is (= ["c.INVALID_REASON = 'D'" "c.STANDARD_CONCEPT IS NULL"]
           (hana-search/concept-filters {"INVALID_REASON" " D " "STANDARD_CONCEPT" "N"}))))
  (testing "missing, empty and blank fields add nothing"
    (is (= [] (hana-search/concept-filters {"DOMAIN_ID" [] "VOCABULARY_ID" nil "INVALID_REASON" " "
                                            "STANDARD_CONCEPT" nil "IS_LEXICAL" true})))))

(deftest search-sql-applies-filters
  (with-redefs [hana-search/fuzzy-env (constantly nil)]
    (let [filters ["c.DOMAIN_ID IN ('Condition')" "c.STANDARD_CONCEPT = 'S'"]]
      (is (re-find #" JOIN MATCHED m ON m\.CONCEPT_ID = c\.CONCEPT_ID WHERE c\.DOMAIN_ID IN \('Condition'\) AND c\.STANDARD_CONCEPT = 'S' ORDER BY m\.SCORE DESC"
                   (hana-search/search-sql "CDM" "heart" 10 filters)))
      (is (= (str "SELECT " columns " FROM \"CDM\".CONCEPT c WHERE c.DOMAIN_ID IN ('Condition')"
                  " AND c.STANDARD_CONCEPT = 'S' ORDER BY c.CONCEPT_NAME ASC LIMIT 10")
             (hana-search/search-sql "CDM" "" 10 filters))))))

(deftest concept-search-for-post-requests
  (testing "a HANA source is searched on HANA with the body's filters and the POST row cap"
    (let [sqls (atom [])
          body {"QUERY" "heart" "DOMAIN_ID" ["Condition"] "STANDARD_CONCEPT" "S"}]
      (with-source hana-source (fake-query-rows "hana" sqls [hana-row])
        (let [result (.search (TrexSQLSearchProvider. (env-with-cache-path (cache-dir false))) "demo_hana" body)]
          (is (= ["Myocardial infarction"] (names result))))
        (is (= (hana-search/pass-through-sql
                "demo_hana__srcdb"
                (hana-search/search-sql "CDM_DEMOHANA_1" "heart" hana-search/post-search-limit
                                        ["c.DOMAIN_ID IN ('Condition')" "c.STANDARD_CONCEPT = 'S'"]))
               (last @sqls))))))
  (testing "other sources and failed searches are left to WebAPI"
    (with-source hana-source (fake-query-rows "postgres" (atom []) [hana-row])
      (is (nil? (hana-search/concept-search "demo_hana" {"QUERY" "x"}))))
    (with-source nil (fn [& _] (throw (AssertionError. "queried")))
      (is (nil? (hana-search/concept-search "demo_hana" {"QUERY" "x"}))))
    (with-source hana-source
      (fake-query-rows "hana" (atom []) #(throw (java.sql.SQLException. "HANA is down")))
      (is (nil? (hana-search/concept-search "demo_hana" {"QUERY" "x"}))))))

(deftest validity-dates
  (testing "the date types a pass-through query can return become concept dates"
    (doseq [v [(java.time.LocalDate/of 2002 1 31)
               (java.time.LocalDateTime/of 2002 1 31 0 0)
               (java.sql.Date/valueOf "2002-01-31")
               (java.sql.Timestamp/valueOf "2002-01-31 00:00:00")
               "2002-01-31"
               " 2002-01-31 00:00:00 "]]
      (is (= (java.sql.Date/valueOf "2002-01-31")
             (.validStartDate ^Concept (hana-search/row->concept (assoc hana-row "valid_start_date" v))))
          (pr-str v))))
  (testing "a missing date stays null"
    (is (nil? (.validEndDate ^Concept (hana-search/row->concept (dissoc hana-row "valid_end_date"))))))
  (testing "dates serialize as epoch milliseconds, as WebAPI's own search returns them"
    (let [json (.writeValueAsString (com.fasterxml.jackson.databind.ObjectMapper.)
                                    (hana-search/row->concept hana-row))]
      (is (re-find #"\"VALID_START_DATE\":-?\d+[,}]" json) json)
      (is (re-find #"\"VALID_END_DATE\":-?\d+[,}]" json) json))))
