package com.doorwatch.frames;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.doorwatch.event.DoorEvent;
import com.doorwatch.event.DoorEventRepository;
import com.doorwatch.event.EventStatus;
import com.doorwatch.frames.FrameStorage.SignedLink;
import java.time.Instant;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.http.HttpStatus;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

/** The privacy rule lives here: only flagged visits get a cloud upload link. */
@WebMvcTest(FrameController.class)
class FrameControllerTest {

    @Autowired
    MockMvcTester mvc;

    @MockitoBean
    FrameStorage storage;

    @MockitoBean
    DoorEventRepository events;

    static final UUID ID = UUID.fromString("11111111-1111-1111-1111-111111111111");

    private void eventWithStatus(EventStatus status) {
        when(events.findById(ID)).thenReturn(Optional.of(new DoorEvent(ID, Instant.now(), status)));
    }

    @Test
    void normalVisitNeverGetsAnUploadLink() {
        eventWithStatus(EventStatus.WATCHING);
        assertThat(mvc.post().uri("/api/events/{id}/frames/0/upload-link", ID)).hasStatus(HttpStatus.CONFLICT);
        verify(storage, never()).uploadLink(anyString(), anyString());
    }

    @Test
    void flaggedVisitGetsAFrameUploadLink() {
        eventWithStatus(EventStatus.FLAGGED);
        String key = FrameStorage.frameKey(ID, 0);
        when(storage.uploadLink(key, "image/jpeg"))
                .thenReturn(new SignedLink(key, "https://example.test/put", "PUT", Map.of("content-type", "image/jpeg"), Instant.now()));
        assertThat(mvc.post().uri("/api/events/{id}/frames/0/upload-link", ID)).hasStatusOk()
                .bodyJson().extractingPath("$.key").isEqualTo(key);
    }

    @Test
    void alertedAndClosedVisitsCanStillUpload() {
        for (EventStatus s : new EventStatus[] {EventStatus.CLOUD_REVIEWED, EventStatus.ALERTED, EventStatus.CLOSED}) {
            eventWithStatus(s);
            when(storage.uploadLink(anyString(), anyString()))
                    .thenReturn(new SignedLink("k", "u", "PUT", Map.of(), Instant.now()));
            assertThat(mvc.post().uri("/api/events/{id}/frames/1/upload-link", ID)).as(s.name()).hasStatusOk();
        }
    }

    @Test
    void reportUploadFollowsTheSameRule() {
        eventWithStatus(EventStatus.WATCHING);
        assertThat(mvc.post().uri("/api/events/{id}/report/upload-link", ID)).hasStatus(HttpStatus.CONFLICT);
    }

    @Test
    void unknownEventIs404() {
        when(events.findById(ID)).thenReturn(Optional.empty());
        assertThat(mvc.post().uri("/api/events/{id}/frames/0/upload-link", ID)).hasStatus(HttpStatus.NOT_FOUND);
    }

    @Test
    void frameNumberOutOfRangeIs400() {
        eventWithStatus(EventStatus.FLAGGED);
        assertThat(mvc.post().uri("/api/events/{id}/frames/9999/upload-link", ID)).hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void viewLinkNeedsAKey() {
        assertThat(mvc.get().uri("/api/frames/view-link")).hasStatus(HttpStatus.BAD_REQUEST);
    }
}
