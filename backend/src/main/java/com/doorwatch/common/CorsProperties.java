package com.doorwatch.common;

import java.util.List;
import org.springframework.boot.context.properties.ConfigurationProperties;

/** doorwatch.cors.allowed-origins: which web origins may call the API. */
@ConfigurationProperties("doorwatch.cors")
public record CorsProperties(List<String> allowedOrigins) {

    public CorsProperties {
        allowedOrigins = allowedOrigins == null ? List.of() : List.copyOf(allowedOrigins);
    }
}
