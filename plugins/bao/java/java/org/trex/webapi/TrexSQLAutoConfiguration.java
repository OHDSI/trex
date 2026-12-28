package org.trex.webapi;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.ohdsi.vocabulary.SearchProvider;
import org.ohdsi.webapi.plugins.WebApiPlugin;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.boot.web.servlet.ServletRegistrationBean;
import org.springframework.context.ApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.core.Ordered;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.EnumerablePropertySource;
import org.springframework.core.env.Environment;
import org.springframework.core.env.PropertySource;
import org.springframework.orm.jpa.support.OpenEntityManagerInViewFilter;
import jakarta.persistence.EntityManagerFactory;
import jakarta.servlet.http.HttpServlet;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import java.nio.file.Paths;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

@AutoConfiguration
@ConditionalOnProperty(name = "trexsql.enabled", havingValue = "true")
public class TrexSQLAutoConfiguration {

    private static final Logger log = LoggerFactory.getLogger(TrexSQLAutoConfiguration.class);

    @Bean
    public WebApiPlugin trexsqlPlugin() throws Exception {
        return (WebApiPlugin) Class.forName("org.trex.webapi.TrexSQLPlugin")
            .getDeclaredConstructor().newInstance();
    }

    @Bean
    public SearchProvider trexsqlSearchProvider(
            Environment env, ObjectProvider<SearchProvider> searchProviders) throws Exception {
        SearchProvider cacheProvider = (SearchProvider) Class.forName("org.trex.webapi.TrexSQLSearchProvider")
            .getDeclaredConstructor(Environment.class).newInstance(env);
        return new CacheFirstSearchProvider(cacheProvider, searchProviders);
    }

    /**
     * Answers POST /vocabulary/{sourceKey}/search for sources whose vocabulary is in an
     * attached HANA catalog with a HANA full-text search. Registered after Spring
     * Security, so the caller is authenticated when the filter checks permissions.
     */
    @Bean
    public FilterRegistrationBean<ConceptSearchFilter> trexsqlConceptSearchFilter(
            Environment env, ApplicationContext ctx, ObjectProvider<ObjectMapper> mappers) throws Exception {
        ConceptSearchHandler handler = (ConceptSearchHandler) Class.forName("org.trex.webapi.TrexSQLSearchProvider")
            .getDeclaredConstructor(Environment.class).newInstance(env);
        Object authorizer = null;
        try {
            authorizer = ctx.getBean(Class.forName("org.ohdsi.webapi.security.authz.AuthorizationService"));
        } catch (Exception | LinkageError e) {
            log.warn("No WebAPI AuthorizationService available; concept searches stay with WebAPI", e);
        }
        FilterRegistrationBean<ConceptSearchFilter> reg = new FilterRegistrationBean<>(
            new ConceptSearchFilter(handler, mappers.getIfAvailable(ObjectMapper::new), authorizer));
        reg.addUrlPatterns("/vocabulary/*");
        reg.setName("trexsqlConceptSearchFilter");
        return reg;
    }

    /**
     * The batch table prefix WebAPI's JobRepository is configured with. Falls back
     * to the ohdsi schema, which is how application.yaml derives it by default.
     */
    static String resolveBatchTablePrefix(Environment env) {
        String prefix = env.getProperty("spring.batch.repository.tableprefix");
        if (prefix == null || prefix.isBlank()) {
            prefix = env.getProperty("spring.batch.repository.table-prefix");
        }
        if (prefix == null || prefix.isBlank()) {
            String schema = env.getProperty("datasource.ohdsi.schema", "webapi");
            prefix = schema + ".BATCH_";
        }
        return prefix;
    }

    /**
     * Whether WebAPI runs without security: anonymous access is allowed and none of
     * its sign-in methods ({@code security.auth.**.enabled}) is on, so nobody can be
     * a known user. Any other setup, or one that cannot be read, counts as secured.
     */
    public static boolean securityDisabled(Environment env) {
        if (!"true".equalsIgnoreCase(env.getProperty("security.allowAnonymousAccess", "true").trim())
                || !(env instanceof ConfigurableEnvironment)) {
            return false;
        }
        boolean known = false;
        for (PropertySource<?> source : ((ConfigurableEnvironment) env).getPropertySources()) {
            if (!(source instanceof EnumerablePropertySource)) {
                continue;
            }
            for (String name : ((EnumerablePropertySource<?>) source).getPropertyNames()) {
                String key = name.toLowerCase(Locale.ROOT).replace('_', '.').replace("-", "");
                if (key.startsWith("security.auth.") && key.endsWith(".enabled")) {
                    known = true;
                    String value = env.getProperty(name, "").trim();
                    if (!value.isEmpty() && !"false".equalsIgnoreCase(value)) {
                        return false;
                    }
                }
            }
        }
        return known;
    }

    @Bean
    public ServletRegistrationBean<HttpServlet> trexServlet(
            Environment env, ApplicationContext ctx) throws Exception {
        // Resolved once at startup: plugins sharing this process may change the
        // working directory later, which would redirect a relative path.
        String cachePath = Paths.get(env.getProperty("trexsql.cache-path", "./data/cache"))
                .toAbsolutePath().normalize().toString();
        String extensionsPath = env.getProperty("trexsql.extensions-path", "");

        Map<String, Object> config = new HashMap<>();
        config.put("cache-path", cachePath);
        if (extensionsPath != null && !extensionsPath.isEmpty()) {
            config.put("extensions-path", extensionsPath);
        }
        config.put("allow-unsigned-extensions", true);

        // Cache builds run outside Spring Batch, so they only reach WebAPI's job
        // overview if the plugin writes the batch rows itself. That needs the
        // shared DataSource and the same table prefix the JobRepository uses --
        // /job/execution reads <ohdsi-schema>.BATCH_* directly.
        try {
            config.put("webapi-datasource", ctx.getBean(javax.sql.DataSource.class));
            config.put("batch-table-prefix", resolveBatchTablePrefix(env));
        } catch (Exception e) {
            log.warn("No WebAPI DataSource available; cache builds will not appear in the job overview", e);
        }

        // Initialize TrexSQL engine via reflection (class from Clojure AOT)
        Class<?> trexClass = Class.forName("org.trex.Trexsql");
        trexClass.getMethod("init", Map.class).invoke(null, config);
        log.info("TrexSQL engine initialized with cache-path: {}", cachePath);

        // Create and configure servlet via reflection
        Class<?> servletClass = Class.forName("org.trex.TrexServlet");
        HttpServlet servlet = (HttpServlet) servletClass.getDeclaredConstructor().newInstance();

        // Look up SourceRepository by type (avoids compile-time dependency on WebAPI)
        Class<?> repoClass = Class.forName("org.ohdsi.webapi.source.SourceRepository");
        Object sourceRepo = ctx.getBean(repoClass);

        Map<String, Object> servletConfig = new HashMap<>();
        servletConfig.put("cache-path", cachePath);

        // WebAPI's permission checks (trexsql.identity). Looked up by name like
        // SourceRepository; a WebAPI without them leaves every check denying.
        try {
            Class<?> authzClass = Class.forName("org.ohdsi.webapi.security.authz.AuthorizationService");
            servletConfig.put("authorizer", ctx.getBean(authzClass));
        } catch (Exception | LinkageError e) {
            log.warn("No WebAPI AuthorizationService available; trexsql permission checks will deny", e);
        }
        boolean securityDisabled = securityDisabled(env);
        servletConfig.put("security-disabled", securityDisabled);
        if (securityDisabled) {
            log.warn("WebAPI has no sign-in method enabled; /trexsql/* is open to every caller");
        }

        servletClass.getMethod("initTrex", Object.class, Map.class)
            .invoke(servlet, sourceRepo, servletConfig);

        // /trex/* is the mount for the proxies to the trex node, served by this
        // same servlet: /trex/pythia/* is the Pythia agent-proxy
        // (trexsql.webapi/agent-proxy-handler, which also answers the
        // /trexsql/agent/* back-compat alias), and the rest of /trex/* is the
        // general proxy (trexsql.webapi/trex-proxy-handler).
        ServletRegistrationBean<HttpServlet> reg =
            new ServletRegistrationBean<>(servlet, "/trexsql/*", "/trex/*");
        reg.setLoadOnStartup(1);
        log.info("TrexSQL servlet registered at /trexsql/* and /trex/*");
        return reg;
    }

    // The TrexSQL servlet is a plain ServletRegistrationBean, so it runs outside
    // Spring MVC's OpenEntityManagerInView interceptor. Without a thread-bound
    // EntityManager, SourceRepository.findBySourceKey throws and the servlet
    // reports "Source not found". Bind an EntityManager for /trexsql/* requests,
    // and for the concept search filter in front of /vocabulary/*, the same way MVC does. The factory is supplied explicitly so the filter
    // does not rely on a runtime context lookup (unavailable in native-image).
    @Bean
    public FilterRegistrationBean<OpenEntityManagerInViewFilter> trexsqlOpenEntityManagerInViewFilter(
            EntityManagerFactory entityManagerFactory) {
        OpenEntityManagerInViewFilter filter = new OpenEntityManagerInViewFilter() {
            @Override
            protected EntityManagerFactory lookupEntityManagerFactory() {
                return entityManagerFactory;
            }
        };
        FilterRegistrationBean<OpenEntityManagerInViewFilter> reg =
            new FilterRegistrationBean<>(filter);
        reg.addUrlPatterns("/trexsql/*", "/trex/*", "/vocabulary/*");
        reg.setName("trexsqlOpenEntityManagerInViewFilter");
        reg.setOrder(Ordered.HIGHEST_PRECEDENCE);
        return reg;
    }
}
