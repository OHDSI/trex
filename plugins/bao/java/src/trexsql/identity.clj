(ns trexsql.identity
  "Who the WebAPI user behind a request is, what WebAPI permits them, and what
   the proxy tells trex about them.

   WebAPI authenticates every request to the trexsql servlet before it gets
   here. When WebAPI hosts trex behind its own login, the proxy forwards to the
   trex node with the service_role key and names that user in headers trex
   honours only next to that key (core/server/middleware/vouched-identity.ts).
   So the three headers below, and `apikey`, are the proxy's to set and nobody
   else's: a copy that arrived from the browser is dropped."
  (:require [clojure.string :as str]
            [clojure.tools.logging :as log]))

(def vouch-header-names
  #{"x-trex-vouched-login" "x-trex-vouched-role" "x-trex-vouched-issuer"})

(def ^:private untrusted-header-names
  (conj vouch-header-names "apikey"))

(def ^:dynamic *enabled-override*
  "Tests bind this to true/false; nil means read the environment."
  nil)

(defn webapi-auth-enabled?
  "True when the Pythia proxy must check a WebAPI permission and vouch for the
   user (TREX_WEBAPI_AUTH=true). Off by default: the same jar runs inside
   trex's own native WebAPI build, where the proxy keeps its old behaviour."
  []
  (if (some? *enabled-override*)
    (boolean *enabled-override*)
    (= "true" (System/getenv "TREX_WEBAPI_AUTH"))))

(defonce ^:private authorizer (atom nil))

(defn set-authorizer!
  "obj is WebAPI's AuthorizationService, or anything else with a public
   boolean isPermitted(String). nil clears it."
  [obj]
  (reset! authorizer obj))

(def ^:private authorizer-class "org.ohdsi.webapi.security.authz.AuthorizationService")
(def ^:private access-type-class "org.ohdsi.webapi.security.authz.access.AccessType")

(defn- webapi-class ^Class [^String class-name]
  (try (Class/forName class-name) (catch ClassNotFoundException _ nil)))

(defn- ask
  "Call a boolean permission method of the authorizer. WebAPI's bean is a proxy
   subclass whose methods a native image cannot enumerate, so the Method is
   looked up on AuthorizationService itself. False when it cannot answer."
  [^String method & args]
  (if-let [a @authorizer]
    (try
      (let [declared (webapi-class authorizer-class)]
        (true? (if (and declared (.isInstance declared a))
                 (.invoke (.getMethod declared method (into-array Class (map class args)))
                          a (object-array args))
                 (clojure.lang.Reflector/invokeInstanceMethod a method (object-array args)))))
      (catch Exception e
        (log/warn (str "Permission check " method " failed for " (first args) ": " (.getMessage e)))
        false))
    false))

(defn permitted?
  "Whether the current WebAPI user holds `permission`. False when there is
   nobody to ask or the question cannot be answered. WebAPI keeps the user on
   the request thread, so this and the source checks below only work there."
  [permission]
  (ask "isPermitted" permission))

(defonce ^:private security-off (atom false))

(defn set-security-disabled!
  "true when WebAPI runs without any sign-in method, so there are no users to
   check (TrexSQLAutoConfiguration/securityDisabled). Anything else means the
   checks apply."
  [v]
  (reset! security-off (true? v)))

(defn security-disabled? []
  @security-off)

(defn source-admin?
  "May manage every source's caches and the settings shared between sources."
  []
  (or (security-disabled?)
      (permitted? "write:source")
      (permitted? "admin:source")))

(defn all-sources?
  "Whether the current user has `access` (:read or :write) to every source."
  [access]
  (or (security-disabled?)
      (permitted? "write:source")
      (and (= :read access) (permitted? "read:source"))))

(defn source-permitted?
  "WebAPI's own rule for `access` (:read or :write) to one source: the global
   permission, or a grant on that source. WRITE includes READ."
  [source-key access]
  (or (all-sources? access)
      (let [grant (case access :read "READ" :write "WRITE")
            access-type (webapi-class access-type-class)]
        (ask "hasSourceAccess" source-key
             (if access-type (Enum/valueOf access-type grant) grant)))))

(defn login
  "The authenticated WebAPI login on a Ring request, or nil. WebAPI gives
   token-less requests an `anonymous` principal; that is nobody."
  [request]
  (let [l (:trex/login request)]
    (when (and (string? l) (not (str/blank? l)) (not= "anonymous" l))
      l)))

(defn strip-untrusted
  "Remove the headers only the proxy may set."
  [headers]
  (when headers
    (into {}
          (remove #(untrusted-header-names (str/lower-case (name (key %))))
                  headers))))

(defn- header-safe
  "Percent-encode a login for a header value. Header values are not reliably
   anything but ASCII in transit, and trex keys the user on this string, so two
   logins must never arrive looking alike. trex decodes it
   (core/server/middleware/vouched-identity.ts)."
  [^String s]
  (-> (java.net.URLEncoder/encode s "UTF-8")
      (str/replace "+" "%20")))

(defn vouch-headers
  [login admin?]
  {"x-trex-vouched-login" (header-safe login)
   "x-trex-vouched-role" (if admin? "admin" "user")
   "x-trex-vouched-issuer" "webapi"})
