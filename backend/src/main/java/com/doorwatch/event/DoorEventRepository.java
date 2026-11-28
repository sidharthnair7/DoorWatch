package com.doorwatch.event;

import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;

public interface DoorEventRepository extends JpaRepository<DoorEvent, UUID> {
    List<DoorEvent> findTop50ByOrderByStartedAtDesc();

    /** Flagged-or-later events that started in a window: used for the 30-minute "came back" rule. */
    List<DoorEvent> findByStartedAtBetweenAndStatusNotOrderByStartedAtDesc(Instant from, Instant to, EventStatus excluded);
}
