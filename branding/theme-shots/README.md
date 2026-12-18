# Theme screenshots

Sample data only (Ronin Bust, Alex, Robin). Three views per theme, 1440x900 at 2x.

To retake them, for example after a logo change:

1. `npm run dev` (serves on port 1420)
2. `node tools/theme-shots.mjs branding/theme-shots`
   Add a theme id as the last argument, e.g. `node tools/theme-shots.mjs branding/theme-shots http://localhost:1420/ dusk`, to redo one theme.
