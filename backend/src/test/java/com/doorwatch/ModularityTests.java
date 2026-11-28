package com.doorwatch;

import org.junit.jupiter.api.Test;
import org.springframework.modulith.core.ApplicationModules;

/**
 * Fails the build if one feature package reaches into another's internals
 * (for example, frames using the event repository instead of EventService).
 */
class ModularityTests {

    static final ApplicationModules MODULES = ApplicationModules.of(DoorwatchApplication.class);

    @Test
    void featurePackagesOnlyUseEachOthersPublicApi() {
        MODULES.verify();
    }

    @Test
    void printsTheModuleStructure() {
        MODULES.forEach(System.out::println);
    }
}
