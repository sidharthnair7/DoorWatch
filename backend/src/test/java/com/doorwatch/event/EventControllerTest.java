package com.doorwatch.event;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.doorwatch.event.EventDtos.EventResponse;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

/** Web layer only: request validation and status codes. The service is mocked. */
@WebMvcTest(EventController.class)
class EventControllerTest {

    @Autowired
    MockMvcTester mvc;

    @MockitoBean
    EventService service;

    static final UUID ID = UUID.fromString("11111111-1111-1111-1111-111111111111");

    static EventResponse response(EventStatus status) {
        return new EventResponse(ID, Instant.parse("2026-11-28T06:04:00Z"), null, status, 78, "no bell", null, null, null, null, List.of());
    }

    @Test
    void validSyncReturns200AndCallsTheService() {
        when(service.sync(eq(ID), any())).thenReturn(response(EventStatus.FLAGGED));
        assertThat(mvc.put().uri("/api/events/{id}", ID).contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"startedAt":"2026-11-28T06:04:00Z","status":"FLAGGED","ruleScore":78,
                         "observations":[{"capturedAt":"2026-11-28T06:04:10Z","location":"SIDE","inferenceSource":"ON_DEVICE"}]}
                        """))
                .hasStatusOk()
                .bodyJson().extractingPath("$.status").isEqualTo("FLAGGED");
        verify(service).sync(eq(ID), any());
    }

    @Test
    void scoreAbove100IsRejected() {
        assertThat(mvc.put().uri("/api/events/{id}", ID).contentType(MediaType.APPLICATION_JSON)
                .content("{\"startedAt\":\"2026-11-28T06:04:00Z\",\"status\":\"FLAGGED\",\"ruleScore\":150}"))
                .hasStatus(HttpStatus.BAD_REQUEST);
        verify(service, never()).sync(any(), any());
    }

    @Test
    void validationErrorsSayWhichFieldFailed() {
        assertThat(mvc.put().uri("/api/events/{id}", ID).contentType(MediaType.APPLICATION_JSON)
                .content("{\"startedAt\":\"2026-11-28T06:04:00Z\",\"status\":\"FLAGGED\",\"ruleScore\":150}"))
                .hasStatus(HttpStatus.BAD_REQUEST)
                .hasContentType("application/problem+json")
                .bodyJson().extractingPath("$.errors.ruleScore").isNotNull();
    }

    @Test
    void negativeScoreIsRejected() {
        assertThat(mvc.put().uri("/api/events/{id}", ID).contentType(MediaType.APPLICATION_JSON)
                .content("{\"startedAt\":\"2026-11-28T06:04:00Z\",\"status\":\"FLAGGED\",\"ruleScore\":-1}"))
                .hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void missingStartTimeIsRejected() {
        assertThat(mvc.put().uri("/api/events/{id}", ID).contentType(MediaType.APPLICATION_JSON)
                .content("{\"status\":\"FLAGGED\",\"ruleScore\":10}"))
                .hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void missingStatusIsRejected() {
        assertThat(mvc.put().uri("/api/events/{id}", ID).contentType(MediaType.APPLICATION_JSON)
                .content("{\"startedAt\":\"2026-11-28T06:04:00Z\",\"ruleScore\":10}"))
                .hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void unknownStatusValueIsRejected() {
        assertThat(mvc.put().uri("/api/events/{id}", ID).contentType(MediaType.APPLICATION_JSON)
                .content("{\"startedAt\":\"2026-11-28T06:04:00Z\",\"status\":\"PANIC\",\"ruleScore\":10}"))
                .hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void observationWithoutTimeIsRejected() {
        assertThat(mvc.put().uri("/api/events/{id}", ID).contentType(MediaType.APPLICATION_JSON)
                .content("{\"startedAt\":\"2026-11-28T06:04:00Z\",\"status\":\"WATCHING\",\"ruleScore\":0,\"observations\":[{\"location\":\"DOOR\"}]}"))
                .hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void badIdInThePathIsRejected() {
        assertThat(mvc.put().uri("/api/events/not-a-uuid").contentType(MediaType.APPLICATION_JSON)
                .content("{\"startedAt\":\"2026-11-28T06:04:00Z\",\"status\":\"WATCHING\",\"ruleScore\":0}"))
                .hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void malformedJsonIsRejected() {
        assertThat(mvc.put().uri("/api/events/{id}", ID).contentType(MediaType.APPLICATION_JSON).content("{not json"))
                .hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void feedbackNeedsAValue() {
        assertThat(mvc.post().uri("/api/events/{id}/feedback", ID).contentType(MediaType.APPLICATION_JSON).content("{}"))
                .hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void feedbackFineClosesTheEvent() {
        when(service.feedback(ID, FamilyFeedback.FINE)).thenReturn(response(EventStatus.CLOSED));
        assertThat(mvc.post().uri("/api/events/{id}/feedback", ID).contentType(MediaType.APPLICATION_JSON).content("{\"feedback\":\"FINE\"}"))
                .hasStatusOk()
                .bodyJson().extractingPath("$.status").isEqualTo("CLOSED");
    }

    @Test
    void listReturnsRecentEvents() {
        when(service.recent()).thenReturn(List.of(response(EventStatus.ALERTED)));
        assertThat(mvc.get().uri("/api/events")).hasStatusOk()
                .bodyJson().extractingPath("$[0].status").isEqualTo("ALERTED");
    }
}
