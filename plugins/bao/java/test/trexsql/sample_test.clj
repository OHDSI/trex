(ns trexsql.sample-test
  (:require [clojure.test :refer [deftest is testing]]
            [trexsql.sample :as sample]
            [trexsql.core :as core]
            [trexsql.db :as db]))

(deftest validate-rate-test
  (is (nil? (sample/validate-rate nil)))
  (is (nil? (sample/validate-rate 1)))
  (is (nil? (sample/validate-rate 0.01)))
  (is (some? (sample/validate-rate 0)))
  (is (some? (sample/validate-rate 1.5)))
  (is (some? (sample/validate-rate "0.1")))
  (testing "below one bucket is rejected rather than silently becoming 0%"
    (is (some? (sample/validate-rate 0.0001)))))

(deftest effective-rate-test
  (is (= 1.0 (sample/effective-rate nil)))
  (is (= 1.0 (sample/effective-rate 1)))
  (is (= 0.05 (sample/effective-rate 0.05)))
  (is (= 0.123 (sample/effective-rate 0.12345))))

(deftest predicate-test
  (testing "person-keyed tables are filtered, case-insensitively"
    (is (= "person_id % 1000 < 50" (sample/predicate "condition_occurrence" 0.05)))
    (is (= "person_id % 1000 < 50" (sample/predicate "PERSON" 0.05))))
  (testing "Oracle and Netezza use MOD()"
    (is (= "MOD(person_id, 1000) < 50" (sample/predicate "person" 0.05 "oracle")))
    (is (= "MOD(person_id, 1000) < 50" (sample/predicate "person" 0.05 "netezza"))))
  (testing "vocabulary and non-person tables are copied whole"
    (is (nil? (sample/predicate "concept" 0.05)))
    (is (nil? (sample/predicate "cost" 0.05))))
  (testing "no predicate for a full cache"
    (is (nil? (sample/predicate "person" nil)))
    (is (nil? (sample/predicate "person" 1.0)))))

(deftest estimate-test
  (testing "full cache is exact"
    (is (= {:estimate 42 :low 42 :high 42} (sample/estimate 42 1.0))))
  (testing "scales by 1/rate with a 95% range"
    (let [{:keys [estimate low high]} (sample/estimate 100 0.1)]
      (is (= 1000 estimate))
      ;; 1.96 * sqrt(100 * 0.9) / 0.1 = 185.9
      (is (= 814 low))
      (is (= 1186 high))))
  (testing "zero in the sample gives the rule-of-three upper bound"
    (is (= {:estimate 0 :low 0 :high 300} (sample/estimate 0 0.01))))
  (testing "string counts from db/query are accepted"
    (is (= 1000 (sample/scale "100" 0.1)))))

(deftest sample-cache-test
  (let [test-db (core/init {:cache-path "./target/test-sample-cache"})
        dir (doto (java.io.File. "./target/test-sample-cache") (.mkdirs))
        f (java.io.File. dir "sample_it.db")]
    (.delete f)
    (try
      (db/attach-cache-file! test-db "sample_it" (.getPath dir))
      (testing "an unmarked cache reads as full"
        (is (= 1.0 (sample/read-rate test-db "sample_it"))))
      (db/execute! test-db "CREATE SCHEMA sample_it.cdm")
      (db/execute! test-db "CREATE TABLE sample_it.cdm.person AS SELECT range AS person_id FROM range(1, 100001)")
      (testing "the predicate keeps about the requested share, and samples nest"
        (let [cnt (fn [rate]
                    (-> (db/query test-db (str "SELECT COUNT(*) AS c FROM sample_it.cdm.person WHERE "
                                               (sample/predicate "person" rate)))
                        first (get "c") str Long/parseLong))]
          (is (= 1000 (cnt 0.01)))
          (is (= 10000 (cnt 0.1)))
          (is (= 1000 (-> (db/query test-db (str "SELECT COUNT(*) AS c FROM sample_it.cdm.person WHERE "
                                                 (sample/predicate "person" 0.1) " AND "
                                                 (sample/predicate "person" 0.01)))
                          first (get "c") str Long/parseLong)))))
      (testing "the same rate keeps tables, so the JDBC path can resume"
        (sample/prepare-cache! test-db "sample_it" 1.0)
        (is (= 1.0 (sample/read-rate test-db "sample_it")))
        (is (seq (db/query test-db "SELECT 1 FROM sample_it.cdm.person LIMIT 1"))))
      (testing "a different rate drops tables built at the old one"
        (is (= 0.1 (sample/prepare-cache! test-db "sample_it" 0.1)))
        (is (= 0.1 (sample/read-rate test-db "sample_it")))
        (is (thrown? Exception (db/query test-db "SELECT 1 FROM sample_it.cdm.person"))))
      (finally
        (try (db/detach-database! test-db "sample_it") (catch Exception _))
        (core/shutdown! test-db)
        (.delete f)))))

(deftest proportion-test
  (testing "Wilson range around the observed share"
    (let [{:keys [fraction low high]} (sample/proportion 40 100)]
      (is (= 0.4 fraction))
      (is (= 0.3094 low))
      (is (= 0.4980 high))))
  (testing "stays inside [0, 1] at the edges"
    (is (= 0.0 (:low (sample/proportion 0 10))))
    (is (= 1.0 (:high (sample/proportion 10 10)))))
  (testing "no share of an empty step"
    (is (nil? (sample/proportion 0 0)))))

(deftest attrition-steps-test
  (testing "a full cache gives exact counts and shares, no ranges"
    (is (= [{:cumulativeCount 500 :retainedFraction 0.5}
            {:cumulativeCount 100 :retainedFraction 0.2}]
           (sample/attrition-steps 1000 [500 100] 1.0))))
  (testing "a sampled cache scales each step and adds both ranges"
    (let [[s1 s2] (sample/attrition-steps "200" [100 20] 0.1)]
      (is (= 1000 (:cumulativeCount s1)))
      (is (= 0.5 (:retainedFraction s1)))
      (is (= 200 (:cumulativeCount s2)))
      (is (= 0.2 (:retainedFraction s2)))
      (is (= 2 (count (:cumulativeCountRange s2))))
      (is (< (first (:retainedFractionRange s2)) 0.2 (second (:retainedFractionRange s2))))))
  (testing "a step after an empty one has no share"
    (is (= [nil nil] (map :retainedFraction (sample/attrition-steps 0 [0 0] 1.0))))))
