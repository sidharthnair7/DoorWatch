package com.doorwatch.frames;

import com.doorwatch.event.DoorEvent;
import com.doorwatch.event.DoorEventRepository;
import com.doorwatch.event.EventStatus;
import com.doorwatch.frames.FrameStorage.SignedLink;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api")
public class FrameController {

    private final FrameStorage storage;
    private final DoorEventRepository events;

    public FrameController(FrameStorage storage, DoorEventRepository events) {
        this.storage = storage;
        this.events = events;
    }

    /** Upload link for one frame. Only flagged visits get one: a normal visit never leaves the house. */
    @PostMapping("/events/{id}/frames/{seq}/upload-link")
    public SignedLink frameUploadLink(@PathVariable UUID id, @PathVariable int seq) {
        requireFlagged(id);
        return storage.uploadLink(FrameStorage.frameKey(id, seq), "image/jpeg");
    }

    /** Upload link for the incident report JSON. Same rule. */
    @PostMapping("/events/{id}/report/upload-link")
    public SignedLink reportUploadLink(@PathVariable UUID id) {
        requireFlagged(id);
        return storage.uploadLink(FrameStorage.reportKey(id), "application/json");
    }

    /** Short-lived link for the family to view a stored frame or report. */
    @GetMapping("/frames/view-link")
    public SignedLink viewLink(@RequestParam String key) {
        return storage.viewLink(key);
    }

    private void requireFlagged(UUID id) {
        DoorEvent event = events.findById(id)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "No event " + id));
        if (event.getStatus() == EventStatus.WATCHING) {
            throw new ResponseStatusException(HttpStatus.CONFLICT,
                    "Only flagged visits are stored in the cloud. This visit stays on the device.");
        }
    }
}
