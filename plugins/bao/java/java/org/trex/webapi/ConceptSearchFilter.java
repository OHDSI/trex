package org.trex.webapi;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.lang.reflect.Method;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Collection;
import java.util.Map;
import java.util.function.Predicate;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ReadListener;
import jakarta.servlet.ServletException;
import jakarta.servlet.ServletInputStream;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import org.ohdsi.vocabulary.Concept;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * Answers {@code POST /vocabulary/{sourceKey}/search} through a {@link ConceptSearchHandler} for the sources it
 * serves, instead of WebAPI's own search, which evaluates a LIKE over the whole concept table on the source.
 *
 * <p>The request is handled only when the caller passes the endpoint's own check (read:source or write:source,
 * or read access to the source). Everything else, including callers that fail it, continues to WebAPI unchanged.
 */
public class ConceptSearchFilter extends OncePerRequestFilter {

    private static final Logger log = LoggerFactory.getLogger(ConceptSearchFilter.class);
    private static final Pattern SEARCH_PATH = Pattern.compile("^/vocabulary/([^/]+)/search/?$");
    private static final int MAX_BODY_BYTES = 1 << 20;

    private final ConceptSearchHandler handler;
    private final ObjectMapper mapper;
    private final Predicate<String> mayReadSource;

    /**
     * authorizer is WebAPI's AuthorizationService; without one, or when its permission methods cannot be found,
     * no request is handled.
     */
    public ConceptSearchFilter(ConceptSearchHandler handler, ObjectMapper mapper, Object authorizer) {
        this(handler, mapper, sourceReadCheck(authorizer));
    }

    /** mayReadSource answers the endpoint's permission check for a source key; null handles no request. */
    ConceptSearchFilter(ConceptSearchHandler handler, ObjectMapper mapper, Predicate<String> mayReadSource) {
        this.handler = handler;
        this.mapper = mapper;
        this.mayReadSource = mayReadSource;
    }

    private static Predicate<String> sourceReadCheck(Object authorizer) {
        if (authorizer == null) {
            return null;
        }
        try {
            Class<?> type = Class.forName("org.ohdsi.webapi.security.authz.AuthorizationService");
            @SuppressWarnings({"unchecked", "rawtypes"})
            Class<Enum> accessType = (Class<Enum>) Class.forName("org.ohdsi.webapi.security.authz.access.AccessType");
            Method isPermitted = type.getMethod("isPermitted", String.class);
            Method hasSourceAccess = type.getMethod("hasSourceAccess", String.class, accessType);
            Object read = Enum.valueOf(accessType, "READ");
            return sourceKey -> {
                try {
                    return Boolean.TRUE.equals(isPermitted.invoke(authorizer, "read:source"))
                            || Boolean.TRUE.equals(isPermitted.invoke(authorizer, "write:source"))
                            || Boolean.TRUE.equals(hasSourceAccess.invoke(authorizer, sourceKey, read));
                } catch (ReflectiveOperationException | RuntimeException e) {
                    log.debug("Permission check for source {} failed", sourceKey, e);
                    return false;
                }
            };
        } catch (ReflectiveOperationException | LinkageError | IllegalArgumentException e) {
            log.warn("WebAPI permission checks unavailable; concept searches stay with WebAPI", e);
            return null;
        }
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return mayReadSource == null || !"POST".equals(request.getMethod()) || sourceKey(request) == null;
    }

    static String sourceKey(HttpServletRequest request) {
        String path = request.getRequestURI().substring(request.getContextPath().length());
        Matcher m = SEARCH_PATH.matcher(path);
        return m.matches() ? URLDecoder.decode(m.group(1), StandardCharsets.UTF_8) : null;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String sourceKey = sourceKey(request);
        if (!mayReadSource.test(sourceKey)) {
            chain.doFilter(request, response);
            return;
        }
        byte[] body = request.getInputStream().readAllBytes();
        Collection<Concept> concepts = null;
        if (body.length <= MAX_BODY_BYTES) {
            try {
                Map<String, Object> search = mapper.readValue(body, new TypeReference<Map<String, Object>>() {});
                concepts = handler.search(sourceKey, search);
            } catch (Exception e) {
                log.warn("Concept search for source {} failed; continuing with WebAPI's search", sourceKey, e);
            }
        }
        if (concepts == null) {
            chain.doFilter(new BufferedBodyRequest(request, body), response);
            return;
        }
        response.setStatus(HttpServletResponse.SC_OK);
        response.setContentType("application/json");
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        mapper.writeValue(response.getOutputStream(), concepts);
    }

    /** The request with its already-read body, for the rest of the chain. */
    static final class BufferedBodyRequest extends HttpServletRequestWrapper {
        private final byte[] body;

        BufferedBodyRequest(HttpServletRequest request, byte[] body) {
            super(request);
            this.body = body;
        }

        @Override
        public ServletInputStream getInputStream() {
            ByteArrayInputStream in = new ByteArrayInputStream(body);
            return new ServletInputStream() {
                @Override
                public boolean isFinished() {
                    return in.available() == 0;
                }

                @Override
                public boolean isReady() {
                    return true;
                }

                @Override
                public void setReadListener(ReadListener listener) {
                    throw new UnsupportedOperationException();
                }

                @Override
                public int read() {
                    return in.read();
                }

                @Override
                public int read(byte[] b, int off, int len) {
                    return in.read(b, off, len);
                }
            };
        }

        @Override
        public java.io.BufferedReader getReader() {
            return new java.io.BufferedReader(new java.io.InputStreamReader(getInputStream(), StandardCharsets.UTF_8));
        }

        @Override
        public int getContentLength() {
            return body.length;
        }

        @Override
        public long getContentLengthLong() {
            return body.length;
        }
    }
}
