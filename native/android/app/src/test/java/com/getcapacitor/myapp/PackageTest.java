package com.getcapacitor.myapp;

import static org.junit.Assert.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import org.junit.Test;

public class PackageTest {
    @Test public void bundledEntryMatchesWebApp() throws Exception {
        String original = new String(Files.readAllBytes(Paths.get("../../../app/index.html")), StandardCharsets.UTF_8);
        String marker = "<section id=\"view-intake\">";
        String link = "<a href=\"preview/app/dispatch.html\" style=\"display:block;padding:14px;color:inherit;text-decoration:underline\">Try the redesign (fixture data only)</a>";
        assertTrue(original.contains(marker));
        assertArrayEquals(original.replace(marker, marker + link).getBytes(StandardCharsets.UTF_8),
            Files.readAllBytes(Paths.get("src/main/assets/public/index.html")));
    }
}
