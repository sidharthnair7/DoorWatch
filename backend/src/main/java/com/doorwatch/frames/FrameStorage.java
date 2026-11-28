package com.doorwatch.frames;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;
import software.amazon.awssdk.services.s3.model.GetObjectRequest;
import software.amazon.awssdk.services.s3.model.PutObjectRequest;
import software.amazon.awssdk.services.s3.presigner.S3Presigner;
import software.amazon.awssdk.services.s3.presigner.model.GetObjectPresignRequest;
import software.amazon.awssdk.services.s3.presigner.model.PresignedGetObjectRequest;
import software.amazon.awssdk.services.s3.presigner.model.PresignedPutObjectRequest;
import software.amazon.awssdk.services.s3.presigner.model.PutObjectPresignRequest;

/**
 * Makes short-lived signed links so the browser can upload and view frames
 * without ever holding AWS keys. The server chooses every key.
 *
 * Key layout: frames/{eventId}/{seq}.jpg      (bucket rule deletes after 7 days)
 *             incidents/{eventId}/report.json (bucket rule deletes after 90 days)
 */
public class FrameStorage {

    static final Duration LINK_LIFETIME = Duration.ofMinutes(10);
    static final int MAX_FRAMES_PER_EVENT = 500;
    private static final Pattern VIEWABLE_KEY =
            Pattern.compile("^(frames/[0-9a-f-]{36}/\\d{1,3}\\.jpg|incidents/[0-9a-f-]{36}/report\\.json)$");

    private final S3Presigner presigner;
    private final String bucket;

    public FrameStorage(S3Presigner presigner, String bucket) {
        this.presigner = presigner;
        this.bucket = bucket == null ? "" : bucket.trim();
    }

    public record SignedLink(String key, String url, String method, Map<String, String> headers, Instant expiresAt) {}

    public static String frameKey(UUID eventId, int seq) {
        if (seq < 0 || seq >= MAX_FRAMES_PER_EVENT) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Frame number out of range");
        }
        return "frames/" + eventId + "/" + seq + ".jpg";
    }

    public static String reportKey(UUID eventId) {
        return "incidents/" + eventId + "/report.json";
    }

    public boolean isConfigured() {
        return !bucket.isEmpty();
    }

    public SignedLink uploadLink(String key, String contentType) {
        requireConfigured();
        PutObjectRequest put = PutObjectRequest.builder().bucket(bucket).key(key).contentType(contentType).build();
        PresignedPutObjectRequest signed = presigner.presignPutObject(
                PutObjectPresignRequest.builder().signatureDuration(LINK_LIFETIME).putObjectRequest(put).build());
        return new SignedLink(key, signed.url().toExternalForm(), "PUT", browserHeaders(signed.signedHeaders()), signed.expiration());
    }

    public SignedLink viewLink(String key) {
        requireConfigured();
        if (key == null || !VIEWABLE_KEY.matcher(key).matches()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Not a Doorwatch frame or report key");
        }
        GetObjectRequest get = GetObjectRequest.builder().bucket(bucket).key(key).build();
        PresignedGetObjectRequest signed = presigner.presignGetObject(
                GetObjectPresignRequest.builder().signatureDuration(LINK_LIFETIME).getObjectRequest(get).build());
        return new SignedLink(key, signed.url().toExternalForm(), "GET", Map.of(), signed.expiration());
    }

    /** Headers the browser must send exactly, or S3 rejects the upload. The browser adds Host itself. */
    private static Map<String, String> browserHeaders(Map<String, List<String>> signedHeaders) {
        return signedHeaders.entrySet().stream()
                .filter(e -> !e.getKey().equalsIgnoreCase("host"))
                .collect(Collectors.toMap(Map.Entry::getKey, e -> String.join(",", e.getValue())));
    }

    private void requireConfigured() {
        if (!isConfigured()) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                    "S3 is not set up yet (set DOORWATCH_S3_BUCKET). Frames stay on this device.");
        }
    }
}
