package com.acme;

import com.acme.util.Helper;

/** See docs/design.md for the layout. */
public class App {
    private static final String CONFIG = "/config/app.properties";
    private static final String MISSING = "config/absent.properties";

    public static void main(String[] args) {
        System.out.println(new Helper().greet(CONFIG + MISSING));
    }
}
