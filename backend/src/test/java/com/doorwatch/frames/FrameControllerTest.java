package com.doorwatch.frames;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.doorwatch.event.EventService;
import com.doorwatch.frames.FrameStorage.SignedLink;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.http.HttpStatus;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;
import org.springframework.web.server.ResponseStatusException;

/** The privacy rule is enforced before any upload link is made. */
@WebMvcTest(FrameController.class)
class FrameControllerTest {

    @Autowired
    MockMvcTester mvc;

    @MockitoBean
    FrameStorage storage;

    @MockitoBean
    EventService events;

    static final UUID ID = UUID.fromString("11111111-1111-1111-1111-111111111111");

    static SignedLink link(String key) {
        return new SignedLink(key, "https://example.test/put", "PUT", Map.of("content-type", "image/jpeg"), Instant.now());
    }

    @Test
    void normalVisitNeverGetsAnUploadLink() {
        doThrow(new ResponseStatusException(HttpStatus.CONFLICT, "stays on the device")).when(events).requireCloudStorageAllowed(ID);
        assertThat(mvc.post().uri("/api/events/{id}/frames/0/upload-link", ID)).hasStatus(HttpStatus.CONFLICT);
        verify(storage, never()).uploadLink(anyString(), anyString());
    }

    @Test
    void flaggedVisitGetsAFrameUploadLink() {
        String key = FrameStorage.frameKey(ID, 0);
        when(storage.uploadLink(key, "image/jpeg")).thenReturn(link(key));
        assertThat(mvc.post().uri("/api/events/{id}/frames/0/upload-link", ID)).hasStatusOk()
                .bodyJson().extractingPath("$.key").isEqualTo(key);
        verify(events).requireCloudStorageAllowed(ID);
    }

    @Test
    void reportUploadFollowsTheSameRule() {
        doThrow(new ResponseStatusException(HttpStatus.CONFLICT, "stays on the device")).when(events).requireCloudStorageAllowed(ID);
        assertThat(mvc.post().uri("/api/events/{id}/report/upload-link", ID)).hasStatus(HttpStatus.CONFLICT);
        verify(storage, never()).uploadLink(anyString(), anyString());
    }

    @Test
    void unknownEventIs404() {
        doThrow(new ResponseStatusException(HttpStatus.NOT_FOUND, "no event")).when(events).requireCloudStorageAllowed(ID);
        assertThat(mvc.post().uri("/api/events/{id}/frames/0/upload-link", ID)).hasStatus(HttpStatus.NOT_FOUND);
    }

    @Test
    void frameNumberOutOfRangeIs400() {
        assertThat(mvc.post().uri("/api/events/{id}/frames/9999/upload-link", ID)).hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void viewLinkNeedsAKey() {
        assertThat(mvc.get().uri("/api/frames/view-link")).hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void errorsComeBackAsProblemJson() {
        doThrow(new ResponseStatusException(HttpStatus.CONFLICT, "stays on the device")).when(events).requireCloudStorageAllowed(ID);
        assertThat(mvc.post().uri("/api/events/{id}/frames/0/upload-link", ID))
                .hasStatus(HttpStatus.CONFLICT)
                .hasContentType("application/problem+json");
    }
}
