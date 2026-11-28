package com.doorwatch.frames;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.presigner.S3Presigner;

@Configuration
class S3Config {

    /**
     * No credentials are passed here on purpose: the SDK's default chain finds them
     * (AWS_PROFILE / env vars / ~/.aws). They are only looked up when a link is signed,
     * so the app still starts on a machine with no AWS setup.
     */
    @Bean(destroyMethod = "close")
    S3Presigner s3Presigner(S3Properties props) {
        return S3Presigner.builder().region(Region.of(props.region())).build();
    }

    @Bean
    FrameStorage frameStorage(S3Presigner presigner, S3Properties props) {
        return new FrameStorage(presigner, props.bucket());
    }
}
