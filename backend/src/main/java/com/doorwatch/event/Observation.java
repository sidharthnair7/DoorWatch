package com.doorwatch.event;

import jakarta.persistence.*;
import java.time.Instant;
import java.util.UUID;

/** What the model saw in one frame. Simple behaviour answers only. */
@Entity
@Table(name = "observation")
public class Observation {

    @Id
    @GeneratedValue
    private UUID id;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "event_id")
    private DoorEvent event;

    @Column(nullable = false)
    private Instant capturedAt;

    @Enumerated(EnumType.STRING)
    private Location location;

    private Boolean carryingPackage;
    private Boolean rangBell;
    private Boolean triedHandle;
    private Boolean lookingInWindow;

    @Enumerated(EnumType.STRING)
    private InferenceSource inferenceSource;

    /** S3 key of the frame. Only set for flagged events; normal visits never leave the house. */
    private String frameKey;

    protected Observation() {}

    public Observation(Instant capturedAt, Location location, Boolean carryingPackage, Boolean rangBell,
                       Boolean triedHandle, Boolean lookingInWindow, InferenceSource inferenceSource, String frameKey) {
        this.capturedAt = capturedAt;
        this.location = location;
        this.carryingPackage = carryingPackage;
        this.rangBell = rangBell;
        this.triedHandle = triedHandle;
        this.lookingInWindow = lookingInWindow;
        this.inferenceSource = inferenceSource;
        this.frameKey = frameKey;
    }

    void setEvent(DoorEvent event) { this.event = event; }

    public UUID getId() { return id; }
    public Instant getCapturedAt() { return capturedAt; }
    public Location getLocation() { return location; }
    public Boolean getCarryingPackage() { return carryingPackage; }
    public Boolean getRangBell() { return rangBell; }
    public Boolean getTriedHandle() { return triedHandle; }
    public Boolean getLookingInWindow() { return lookingInWindow; }
    public InferenceSource getInferenceSource() { return inferenceSource; }
    public String getFrameKey() { return frameKey; }
}
