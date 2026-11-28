package com.doorwatch.frames;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.doorwatch.frames.FrameStorage.SignedLink;
import java.time.Duration;
import java.time.Instant;
import java.util.UUID;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.web.server.ResponseStatusException;
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials;
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.presigner.S3Presigner;

/** Signing happens locally, so these run with no AWS account and no network. Keys below are fake. */
class FrameStorageTest {

    static S3Presigner presigner;
    static final UUID EVENT = UUID.fromString("11111111-2222-3333-4444-555555555555");

    @BeforeAll
    static void setUp() {
        presigner = S3Presigner.builder()
                .region(Region.CA_CENTRAL_1)
                .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("AKIAFAKEFAKEFAKE", "fake-secret")))
                .build();
    }

    @AfterAll
    static void tearDown() {
        presigner.close();
    }

    @Test
    void frameKeyFollowsTheLayout() {
        assertThat(FrameStorage.frameKey(EVENT, 7)).isEqualTo("frames/" + EVENT + "/7.jpg");
        assertThat(FrameStorage.reportKey(EVENT)).isEqualTo("incidents/" + EVENT + "/report.json");
    }

    @Test
    void frameNumberOutOfRangeIsRejected() {
        assertThatThrownBy(() -> FrameStorage.frameKey(EVENT, -1)).isInstanceOf(ResponseStatusException.class);
        assertThatThrownBy(() -> FrameStorage.frameKey(EVENT, FrameStorage.MAX_FRAMES_PER_EVENT)).isInstanceOf(ResponseStatusException.class);
    }

    @Test
    void uploadLinkPointsAtTheBucketAndKeyAndExpiresInTenMinutes() {
        FrameStorage storage = new FrameStorage(presigner, "doorwatch-test");
        Instant before = Instant.now();
        SignedLink link = storage.uploadLink(FrameStorage.frameKey(EVENT, 0), "image/jpeg");

        assertThat(link.method()).isEqualTo("PUT");
        assertThat(link.url()).contains("doorwatch-test").contains("ca-central-1").contains("frames/" + EVENT + "/0.jpg");
        assertThat(link.url()).contains("X-Amz-Expires=600");
        assertThat(link.expiresAt()).isBetween(before.plus(Duration.ofMinutes(9)), before.plus(Duration.ofMinutes(11)));
    }

    @Test
    void uploadLinkTellsTheBrowserToSendTheSignedContentType() {
        SignedLink link = new FrameStorage(presigner, "doorwatch-test").uploadLink(FrameStorage.frameKey(EVENT, 0), "image/jpeg");
        assertThat(link.headers()).containsEntry("content-type", "image/jpeg");
        assertThat(link.headers().keySet()).noneMatch(h -> h.equalsIgnoreCase("host"));
    }

    @Test
    void linksNeverContainTheSecretKey() {
        SignedLink link = new FrameStorage(presigner, "doorwatch-test").uploadLink(FrameStorage.frameKey(EVENT, 0), "image/jpeg");
        assertThat(link.url()).doesNotContain("fake-secret");
    }

    @Test
    void viewLinkWorksForFramesAndReports() {
        FrameStorage storage = new FrameStorage(presigner, "doorwatch-test");
        assertThat(storage.viewLink("frames/" + EVENT + "/12.jpg").method()).isEqualTo("GET");
        assertThat(storage.viewLink("incidents/" + EVENT + "/report.json").url()).contains("report.json");
    }

    @Test
    void viewLinkRefusesKeysOutsideTheLayout() {
        FrameStorage storage = new FrameStorage(presigner, "doorwatch-test");
        for (String bad : new String[] {
                "secrets/aws.txt",
                "frames/../incidents/x/report.json",
                "frames/" + EVENT + "/1.png",
                "frames/not-a-uuid/1.jpg",
                "",
        }) {
            assertThatThrownBy(() -> storage.viewLink(bad)).as(bad).isInstanceOf(ResponseStatusException.class);
        }
        assertThatThrownBy(() -> storage.viewLink(null)).isInstanceOf(ResponseStatusException.class);
    }

    @Test
    void withoutABucketItSaysSoInsteadOfCrashing() {
        FrameStorage storage = new FrameStorage(presigner, "  ");
        assertThat(storage.isConfigured()).isFalse();
        assertThatThrownBy(() -> storage.uploadLink(FrameStorage.frameKey(EVENT, 0), "image/jpeg"))
                .isInstanceOf(ResponseStatusException.class)
                .hasMessageContaining("Frames stay on this device");
    }
}
