(ns trexsql.servlet-test
  (:require [clojure.test :refer [deftest is testing]]
            [trexsql.servlet]))

(def principal-name #'trexsql.servlet/principal-name)
(def wrap-strip-context #'trexsql.servlet/wrap-strip-context)

(deftest principal-name-is-the-webapi-login
  (is (= "jane" (principal-name (reify java.security.Principal (getName [_] "jane")))))
  (is (nil? (principal-name nil))))

(defn- routed [uri]
  (:uri ((wrap-strip-context identity) {:uri uri})))

(deftest strip-context-routes-each-external-prefix
  (testing "the Pythia mount and its old alias keep their route"
    (is (= "/agent/chat" (routed "/WebAPI/trex/pythia/chat")))
    (is (= "/agent" (routed "/WebAPI/trex/pythia")))
    (is (= "/agent/chat" (routed "/WebAPI/trexsql/agent/chat"))))
  (testing "everything else under /WebAPI/trex goes to the general proxy"
    (is (= "/trex-proxy/api/ready" (routed "/WebAPI/trex/api/ready")))
    (is (= "/trex-proxy" (routed "/WebAPI/trex")))
    (is (= "/trex-proxy/" (routed "/WebAPI/trex/")))
    (is (= "/trex-proxy/pythia-foo/x" (routed "/WebAPI/trex/pythia-foo/x"))))
  (testing "the trexsql routes are untouched"
    (is (= "/cache/jobs" (routed "/WebAPI/trexsql/cache/jobs")))
    (is (= "/" (routed "/WebAPI/trexsql"))))
  (testing "a path that merely starts with the same letters is not the proxy"
    (is (not (.startsWith ^String (routed "/WebAPI/trexfoo/x") "/trex-proxy")))))

(deftest the-old-prefix-is-not-a-second-door-to-the-proxy
  (is (not (.startsWith ^String (routed "/WebAPI/trexsql/trex-proxy/api/ready") "/trex-proxy")))
  (is (not (.startsWith ^String (routed "/WebAPI/trexsql/trex-proxy") "/trex-proxy"))))

(def proxy-uri? #'trexsql.servlet/proxy-uri?)
(def dispatch-by-body-handling #'trexsql.servlet/dispatch-by-body-handling)

(deftest the-general-proxy-gets-the-body-nobody-has-read
  ;; The parsing middleware consumes form and JSON bodies. A request on its way
  ;; to the trex node has to arrive there with the bytes it came with.
  (let [app (dispatch-by-body-handling (fn [r] [:parsed (:uri r)]) (fn [r] [:raw (:uri r)]))]
    (is (= [:raw "/trex-proxy/auth/v1/token"] (app {:uri "/trex-proxy/auth/v1/token"})))
    (is (= [:raw "/trex-proxy"] (app {:uri "/trex-proxy"})))
    (is (= [:parsed "/agent/chat"] (app {:uri "/agent/chat"})))
    (is (= [:parsed "/cache/jobs"] (app {:uri "/cache/jobs"})))
    (is (= [:parsed "/trex-proxyish"] (app {:uri "/trex-proxyish"})))))
