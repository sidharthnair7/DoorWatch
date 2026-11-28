package com.doorwatch.event;

import com.doorwatch.event.EventDtos.EventResponse;
import com.doorwatch.event.EventDtos.EventSyncRequest;
import com.doorwatch.event.EventDtos.FeedbackRequest;
import jakarta.validation.Valid;
import java.util.List;
import java.util.UUID;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/events")
public class EventController {

    private final EventService service;

    public EventController(EventService service) {
        this.service = service;
    }

    @PutMapping("/{id}")
    public EventResponse sync(@PathVariable UUID id, @Valid @RequestBody EventSyncRequest req) {
        return service.sync(id, req);
    }

    @GetMapping
    public List<EventResponse> recent() {
        return service.recent();
    }

    @GetMapping("/{id}")
    public EventResponse get(@PathVariable UUID id) {
        return service.get(id);
    }

    @PostMapping("/{id}/feedback")
    public EventResponse feedback(@PathVariable UUID id, @Valid @RequestBody FeedbackRequest req) {
        return service.feedback(id, req.feedback());
    }
}
