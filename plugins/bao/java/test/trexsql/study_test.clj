(ns trexsql.study-test
  "The SQL functions of the hades extension a study run goes through."
  (:require [clojure.string :as str]
            [clojure.test :refer [deftest is testing use-fixtures]]
            [trexsql.db :as db]
            [trexsql.identity :as identity]
            [trexsql.jobs :as jobs]
            [trexsql.study :as study]
            [trexsql.webapi :as webapi])
  (:import [java.util HashMap]))

(use-fixtures :each
  (fn [f]
    (identity/set-security-disabled! true)
    (try (f) (finally (identity/set-security-disabled! false)))))

(defn- with-hades
  "Run f with db/query answering `rows` by SQL prefix. Returns [result queries]."
  [rows f]
  (let [queries (atom [])]
    (with-redefs [db/query (fn [_ sql]
                             (swap! queries conj sql)
                             (some (fn [[prefix row]] (when (str/starts-with? sql prefix) [(HashMap. ^java.util.Map row)]))
                                   rows))
                  webapi/find-source-by-key (fn [k] {:source-key k})
                  jobs/write-spring-batch-job! (constantly nil)
                  jobs/update-spring-batch-status! (constantly nil)
                  jobs/create-study-job! (fn [_ id _] id)
                  jobs/update-study-progress! (constantly nil)
                  jobs/get-study-status (constantly {:study-id "job-1" :source-key "src" :status "RUNNING"})
                  study/poll-study-progress (constantly nil)]
      [(f) @queries])))

(defn- call [method uri extra]
  ((webapi/create-router) (merge {:request-method method :uri uri :db :db :query-params {}} extra)))

(def ^:private study-request
  {:analysisSpecPath "/s/spec.json" :cdmDatabaseSchema "cdm" :workDatabaseSchema "work"
   :outputPath "/s/it's" :databaseName "db" :envName "env" :envBaseDir "/envs"})

(deftest execute-runs-the-study
  (let [[response queries] (with-hades {"SELECT trex_hades_execute(" {"result" "{\"job_id\":\"job-1\",\"pid\":1,\"status\":\"RUNNING\"}"}}
                             #(call :post "/src/study/execute" {:body-params study-request}))]
    (is (= 202 (:status response)))
    (is (= "job-1" (get-in response [:body :studyId])))
    (is (= ["SELECT trex_hades_execute('/s/spec.json', 'cdm', 'work', '/s/it''s', 'db', 'env', '/envs') AS result"]
           queries)))
  (testing "a refused run is reported"
    (let [[response] (with-hades {"SELECT trex_hades_execute(" {"result" "{\"status\":\"error\",\"error\":\"no env\"}"}}
                       #(call :post "/src/study/execute" {:body-params study-request}))]
      (is (= 500 (:status response)))
      (is (str/includes? (get-in response [:body :message]) "no env"))))
  (testing "missing fields"
    (is (= 400 (:status (first (with-hades {} #(call :post "/src/study/execute"
                                                     {:body-params (dissoc study-request :envName)}))))))))

(deftest status-lists-are-delimited-text
  (let [[status] (with-hades {"SELECT * FROM trex_hades_status('job-1')"
                              {"status" "RUNNING" "modules_completed" "CohortGenerator,CohortMethod" "log_tail" "a\nb"}}
                   #(#'study/query-hades-status :db "job-1"))]
    (is (= ["CohortGenerator" "CohortMethod"] (:modules-completed status)))
    (is (= ["a" "b"] (:log-tail status)))))

(deftest cancel-and-environments
  (let [[response queries] (with-hades {"SELECT trex_hades_cancel(" {"result" "{\"status\":\"cancelled\"}"}}
                             #(call :delete "/src/study/cancel" {:query-params {:studyId "job-1"}}))]
    (is (= 200 (:status response)))
    (is (= ["SELECT trex_hades_cancel('job-1') AS result"] queries)))
  (let [[response queries] (with-hades {"SELECT trex_hades_setup_env(" {"result" "{\"status\":\"ok\"}"}}
                             #(call :post "/study/env" {:body-params {:lockfilePath "/l" :envName "e" :envBaseDir "/b"}}))]
    (is (= 200 (:status response)))
    (is (= ["SELECT trex_hades_setup_env('/l', 'e', '/b') AS result"] queries)))
  (let [[response] (with-hades {"SELECT * FROM trex_hades_envs('/b')" {"env_name" "e" "path" "/b/e"}}
                     #(call :get "/study/envs" {:query-params {:envBaseDir "/b"}}))]
    (is (= [{:envName "e" :path "/b/e"}] (get-in response [:body :environments])))))
