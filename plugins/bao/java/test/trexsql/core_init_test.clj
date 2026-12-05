(ns trexsql.core-init-test
  (:require [clojure.test :refer [deftest is testing]]
            [trexsql.core :as core]
            [trexsql.native :as native]))

(deftest select-mode-no-orchestrator-wins
  (is (= :scoped-or-default
         (core/select-mode {:no-orchestrator true
                            :swarm-config    {:any "thing"}}
                           {"SWARM_CONFIG" "{}"}))))

(deftest select-mode-explicit-swarm-config-wins-over-env
  (is (= :orchestrated
         (core/select-mode {:swarm-config {:cluster_id "x"}} {}))))

(deftest select-mode-extensions-list-implies-scoped
  (is (= :scoped
         (core/select-mode {:extensions [:circe]} {"SWARM_CONFIG" "{}"}))))

(deftest select-mode-env-swarm-config-triggers-orchestrated
  (is (= :orchestrated
         (core/select-mode {} {"SWARM_CONFIG" "{}"}))))

(deftest select-mode-default-when-nothing-set
  (is (= :default (core/select-mode {} {}))))

(deftest select-mode-orchestrator-flag-without-config-triggers-orchestrated
  (is (= :orchestrated
         (core/select-mode {:orchestrator? true} {}))))

(deftest pooled?-reads-system-property
  (let [prev (System/getProperty "trexsql.use.pool")]
    (try
      (System/setProperty "trexsql.use.pool" "true")
      (is (true? (core/pooled?)))
      (System/setProperty "trexsql.use.pool" "false")
      (is (false? (core/pooled?)))
      (System/clearProperty "trexsql.use.pool")
      (is (false? (core/pooled?)))
      (finally
        (if prev
          (System/setProperty "trexsql.use.pool" prev)
          (System/clearProperty "trexsql.use.pool"))))))

(defn- run-attach
  "Call attach-config-db! with native/execute! stubbed. Returns the SQL it ran
   and the result. `fail-on` names a statement prefix that throws."
  [url fail-on]
  (let [ran (atom [])]
    (with-redefs [native/execute! (fn [_ sql]
                                    (swap! ran conj sql)
                                    (when (and fail-on (.startsWith ^String sql fail-on))
                                      (throw (ex-info "boom" {})))
                                    true)]
      {:result (#'core/attach-config-db! :handle url)
       :ran    @ran})))

(deftest attach-config-db-skips-blank-url
  (is (= {:result nil :ran []} (run-attach nil nil)))
  (is (= {:result nil :ran []} (run-attach "  " nil))))

(deftest attach-config-db-attaches-as-config
  (let [{:keys [result ran]} (run-attach "postgres://u:p'w@db:5432/trex" nil)]
    (is (true? result))
    (is (= "INSTALL postgres" (first ran)))
    (is (= "ATTACH IF NOT EXISTS 'postgres://u:p''w@db:5432/trex' AS _config (TYPE postgres)"
           (last ran)))))

(deftest attach-config-db-survives-failures
  (testing "a failed setup step still attaches"
    (is (true? (:result (run-attach "postgres://db/trex" "INSTALL")))))
  (testing "a failed attach returns false instead of throwing"
    (is (false? (:result (run-attach "postgres://db/trex" "ATTACH"))))))

(deftest redact-url-masks-credentials
  (is (= "failed for postgres://***@db:5432/trex"
         (#'core/redact-url "failed for postgres://u:secret@db:5432/trex")))
  (is (= "no url here" (#'core/redact-url "no url here"))))
