package com.doorwatch.frames;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.presigner.S3Presigner;

@Configuration
public class S3Config {

    /**
     * No credentials are passed here on purpose: the SDK's default chain finds them
     * (AWS_PROFILE / env vars / ~/.aws). They are only looked up when a link is signed,
     * so the app still starts on a machine with no AWS setup.
     */
    @Bean
    S3Presigner s3Presigner(@Value("${doorwatch.s3.region}") String region) {
        return S3Presigner.builder().region(Region.of(region)).build();
    }

    @Bean
    FrameStorage frameStorage(S3Presigner presigner, @Value("${doorwatch.s3.bucket:}") String bucket) {
        return new FrameStorage(presigner, bucket);
    }
}
