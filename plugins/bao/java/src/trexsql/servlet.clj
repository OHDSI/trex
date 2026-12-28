(ns trexsql.servlet
  "Jakarta Servlet adapter for trexsql WebAPI.
   Exposes TrexServlet class that can be registered in Spring Boot."
  (:require [trexsql.webapi :as webapi]
            [trexsql.core :as core]
            [trexsql.identity :as identity]
            [ring.util.jakarta.servlet :as servlet]
            [ring.middleware.params :refer [wrap-params]]
            [ring.middleware.keyword-params :refer [wrap-keyword-params]]
            [ring.middleware.json :refer [wrap-json-body wrap-json-response]]
            [clojure.string :as str]
            [clojure.tools.logging :as log])
  (:import [jakarta.servlet.http HttpServletRequest HttpServletResponse])
  (:gen-class
   :name org.trex.TrexServlet
   :extends jakarta.servlet.http.HttpServlet
   :state state
   :init init-state
   :methods [[initTrex [Object] void]
             [initTrex [Object java.util.Map] void]]))

;; State: {:db atom, :source-repo atom, :handler atom, :config atom}
(defn -init-state
  "Initialize servlet state with atoms for db, source-repo, handler, and config."
  []
  [[] {:db (atom nil)
       :source-repo (atom nil)
       :handler (atom nil)
       :config (atom {})}])

(defn- matching-agent-proxy-prefix
  "If uri starts with one of webapi/agent-proxy-external-prefixes, return
   that prefix; otherwise nil. Matches the exact prefix or the prefix
   followed by '/' so e.g. '/WebAPI/trex/pythia-foo' doesn't false-match
   '/WebAPI/trex/pythia'."
  [uri]
  (some (fn [prefix]
          (when (or (= uri prefix) (str/starts-with? uri (str prefix "/")))
            prefix))
        webapi/agent-proxy-external-prefixes))

(def ^:private trex-proxy-external-prefix "/WebAPI/trex")

(defn- proxy-uri?
  "True for the internal route of the general proxy to the trex node."
  [uri]
  (or (= uri "/trex-proxy") (str/starts-with? uri "/trex-proxy/")))

(defn- wrap-strip-context
  "Middleware to turn the external URI into the one Reitit routes on.

   Three external mounts share this servlet, checked most specific first:

   - the Pythia agent-proxy prefixes (the canonical /WebAPI/trex/pythia and
     the /WebAPI/trexsql/agent back-compat alias — see
     webapi/agent-proxy-external-prefixes) become /agent/*path;
   - anything else under /WebAPI/trex becomes /trex-proxy/*path, the general
     proxy to the trex node (trexsql.webapi/trex-proxy-handler);
   - /WebAPI/trexsql is stripped for the plugin's own routes."
  [handler]
  (fn [request]
    (let [uri (:uri request)
          agent-prefix (matching-agent-proxy-prefix uri)
          stripped (cond
                     agent-prefix
                     (str "/agent" (subs uri (count agent-prefix)))

                     (or (= uri trex-proxy-external-prefix)
                         (str/starts-with? uri (str trex-proxy-external-prefix "/")))
                     (str "/trex-proxy" (subs uri (count trex-proxy-external-prefix)))

                     :else
                     (let [inner (str/replace uri #"^/WebAPI/trexsql" "")]
                       ;; /trex-proxy is an internal route name. Reached as
                       ;; /WebAPI/trexsql/trex-proxy it would be a second,
                       ;; undocumented way into the general proxy.
                       (if (proxy-uri? inner) "/not-found" inner)))]
      (handler (assoc request :uri (if (str/blank? stripped) "/" stripped))))))

(defn- principal-name
  "The login WebAPI authenticated this request as, or nil."
  [^java.security.Principal principal]
  (some-> principal .getName))

(defn- wrap-db
  "Middleware to inject db and config into request."
  [handler db-atom config-atom]
  (fn [request]
    (handler (assoc request
                    :db @db-atom
                    :trex-config @config-atom))))

(defn- wrap-exception-handler
  "Middleware to catch exceptions and return proper JSON error responses."
  [handler]
  (fn [request]
    (try
      (handler request)
      (catch Exception e
        (log/error e "Error handling request")
        {:status 500
         :headers {"Content-Type" "application/json"}
         :body {:error "INTERNAL_ERROR"
                :message (.getMessage e)}}))))

(defn- wrap-reitit-params
  "Middleware to copy :params to :query-params and :body-params for Reitit handlers."
  [handler]
  (fn [request]
    (let [params (:params request)
          body-params (:body request)]
      (handler (assoc request
                      :query-params params
                      :body-params (if (map? body-params) body-params {}))))))

(defn- dispatch-by-body-handling
  "Requests for the general proxy go to `raw`; everything else to `parsed`."
  [parsed raw]
  (fn [request]
    (if (proxy-uri? (:uri request))
      (raw request)
      (parsed request))))

(defn- create-app
  "Create Ring app with middleware stack.

   The plugin's own routes get their parameters and JSON bodies parsed. A
   request for the general proxy does not: that middleware reads form and JSON
   bodies off the stream, and the trex node has to receive the bytes the client
   sent (a form-encoded token request, an upload). It only gets responses
   rendered, for the proxy's own errors."
  [db-atom config-atom]
  (let [router (-> (webapi/create-router)
                   (wrap-db db-atom config-atom)
                   wrap-exception-handler)
        parsed (-> router
                   wrap-reitit-params
                   wrap-keyword-params
                   wrap-params
                   (wrap-json-body {:keywords? true})
                   wrap-json-response)
        raw (wrap-json-response router)]
    (wrap-strip-context (dispatch-by-body-handling parsed raw))))

(defn -initTrex
  ([this source-repo]
   (-initTrex this source-repo nil))
  ([this source-repo config]
   (log/info "Initializing TrexServlet")
   (let [state (.state this)
         db (core/get-database)
         config-map (when config
                      {:cache-path (get config "cache-path")})]
     (reset! (:db state) db)
     (reset! (:source-repo state) source-repo)
     (reset! (:config state) (or config-map {}))
     (webapi/set-source-repository! source-repo)
     (webapi/set-config! config-map)
     (identity/set-authorizer! (when config (get config "authorizer")))
     (identity/set-security-disabled! (when config (get config "security-disabled")))
     (reset! (:handler state) (create-app (:db state) (:config state)))
     (log/info "TrexServlet initialized successfully"))))

(defn -service
  "Handle HTTP request via Ring adapter.
   Delegates to the pre-created Ring handler."
  [this ^HttpServletRequest request ^HttpServletResponse response]
  (let [handler @(:handler (.state this))]
    (if handler
      (let [request-map (assoc (servlet/build-request-map request)
                               :trex/login (principal-name (.getUserPrincipal request)))
            response-map (handler request-map)]
        (servlet/update-servlet-response response response-map))
      (do
        (.setStatus response 503)
        (.setContentType response "application/json")
        (.write (.getWriter response) "{\"error\":\"SERVICE_UNAVAILABLE\",\"message\":\"Servlet not initialized\"}")))))
