package com.doorwatch.event;

import jakarta.persistence.*;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/** One visit at the door: a timeline of observations plus the decision made about it. */
@Entity
@Table(name = "door_event")
public class DoorEvent {

    @Id
    private UUID id; // created by the browser, so offline events keep their id when they sync

    @Column(nullable = false)
    private Instant startedAt;

    private Instant endedAt;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private EventStatus status;

    /** Score from the rules (0-100), not from the model. */
    private int ruleScore;

    /** Plain-language reasons the rules gave, e.g. "no bell; went to the side; returned". */
    @Column(length = 1000)
    private String reasons;

    /** Set when this visit started within 30 minutes of an earlier flagged event. */
    private UUID returnOfEventId;

    @Enumerated(EnumType.STRING)
    private CloudVerdict cloudVerdict;

    @Column(columnDefinition = "text")
    private String cloudReport;

    @Enumerated(EnumType.STRING)
    private FamilyFeedback familyFeedback;

    @OneToMany(mappedBy = "event", cascade = CascadeType.ALL, orphanRemoval = true)
    @OrderBy("capturedAt ASC")
    private List<Observation> observations = new ArrayList<>();

    protected DoorEvent() {}

    public DoorEvent(UUID id, Instant startedAt, EventStatus status) {
        this.id = id;
        this.startedAt = startedAt;
        this.status = status;
    }

    public void addObservation(Observation o) {
        o.setEvent(this);
        observations.add(o);
    }

    public void close(FamilyFeedback feedback) {
        this.familyFeedback = feedback;
        this.status = EventStatus.CLOSED;
    }

    public UUID getId() { return id; }
    public Instant getStartedAt() { return startedAt; }
    public Instant getEndedAt() { return endedAt; }
    public void setEndedAt(Instant endedAt) { this.endedAt = endedAt; }
    public EventStatus getStatus() { return status; }
    public void setStatus(EventStatus status) { this.status = status; }
    public int getRuleScore() { return ruleScore; }
    public void setRuleScore(int ruleScore) { this.ruleScore = ruleScore; }
    public String getReasons() { return reasons; }
    public void setReasons(String reasons) { this.reasons = reasons; }
    public UUID getReturnOfEventId() { return returnOfEventId; }
    public void setReturnOfEventId(UUID returnOfEventId) { this.returnOfEventId = returnOfEventId; }
    public CloudVerdict getCloudVerdict() { return cloudVerdict; }
    public void setCloudVerdict(CloudVerdict cloudVerdict) { this.cloudVerdict = cloudVerdict; }
    public String getCloudReport() { return cloudReport; }
    public void setCloudReport(String cloudReport) { this.cloudReport = cloudReport; }
    public FamilyFeedback getFamilyFeedback() { return familyFeedback; }
    public List<Observation> getObservations() { return observations; }
}
