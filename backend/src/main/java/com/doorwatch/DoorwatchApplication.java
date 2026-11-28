package com.doorwatch;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationPropertiesScan;

/**
 * Doorwatch backend. One package per feature:
 * event (visits and their timelines), frames (S3 storage for flagged visits), common (web plumbing).
 */
@SpringBootApplication
@ConfigurationPropertiesScan
public class DoorwatchApplication {
    public static void main(String[] args) {
        SpringApplication.run(DoorwatchApplication.class, args);
    }
}
