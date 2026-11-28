package com.doorwatch.event;

/** Lifecycle of one "someone at the door" event. */
public enum EventStatus {
    WATCHING,        // person seen, score low so far
    FLAGGED,         // rules score crossed the line on-device
    CLOUD_REVIEWED,  // cloud model gave its second opinion
    ALERTED,         // family was notified
    CLOSED           // family marked it fine or real
}
