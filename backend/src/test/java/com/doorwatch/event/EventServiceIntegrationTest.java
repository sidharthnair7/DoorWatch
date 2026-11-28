package com.doorwatch.event;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.doorwatch.event.EventDtos.EventResponse;
import com.doorwatch.event.EventDtos.EventSyncRequest;
import com.doorwatch.event.EventDtos.ObservationDto;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;
import org.springframework.boot.testcontainers.service.connection.ServiceConnection;
import org.springframework.context.annotation.Import;
import org.springframework.web.server.ResponseStatusException;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

/** Service + JPA against a real Postgres 17 in Docker, the same database the app uses. */
@DataJpaTest(showSql = false)
@Testcontainers
@Import(EventService.class)
class EventServiceIntegrationTest {

    @Container
    @ServiceConnection
    static PostgreSQLContainer postgres = new PostgreSQLContainer("postgres:17");

    @Autowired
    EventService service;

    @Autowired
    DoorEventRepository repo;

    static final Instant T0 = Instant.parse("2026-11-28T06:04:00Z");

    static ObservationDto obs(Instant at, Location where) {
        return new ObservationDto(at, where, false, false, false, false, InferenceSource.ON_DEVICE, null);
    }

    static EventSyncRequest req(Instant start, EventStatus status, List<ObservationDto> observations) {
        return new EventSyncRequest(start, null, status, 50, "test", null, null, observations);
    }

    @Test
    void syncingTheSameEventTwiceKeepsOneEventAndReplacesItsTimeline() {
        UUID id = UUID.randomUUID();
        service.sync(id, req(T0, EventStatus.WATCHING, List.of(obs(T0, Location.DOOR), obs(T0.plusSeconds(2), Location.DOOR))));
        EventResponse again = service.sync(id, req(T0, EventStatus.FLAGGED,
                List.of(obs(T0, Location.DOOR), obs(T0.plusSeconds(2), Location.DOOR), obs(T0.plusSeconds(4), Location.SIDE))));

        assertThat(repo.count()).isEqualTo(1);
        assertThat(again.status()).isEqualTo(EventStatus.FLAGGED);
        assertThat(again.observations()).hasSize(3); // replaced, not 2 + 3
    }

    @Test
    void timelineComesBackInTimeOrder() {
        UUID id = UUID.randomUUID();
        service.sync(id, req(T0, EventStatus.WATCHING,
                List.of(obs(T0.plusSeconds(4), Location.SIDE), obs(T0, Location.DOOR), obs(T0.plusSeconds(2), Location.DOOR))));
        repo.flush();
        List<Location> order = service.get(id).observations().stream().map(ObservationDto::location).toList();
        assertThat(order).containsExactly(Location.DOOR, Location.DOOR, Location.SIDE);
    }

    @Test
    void visitWithin30MinutesOfAFlaggedOneIsLinkedAsAReturn() {
        UUID first = UUID.randomUUID();
        service.sync(first, req(T0, EventStatus.FLAGGED, List.of()));
        EventResponse back = service.sync(UUID.randomUUID(), req(T0.plusSeconds(20 * 60), EventStatus.WATCHING, List.of()));
        assertThat(back.returnOfEventId()).isEqualTo(first);
    }

    @Test
    void visitAfter30MinutesIsNotLinked() {
        service.sync(UUID.randomUUID(), req(T0, EventStatus.FLAGGED, List.of()));
        EventResponse later = service.sync(UUID.randomUUID(), req(T0.plusSeconds(31 * 60), EventStatus.WATCHING, List.of()));
        assertThat(later.returnOfEventId()).isNull();
    }

    @Test
    void anEarlierNormalVisitDoesNotCountAsAReturn() {
        service.sync(UUID.randomUUID(), req(T0, EventStatus.WATCHING, List.of()));
        EventResponse next = service.sync(UUID.randomUUID(), req(T0.plusSeconds(60), EventStatus.WATCHING, List.of()));
        assertThat(next.returnOfEventId()).isNull();
    }

    @Test
    void aVisitIsNeverLinkedToItself() {
        UUID id = UUID.randomUUID();
        service.sync(id, req(T0, EventStatus.FLAGGED, List.of()));
        assertThat(service.sync(id, req(T0, EventStatus.FLAGGED, List.of())).returnOfEventId()).isNull();
    }

    @Test
    void familyFeedbackClosesTheEventAndALateSyncCannotReopenIt() {
        UUID id = UUID.randomUUID();
        service.sync(id, req(T0, EventStatus.ALERTED, List.of()));
        service.feedback(id, FamilyFeedback.REAL);
        EventResponse late = service.sync(id, req(T0, EventStatus.FLAGGED, List.of()));
        assertThat(late.status()).isEqualTo(EventStatus.CLOSED);
        assertThat(late.familyFeedback()).isEqualTo(FamilyFeedback.REAL);
    }

    @Test
    void feedbackOnAMissingEventIs404() {
        assertThatThrownBy(() -> service.feedback(UUID.randomUUID(), FamilyFeedback.FINE)).isInstanceOf(ResponseStatusException.class);
    }

    @Test
    void normalVisitIsNotAllowedToStoreInTheCloud() {
        UUID id = UUID.randomUUID();
        service.sync(id, req(T0, EventStatus.WATCHING, List.of()));
        assertThatThrownBy(() -> service.requireCloudStorageAllowed(id))
                .isInstanceOfSatisfying(ResponseStatusException.class, e -> assertThat(e.getStatusCode().value()).isEqualTo(409));
    }

    @Test
    void flaggedVisitIsAllowedToStoreInTheCloud() {
        UUID id = UUID.randomUUID();
        service.sync(id, req(T0, EventStatus.FLAGGED, List.of()));
        service.requireCloudStorageAllowed(id); // no exception
    }

    @Test
    void cloudStorageCheckOnAMissingEventIs404() {
        assertThatThrownBy(() -> service.requireCloudStorageAllowed(UUID.randomUUID()))
                .isInstanceOfSatisfying(ResponseStatusException.class, e -> assertThat(e.getStatusCode().value()).isEqualTo(404));
    }

    @Test
    void databaseRejectsAScoreOutside0To100EvenIfValidationIsBypassed() {
        UUID id = UUID.randomUUID();
        DoorEvent bad = new DoorEvent(id, T0, EventStatus.WATCHING);
        bad.setRuleScore(150);
        assertThatThrownBy(() -> repo.saveAndFlush(bad)).isInstanceOf(org.springframework.dao.DataIntegrityViolationException.class);
    }

    @Test
    void recentListsNewestFirst() {
        service.sync(UUID.randomUUID(), req(T0, EventStatus.WATCHING, List.of()));
        service.sync(UUID.randomUUID(), req(T0.plusSeconds(3600), EventStatus.WATCHING, List.of()));
        List<EventResponse> recent = service.recent();
        assertThat(recent.get(0).startedAt()).isAfter(recent.get(1).startedAt());
    }
}
