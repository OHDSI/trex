(ns trexsql.identity-test
  "Who the WebAPI user is, what they may do, and what the proxy tells trex."
  (:require [clojure.test :refer [deftest is testing use-fixtures]]
            [trexsql.identity :as identity]))

(use-fixtures :each (fn [f] (identity/set-authorizer! nil) (f) (identity/set-authorizer! nil)))

;; Stands in for WebAPI's AuthorizationService: any object with a public
;; boolean isPermitted(String).
(definterface Authorizer
  (^boolean isPermitted [^String permission]))

(defn- authorizer [allowed]
  (reify Authorizer
    (isPermitted [_ permission] (contains? allowed permission))))

(deftest strip-untrusted-drops-what-only-the-proxy-may-set
  (is (= {"accept" "a"}
         (identity/strip-untrusted {"Apikey" "x"
                                    "X-Trex-Vouched-Role" "admin"
                                    "x-trex-vouched-login" "root"
                                    "X-TREX-VOUCHED-ISSUER" "webapi"
                                    "accept" "a"})))
  (is (nil? (identity/strip-untrusted nil))))

(deftest vouch-headers-name-the-user-and-role
  (is (= {"x-trex-vouched-login" "jane"
          "x-trex-vouched-role" "admin"
          "x-trex-vouched-issuer" "webapi"}
         (identity/vouch-headers "jane" true)))
  (is (= "user" (get (identity/vouch-headers "jane" false) "x-trex-vouched-role"))))

(deftest vouch-headers-carry-any-login-as-ascii
  ;; Header values are not reliably anything but ASCII in transit; two logins
  ;; must never arrive looking alike.
  (is (= "m%C3%BCller%20a%2Bb" (get (identity/vouch-headers "müller a+b" false)
                                    "x-trex-vouched-login")))
  (is (not= (get (identity/vouch-headers "müller" false) "x-trex-vouched-login")
            (get (identity/vouch-headers "möller" false) "x-trex-vouched-login"))))

(deftest login-is-the-authenticated-webapi-user
  (is (= "jane" (identity/login {:trex/login "jane"})))
  (testing "WebAPI's anonymous principal is nobody"
    (is (nil? (identity/login {:trex/login "anonymous"}))))
  (is (nil? (identity/login {:trex/login ""})))
  (is (nil? (identity/login {}))))

(deftest permitted-asks-webapi
  (testing "nobody to ask means no"
    (is (false? (identity/permitted? "trex:pythia"))))
  (identity/set-authorizer! (authorizer #{"trex:pythia"}))
  (is (true? (identity/permitted? "trex:pythia")))
  (is (false? (identity/permitted? "trex:admin"))))

(deftest permitted-is-false-when-webapi-cannot-answer
  (identity/set-authorizer! (reify Authorizer
                              (isPermitted [_ _] (throw (IllegalStateException. "no session")))))
  (is (false? (identity/permitted? "trex:pythia"))))

(deftest enabled-follows-the-override
  (binding [identity/*enabled-override* true]
    (is (true? (identity/webapi-auth-enabled?))))
  (binding [identity/*enabled-override* false]
    (is (false? (identity/webapi-auth-enabled?)))))
