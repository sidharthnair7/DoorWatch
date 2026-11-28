package com.doorwatch.event;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotNull;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

/** Request and response shapes for the event API. */
public final class EventDtos {
    private EventDtos() {}

    public record ObservationDto(
            @NotNull Instant capturedAt,
            Location location,
            Boolean carryingPackage,
            Boolean rangBell,
            Boolean triedHandle,
            Boolean lookingInWindow,
            InferenceSource inferenceSource,
            String frameKey) {

        static ObservationDto from(Observation o) {
            return new ObservationDto(o.getCapturedAt(), o.getLocation(), o.getCarryingPackage(), o.getRangBell(),
                    o.getTriedHandle(), o.getLookingInWindow(), o.getInferenceSource(), o.getFrameKey());
        }

        Observation toEntity() {
            return new Observation(capturedAt, location, carryingPackage, rangBell, triedHandle, lookingInWindow,
                    inferenceSource, frameKey);
        }
    }

    /** What the browser sends when it syncs an event (now, or later from the offline queue). */
    public record EventSyncRequest(
            @NotNull Instant startedAt,
            Instant endedAt,
            @NotNull EventStatus status,
            @Min(0) @Max(100) int ruleScore,
            String reasons,
            CloudVerdict cloudVerdict,
            String cloudReport,
            @Valid List<ObservationDto> observations) {}

    public record FeedbackRequest(@NotNull FamilyFeedback feedback) {}

    public record EventResponse(
            UUID id,
            Instant startedAt,
            Instant endedAt,
            EventStatus status,
            int ruleScore,
            String reasons,
            UUID returnOfEventId,
            CloudVerdict cloudVerdict,
            String cloudReport,
            FamilyFeedback familyFeedback,
            List<ObservationDto> observations) {

        static EventResponse from(DoorEvent e) {
            return new EventResponse(e.getId(), e.getStartedAt(), e.getEndedAt(), e.getStatus(), e.getRuleScore(),
                    e.getReasons(), e.getReturnOfEventId(), e.getCloudVerdict(), e.getCloudReport(),
                    e.getFamilyFeedback(), e.getObservations().stream().map(ObservationDto::from).toList());
        }
    }
}
