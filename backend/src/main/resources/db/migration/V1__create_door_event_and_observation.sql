-- One visit at the door and the decision made about it.
CREATE TABLE door_event (
    id                 uuid PRIMARY KEY,
    started_at         timestamp(6) with time zone NOT NULL,
    ended_at           timestamp(6) with time zone,
    status             varchar(255) NOT NULL
        CHECK (status IN ('WATCHING', 'FLAGGED', 'CLOUD_REVIEWED', 'ALERTED', 'CLOSED')),
    rule_score         integer      NOT NULL CHECK (rule_score BETWEEN 0 AND 100),
    reasons            varchar(1000),
    return_of_event_id uuid,
    cloud_verdict      varchar(255) CHECK (cloud_verdict IN ('CONFIRMED', 'DOWNGRADED')),
    cloud_report       text,
    family_feedback    varchar(255) CHECK (family_feedback IN ('FINE', 'REAL'))
);

-- Newest-first listing and the 30-minute "came back" lookup both search by start time.
CREATE INDEX idx_door_event_started_at ON door_event (started_at DESC);

-- What the model saw in one frame. Behaviour only, never appearance.
CREATE TABLE observation (
    id                uuid PRIMARY KEY,
    event_id          uuid NOT NULL REFERENCES door_event (id) ON DELETE CASCADE,
    captured_at       timestamp(6) with time zone NOT NULL,
    location          varchar(255) CHECK (location IN ('DOOR', 'SIDE', 'AWAY', 'UNKNOWN')),
    carrying_package  boolean,
    rang_bell         boolean,
    tried_handle      boolean,
    looking_in_window boolean,
    inference_source  varchar(255) CHECK (inference_source IN ('ON_DEVICE', 'IN_CLOUD')),
    frame_key         varchar(255)
);

CREATE INDEX idx_observation_event_time ON observation (event_id, captured_at);
