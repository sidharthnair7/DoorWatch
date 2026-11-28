package com.doorwatch.frames;

import com.doorwatch.event.EventService;
import com.doorwatch.frames.FrameStorage.SignedLink;
import java.util.UUID;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
class FrameController {

    private final FrameStorage storage;
    private final EventService events;

    FrameController(FrameStorage storage, EventService events) {
        this.storage = storage;
        this.events = events;
    }

    /** Upload link for one frame. Only flagged visits get one: a normal visit never leaves the house. */
    @PostMapping("/events/{id}/frames/{seq}/upload-link")
    SignedLink frameUploadLink(@PathVariable UUID id, @PathVariable int seq) {
        events.requireCloudStorageAllowed(id);
        return storage.uploadLink(FrameStorage.frameKey(id, seq), "image/jpeg");
    }

    /** Upload link for the incident report JSON. Same rule. */
    @PostMapping("/events/{id}/report/upload-link")
    SignedLink reportUploadLink(@PathVariable UUID id) {
        events.requireCloudStorageAllowed(id);
        return storage.uploadLink(FrameStorage.reportKey(id), "application/json");
    }

    /** Short-lived link for the family to view a stored frame or report. */
    @GetMapping("/frames/view-link")
    SignedLink viewLink(@RequestParam String key) {
        return storage.viewLink(key);
    }
}
