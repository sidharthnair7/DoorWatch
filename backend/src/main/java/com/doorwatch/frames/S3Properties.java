package com.doorwatch.frames;

import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * doorwatch.s3.*: where frames go. Only the bucket and region live in config;
 * credentials come from the AWS default chain and never from this app's files.
 */
@ConfigurationProperties("doorwatch.s3")
public record S3Properties(String bucket, String region) {

    public S3Properties {
        bucket = bucket == null ? "" : bucket.trim();
        region = region == null || region.isBlank() ? "ca-central-1" : region.trim();
    }
}
