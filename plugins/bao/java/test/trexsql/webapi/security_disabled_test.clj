(ns trexsql.webapi.security-disabled-test
  "When TrexSQLAutoConfiguration treats WebAPI as running without security."
  (:require [clojure.test :refer [deftest is testing]])
  (:import [org.springframework.core.env MapPropertySource StandardEnvironment SystemEnvironmentPropertySource]
           [org.trex.webapi TrexSQLAutoConfiguration]))

;; WebAPI's application.yaml lists every sign-in method, all off.
(def ^:private defaults
  {"security.allowAnonymousAccess" true
   "security.auth.db.enabled" false
   "security.auth.oidc.enabled" false
   "security.auth.googleIap.enabled" false})

(defn- disabled? [env-vars yaml]
  (let [env (StandardEnvironment.)
        sources (.getPropertySources env)]
    (run! #(.remove sources ^String %) ["systemEnvironment" "systemProperties"])
    (.addLast sources (SystemEnvironmentPropertySource. "systemEnvironment" env-vars))
    (.addLast sources (MapPropertySource. "application.yaml" yaml))
    (TrexSQLAutoConfiguration/securityDisabled env)))

(deftest security-is-off-only-when-nobody-can-sign-in
  (is (true? (disabled? {} defaults)))
  (testing "any sign-in method turns it on, however it is configured"
    (is (false? (disabled? {} (assoc defaults "security.auth.db.enabled" true))))
    (is (false? (disabled? {"SECURITY_AUTH_OIDC_ENABLED" "true"} defaults)))
    (is (false? (disabled? {"SECURITY_AUTH_GOOGLEIAP_ENABLED" "TRUE"} defaults))))
  (testing "so does refusing anonymous requests"
    (is (false? (disabled? {} (assoc defaults "security.allowAnonymousAccess" false))))
    (is (false? (disabled? {"SECURITY_ALLOWANONYMOUSACCESS" "false"} defaults))))
  (testing "an environment that does not say counts as secured"
    (is (false? (disabled? {} {})))))
