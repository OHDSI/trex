(ns trexsql.datamart-test
  "Unit tests for datamart configuration and validation."
  (:require [clojure.test :refer [deftest is testing]]
            [trexsql.datamart :as datamart]))

;; SourceCredentials Validation Tests

(deftest validate-credentials-nil-test
  (testing "nil credentials returns error"
    (is (= "Missing required config: source-credentials"
           (datamart/validate-credentials nil)))))

(deftest validate-credentials-invalid-dialect-test
  (testing "invalid dialect returns error"
    (is (some? (datamart/validate-credentials
                {:dialect "invalid-dialect"})))))

(deftest validate-credentials-postgres-complete-test
  (testing "complete postgres credentials (jdbc-url shape) passes validation"
    (is (nil? (datamart/validate-credentials
               {:dialect "postgres"
                :jdbc-url "jdbc:postgresql://localhost:5432/test"
                :user "admin"
                :password "secret"})))))

(deftest validate-credentials-postgres-missing-jdbc-url-test
  (testing "postgres with missing jdbc-url fails"
    (is (some? (datamart/validate-credentials
                {:dialect "postgres"
                 :user "admin"
                 :password "secret"})))))

(deftest validate-credentials-postgres-missing-user-test
  (testing "postgres with missing user fails"
    (is (some? (datamart/validate-credentials
                {:dialect "postgres"
                 :jdbc-url "jdbc:postgresql://localhost:5432/test"
                 :password "secret"})))))

(deftest validate-credentials-postgres-missing-password-test
  (testing "postgres with missing password fails"
    (is (some? (datamart/validate-credentials
                {:dialect "postgres"
                 :jdbc-url "jdbc:postgresql://localhost:5432/test"
                 :user "admin"})))))

(deftest validate-credentials-sql-server-complete-test
  (testing "complete sql server credentials pass validation (same JDBC shape)"
    (is (nil? (datamart/validate-credentials
               {:dialect "sql server"
                :jdbc-url "jdbc:sqlserver://localhost:1433;databaseName=test"
                :user "admin"
                :password "secret"})))))

(deftest validate-credentials-all-webapi-dialects-test
  (testing "every dialect in WebAPI's DBMSType enum is accepted via JDBC"
    (doseq [dialect ["postgresql" "sql server" "pdw" "synapse"
                     "redshift" "oracle" "impala" "netezza"
                     "hive" "spark" "snowflake" "bigquery"]]
      (is (nil? (datamart/validate-credentials
                 {:dialect dialect
                  :jdbc-url (str "jdbc:" dialect "://localhost/test")
                  :user "admin"
                  :password "secret"}))
          (str dialect " should be a valid JDBC dialect")))))

(deftest validate-credentials-bigquery-jdbc-shape-test
  (testing "bigquery now uses the same JDBC shape as every other dialect"
    (is (nil? (datamart/validate-credentials
               {:dialect "bigquery"
                :jdbc-url "jdbc:bigquery://https://www.googleapis.com/bigquery/v2:443;ProjectId=my-project"
                :user "svc"
                :password "secret"})))))

(deftest validate-credentials-bigquery-missing-jdbc-url-test
  (testing "bigquery without jdbc-url fails like any other JDBC dialect"
    (is (some? (datamart/validate-credentials
                {:dialect "bigquery"
                 :user "svc"
                 :password "secret"})))))

;; DatamartConfig Validation Tests

(deftest validate-config-nil-test
  (testing "nil config returns error"
    (is (= "Config is nil"
           (datamart/validate-config nil)))))

(deftest validate-config-missing-database-code-test
  (testing "missing database-code returns error"
    (is (some? (datamart/validate-config
                {:schema-name "cdm"
                 :source-credentials {:dialect "postgres"
                                      :jdbc-url "jdbc:postgresql://localhost:5432/test"
                                      :user "admin"
                                      :password "secret"}})))))

(deftest validate-config-invalid-database-code-test
  (testing "database-code with special chars returns error"
    (is (some? (datamart/validate-config
                {:database-code "my/database"
                 :schema-name "cdm"
                 :source-credentials {:dialect "postgres"
                                      :jdbc-url "jdbc:postgresql://localhost:5432/test"
                                      :user "admin"
                                      :password "secret"}})))))

(deftest validate-config-missing-schema-name-test
  (testing "missing schema-name returns error"
    (is (some? (datamart/validate-config
                {:database-code "mydb"
                 :source-credentials {:dialect "postgres"
                                      :jdbc-url "jdbc:postgresql://localhost:5432/test"
                                      :user "admin"
                                      :password "secret"}})))))

(deftest validate-config-complete-test
  (testing "complete config passes validation"
    (is (nil? (datamart/validate-config
               {:database-code "mydb"
                :schema-name "cdm"
                :source-credentials {:dialect "postgres"
                                     :jdbc-url "jdbc:postgresql://localhost:5432/test"
                                     :user "admin"
                                     :password "secret"}})))))

;; Java Map Conversion Tests

(deftest java-map-to-datamart-config-test
  (testing "java map conversion with defaults"
    (let [java-map (java.util.HashMap.
                    {"database-code" "testdb"
                     "schema-name" "public"
                     "source-credentials" (java.util.HashMap.
                                           {"dialect" "postgres"
                                            "jdbc-url" "jdbc:postgresql://localhost:5432/mydb"
                                            "user" "admin"
                                            "password" "secret"})})
          config (datamart/java-map->datamart-config java-map)]
      (is (= "testdb" (:database-code config)))
      (is (= "public" (:schema-name config)))
      (is (= "public" (:target-schema-name config)))  ; defaults to schema-name
      (is (= ["concept" "concept_synonym"] (:fts-tables config))) ; default FTS tables
      (is (= "./data/cache" (:cache-path config)))    ; default cache path
      (is (= "postgres" (:dialect (:source-credentials config))))
      (is (= "jdbc:postgresql://localhost:5432/mydb"
             (:jdbc-url (:source-credentials config)))))))

(deftest java-map-to-datamart-config-with-overrides-test
  (testing "java map conversion with custom values"
    (let [java-map (java.util.HashMap.
                    {"database-code" "testdb"
                     "schema-name" "cdm"
                     "target-schema-name" "cdm_cache"
                     "fts-tables" (java.util.ArrayList. ["concept" "drug"])
                     "cache-path" "/custom/cache"
                     "source-credentials" (java.util.HashMap.
                                           {"dialect" "bigquery"
                                            "jdbc-url" "jdbc:bigquery://https://www.googleapis.com/bigquery/v2:443;ProjectId=my-project"
                                            "user" "svc"
                                            "password" "secret"})})
          config (datamart/java-map->datamart-config java-map)]
      (is (= "cdm_cache" (:target-schema-name config)))
      (is (= ["concept" "drug"] (:fts-tables config)))
      (is (= "/custom/cache" (:cache-path config)))
      (is (= "bigquery" (:dialect (:source-credentials config)))))))

;; Result Conversion Tests

(deftest result-to-java-map-test
  (testing "CacheResult converts to Java HashMap"
    (let [result (datamart/->CacheResult
                  true
                  "testdb"
                  "cdm"
                  [(datamart/->TableResult "person" 1000 0)
                   (datamart/->TableResult "observation" 5000 0)]
                  []
                  ["concept"]
                  12345
                  nil)
          java-map (datamart/result->java-map result)]
      (is (= true (.get java-map "success")))
      (is (= "testdb" (.get java-map "database-code")))
      (is (= "cdm" (.get java-map "schema-name")))
      (is (= 2 (.size (.get java-map "tables-copied"))))
      (is (= 0 (.size (.get java-map "tables-failed"))))
      (is (= 12345 (.get java-map "duration-ms")))
      (is (nil? (.get java-map "error"))))))

(deftest result-with-errors-to-java-map-test
  (testing "CacheResult with errors converts properly"
    (let [result (datamart/->CacheResult
                  false
                  "testdb"
                  "cdm"
                  [(datamart/->TableResult "person" 1000 0)]
                  [(datamart/->TableError "observation" "Connection lost" "copy")]
                  []
                  5000
                  nil)
          java-map (datamart/result->java-map result)]
      (is (= false (.get java-map "success")))
      (is (= 1 (.size (.get java-map "tables-copied"))))
      (is (= 1 (.size (.get java-map "tables-failed"))))
      (let [failed-table (first (.get java-map "tables-failed"))]
        (is (= "observation" (.get failed-table "table-name")))
        (is (= "Connection lost" (.get failed-table "error")))
        (is (= "copy" (.get failed-table "phase")))))))

;; Filter and SELECT/WHERE construction now live in trexsql.batch
;; (see batch.clj's build-select-query) and are exercised through batch-test.

;; Document Identifier / FTS Config Tests

(deftest get-document-identifier-uses-config-for-synthetic-pk-tables-test
  (testing "tables without a natural PK return the synthetic fts_document_identifier_id"
    ;; db is unused on the config-hit path; nil proves we don't touch it.
    (doseq [t ["concept_synonym" "concept_relationship"
               "concept_ancestor" "concept_recommended"]]
      (is (= "fts_document_identifier_id"
             (datamart/get-document-identifier nil "cache" "cdm" t))
          (str t " must use the synthetic document identifier")))))

(deftest get-document-identifier-uses-config-for-natural-pk-tables-test
  (testing "tables with a natural PK return their declared id from config"
    (is (= "concept_id"        (datamart/get-document-identifier nil "cache" "cdm" "concept")))
    (is (= "vocabulary_id"     (datamart/get-document-identifier nil "cache" "cdm" "vocabulary")))
    (is (= "relationship_id"   (datamart/get-document-identifier nil "cache" "cdm" "relationship")))
    (is (= "concept_class_id"  (datamart/get-document-identifier nil "cache" "cdm" "concept_class")))
    (is (= "domain_id"         (datamart/get-document-identifier nil "cache" "cdm" "domain")))
    (is (= "note_id"           (datamart/get-document-identifier nil "cache" "cdm" "note")))))

(deftest get-document-identifier-falls-back-to-heuristic-test
  (testing "tables not in fts-config fall back to the information_schema heuristic"
    ;; No DB available here — heuristic path throws on db query, caller logs
    ;; the warning and we get nil. Test asserts no NPE and graceful nil.
    (is (nil? (datamart/get-document-identifier nil "cache" "cdm" "totally_unknown_table")))))

(deftest build-select-clause-test
  (testing "nil / * / empty → *"
    (is (= "*" (datamart/build-select-clause nil)))
    (is (= "*" (datamart/build-select-clause ["*"])))
    (is (= "*" (datamart/build-select-clause []))))
  (testing "explicit columns are escaped and comma-joined"
    (is (= "\"person_id\", \"birth_year\""
           (datamart/build-select-clause ["person_id" "birth_year"])))))

(deftest build-where-clause-test
  (testing "no filters → nil"
    (is (nil? (datamart/build-where-clause nil nil))))
  (testing "numeric patient filter builds an IN clause"
    (is (= " WHERE person_id IN (1, 2, 3)"
           (datamart/build-where-clause [1 2 3] nil))))
  (testing "non-numeric patient id is rejected"
    (is (thrown? Exception (datamart/build-where-clause ["1; DROP TABLE x"] nil))))
  (testing "timestamp filter builds a >= clause"
    (is (= " WHERE observation_date >= '2020-01-01'"
           (datamart/build-where-clause nil "2020-01-01"))))
  (testing "bad timestamp is rejected"
    (is (thrown? Exception (datamart/build-where-clause nil "not-a-date"))))
  (testing "sample rate filters person-keyed tables only"
    (is (= " WHERE person_id % 1000 < 100"
           (datamart/build-where-clause nil nil "drug_exposure" 0.1)))
    (is (nil? (datamart/build-where-clause nil nil "concept" 0.1))))
  (testing "sample combines with the other filters"
    (is (= " WHERE person_id IN (1) AND person_id % 1000 < 100"
           (datamart/build-where-clause [1] nil "person" 0.1)))))

(deftest validate-config-sample-rate-test
  (let [config (datamart/map->DatamartConfig
                {:database-code "db1" :schema-name "cdm"
                 :source-credentials {:dialect "postgres" :jdbc-url "jdbc:postgresql://h/d"
                                      :user "u" :password "p"}})]
    (is (nil? (datamart/validate-config (assoc config :sample-rate 0.05))))
    (is (re-find #"sample-rate" (datamart/validate-config (assoc config :sample-rate 2))))))

(deftest apply-table-filter-test
  (testing "nil filter → all tables"
    (is (= ["a" "b"] (datamart/apply-table-filter ["a" "b"] nil))))
  (testing "map filter keeps only matching keys"
    (is (= ["a"] (datamart/apply-table-filter ["a" "b"] {"a" ["*"]})))))

(deftest native-scanner-dialect-pred-test
  (testing "postgres/mysql/bigquery + aliases are native; others are not"
    (is (true?  (datamart/native-scanner-dialect? "postgres")))
    (is (true?  (datamart/native-scanner-dialect? "postgresql")))
    (is (true?  (datamart/native-scanner-dialect? "mysql")))
    (is (true?  (datamart/native-scanner-dialect? "mariadb")))
    (is (true?  (datamart/native-scanner-dialect? "bigquery")))
    (is (true?  (datamart/native-scanner-dialect? "BigQuery")))   ; case-insensitive
    (is (false? (datamart/native-scanner-dialect? "oracle")))
    (is (false? (datamart/native-scanner-dialect? "sql server")))
    (is (false? (datamart/native-scanner-dialect? nil)))))

;; Separate vocabulary schema

(deftest java-map-to-datamart-config-vocab-schema-test
  (testing "vocab-schema-name is carried over from the java map"
    (let [config (datamart/java-map->datamart-config
                  (java.util.HashMap. {"database-code" "testdb"
                                       "schema-name" "cdm"
                                       "vocab-schema-name" "vocab"}))]
      (is (= "vocab" (:vocab-schema-name config))))))

(deftest separate-vocab-schema-test
  (testing "only a vocabulary schema that differs from the CDM schema is copied separately"
    (is (= "vocab" (datamart/separate-vocab-schema {:schema-name "cdm" :vocab-schema-name "vocab"})))
    (is (nil? (datamart/separate-vocab-schema {:schema-name "cdm" :vocab-schema-name "cdm"})))
    (is (nil? (datamart/separate-vocab-schema {:schema-name "cdm" :vocab-schema-name nil})))
    (is (nil? (datamart/separate-vocab-schema {:schema-name "cdm" :vocab-schema-name ""})))))

(defn- run-copy-schema
  "copy-schema against stubbed source tables; returns [result copy-calls]."
  [source-tables config]
  (let [calls (atom [])]
    (with-redefs [datamart/get-source-tables (fn [_ _ schema] (get source-tables schema))
                  datamart/copy-table (fn [_ _ _ schema target table cfg]
                                        (swap! calls conj {:schema schema :target target :table table
                                                           :patient-filter (:patient-filter cfg)})
                                        (datamart/->TableResult table 1 0))
                  trexsql.db/execute! (fn [& _] nil)]
      [(datamart/copy-schema nil "src" "cache" config) @calls])))

(deftest copy-schema-copies-separate-vocab-schema-test
  (let [[result calls] (run-copy-schema
                        {"cdm" ["person" "drug_exposure" "concept"]
                         "vocab" ["concept" "concept_ancestor" "unrelated_table"]}
                        {:schema-name "cdm" :vocab-schema-name "vocab" :patient-filter [1 2]})]
    (testing "vocabulary tables are read from the vocab schema and written under the CDM schema"
      (is (= #{{:schema "vocab" :target "cdm" :table "concept" :patient-filter nil}
               {:schema "vocab" :target "cdm" :table "concept_ancestor" :patient-filter nil}}
             (set (filter #(= "vocab" (:schema %)) calls)))))
    (testing "non-vocabulary tables of the vocab schema are skipped"
      (is (not-any? #(= "unrelated_table" (:table %)) calls)))
    (testing "CDM tables keep the patient filter"
      (is (= [1 2] (:patient-filter (first (filter #(= "person" (:table %)) calls))))))
    (testing "the vocab copy replaces the CDM schema's same-named table in the result"
      (is (= ["person" "drug_exposure" "concept" "concept_ancestor"]
             (mapv :table-name (:tables-copied result)))))))

(deftest copy-schema-without-separate-vocab-schema-test
  (let [[result calls] (run-copy-schema {"cdm" ["person" "concept"]}
                                        {:schema-name "cdm" :vocab-schema-name "cdm"})]
    (is (every? #(= "cdm" (:schema %)) calls))
    (is (= ["person" "concept"] (mapv :table-name (:tables-copied result))))))
