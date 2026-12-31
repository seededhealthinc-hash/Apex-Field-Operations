package com.getcapacitor.myapp;

import static org.junit.Assert.*;
import java.nio.file.Files;
import java.nio.file.Paths;
import org.junit.Test;

public class PackageTest {
    @Test public void bundledEntryMatchesWebApp() throws Exception {
        assertArrayEquals(Files.readAllBytes(Paths.get("../../../app/index.html")),
            Files.readAllBytes(Paths.get("src/main/assets/public/index.html")));
    }
}
