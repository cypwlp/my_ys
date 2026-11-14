import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { CssBaseline, ThemeProvider } from "@mui/material";
import App from "./App";
import { buildTheme } from "./theme";
import type { Settings } from "./types";

const params = new URLSearchParams(window.location.search);
const forcedMode = params.get("mode") === "light" ? "light" : params.get("mode") === "dark" ? "dark" : null;
const forcedSkin = params.get("skin") === "fluent" ? "fluent" : params.get("skin") === "material" ? "material" : null;
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function Root() {
  const [themeSettings, setThemeSettings] = useState<Pick<Settings, "theme" | "skin">>({
    theme: forcedMode ?? "system",
    skin: forcedSkin ?? "material",
  });
  const [systemDark, setSystemDark] = useState(darkQuery.matches);

  useEffect(() => {
    const onSettings = (event: Event) => {
      const next = (event as CustomEvent<Settings>).detail;
      setThemeSettings({
        theme: forcedMode ?? next.theme,
        skin: forcedSkin ?? next.skin,
      });
    };
    const onSystem = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    window.addEventListener("quickarc-settings", onSettings);
    darkQuery.addEventListener("change", onSystem);
    return () => {
      window.removeEventListener("quickarc-settings", onSettings);
      darkQuery.removeEventListener("change", onSystem);
    };
  }, []);

  const mode = themeSettings.theme === "system"
    ? (systemDark ? "dark" : "light")
    : themeSettings.theme;

  return (
    <ThemeProvider theme={buildTheme(mode, themeSettings.skin)}>
      <CssBaseline />
      <App />
    </ThemeProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
