package com.doorwatch.event;

import com.doorwatch.event.EventDtos.EventResponse;
import com.doorwatch.event.EventDtos.EventSyncRequest;
import com.doorwatch.event.EventDtos.ObservationDto;
import java.time.Duration;
import java.util.Comparator;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class EventService {

    /** His rule: anyone who shows up within 30 minutes of a flagged event counts as a return. */
    static final Duration RETURN_WINDOW = Duration.ofMinutes(30);

    private final DoorEventRepository repo;

    EventService(DoorEventRepository repo) {
        this.repo = repo;
    }

    /** Create or update an event. Safe to call again with the same id (the offline queue retries). */
    @Transactional
    public EventResponse sync(UUID id, EventSyncRequest req) {
        DoorEvent event = repo.findById(id).orElseGet(() -> new DoorEvent(id, req.startedAt(), req.status()));

        if (event.getStatus() != EventStatus.CLOSED) { // the family's decision is never overwritten by a late sync
            event.setStatus(req.status());
        }
        event.setEndedAt(req.endedAt());
        event.setRuleScore(req.ruleScore());
        event.setReasons(req.reasons());
        event.setCloudVerdict(req.cloudVerdict());
        event.setCloudReport(req.cloudReport());

        event.getObservations().clear();
        if (req.observations() != null) {
            // Frames can arrive out of order from the offline queue; the timeline is always kept in time order.
            req.observations().stream()
                    .sorted(Comparator.comparing(ObservationDto::capturedAt))
                    .forEach(o -> event.addObservation(o.toEntity()));
        }

        if (event.getReturnOfEventId() == null) {
            event.setReturnOfEventId(findEarlierFlaggedEvent(event));
        }
        return EventResponse.from(repo.save(event));
    }

    private UUID findEarlierFlaggedEvent(DoorEvent event) {
        List<DoorEvent> recent = repo.findByStartedAtBetweenAndStatusNotOrderByStartedAtDesc(
                event.getStartedAt().minus(RETURN_WINDOW), event.getStartedAt(), EventStatus.WATCHING);
        return recent.stream()
                .filter(e -> !e.getId().equals(event.getId()))
                .map(DoorEvent::getId)
                .findFirst()
                .orElse(null);
    }

    @Transactional(readOnly = true)
    public List<EventResponse> recent() {
        return repo.findTop50ByOrderByStartedAtDesc().stream().map(EventResponse::from).toList();
    }

    @Transactional(readOnly = true)
    public EventResponse get(UUID id) {
        return EventResponse.from(find(id));
    }

    @Transactional
    public EventResponse feedback(UUID id, FamilyFeedback feedback) {
        DoorEvent event = find(id);
        event.close(feedback);
        return EventResponse.from(event);
    }

    /**
     * The privacy rule: only a flagged visit may store anything in the cloud.
     * Throws 404 if the event doesn't exist, 409 if it's still a normal visit.
     */
    @Transactional(readOnly = true)
    public void requireCloudStorageAllowed(UUID id) {
        if (find(id).getStatus() == EventStatus.WATCHING) {
            throw new ResponseStatusException(HttpStatus.CONFLICT,
                    "Only flagged visits are stored in the cloud. This visit stays on the device.");
        }
    }

    private DoorEvent find(UUID id) {
        return repo.findById(id).orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "No event " + id));
    }
}
